"""Odds from French-licensed bookmakers via The Odds API (free plan: 500 credits / month).

Bookmakers: Winamax, Betclic, Unibet, PMU, NetBet (France), plus Pinnacle and the Betfair
exchange as sharp references (up to 10 bookmakers count as one region: no extra credit).

Budget: cost = 2 markets (1X2, over/under) per league priced. The free /events endpoint tells
which leagues play in the next LOOKAHEAD_HOURS; only those are priced, each at most every
REFRESH_HOURS, within a daily allowance computed from the credits left in the month. Code
pushes never spend credits; a manual "Run workflow" prices every league.
The key comes from the ODDS_API_KEY environment variable (a GitHub secret); without it
the module does nothing.
"""

from __future__ import annotations

import json
import logging
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import httpx

from predictor.config import CACHE_DIR
from predictor.schedule import TeamMatcher

logger = logging.getLogger(__name__)
UK = ZoneInfo("Europe/London")

API_URL = "https://api.the-odds-api.com/v4/sports/{sport}/odds"
BOOKMAKERS = {
    "winamax_fr": "Winamax",
    "betclic_fr": "Betclic",
    "unibet_fr": "Unibet",
    "pmu_fr": "PMU",
    "netbet_fr": "NetBet",
}
# Sharp references (not available to French players, used only to price the French odds).
# Up to 10 bookmakers count as one region, so adding them costs no extra credit.
SHARP_BOOKS = {"pinnacle": "Pinnacle", "betfair_ex_eu": "Betfair"}
ALL_BOOKS = {**BOOKMAKERS, **SHARP_BOOKS}
SPORT_KEYS = {
    "F1": "soccer_france_ligue_one", "F2": "soccer_france_ligue_two", "E0": "soccer_epl",
    "E1": "soccer_efl_champ", "SP1": "soccer_spain_la_liga", "SP2": "soccer_spain_segunda_division",
    "I1": "soccer_italy_serie_a", "I2": "soccer_italy_serie_b", "D1": "soccer_germany_bundesliga",
    "D2": "soccer_germany_bundesliga2", "N1": "soccer_netherlands_eredivisie", "B1": "soccer_belgium_first_div",
    "P1": "soccer_portugal_primeira_liga", "T1": "soccer_turkey_super_league", "G1": "soccer_greece_super_league",
    "SC0": "soccer_spl",
    "NBA": "basketball_nba",
}
# Other sports: no model, the assistant compares French prices with Pinnacle's fair price only.
OTHER_SPORTS = {"NBA": ("NBA", "🏀")}
MARKETS_BY_LEAGUE = {"NBA": ("h2h",)}   # winner only: 1 credit per pricing
DEFAULT_LEAGUES = ("F1", "F2", "E0", "SP1", "I1", "D1", "P1", "N1", "NBA")
MARKETS = ("h2h", "totals")
CACHE_FILE = CACHE_DIR / "odds_api.json"
EVENTS_URL = "https://api.the-odds-api.com/v4/sports/{sport}/events"   # free: no quota cost
LOOKAHEAD_HOURS = 30.0    # price only leagues with a kick-off in the next 30 h (odds close to kick-off)
REFRESH_HOURS = 6.0       # re-price a league at most every 6 h
CREDIT_RESERVE = 10       # never spend the last credits of the month


def _markets(league: str) -> tuple[str, ...]:
    return MARKETS_BY_LEAGUE.get(league, MARKETS)


def configured_leagues() -> list[str]:
    raw = os.getenv("ODDS_API_LEAGUES", "")
    leagues = [x.strip().upper() for x in raw.split(",") if x.strip()] or list(DEFAULT_LEAGUES)
    return [lg for lg in leagues if lg in SPORT_KEYS]


def parse_event(event: dict) -> dict:
    """One API event -> {home_team, away_team, commence_time, books: {key: {...}}}."""
    home, away = event.get("home_team", ""), event.get("away_team", "")
    books: dict[str, dict] = {}
    for bm in event.get("bookmakers") or []:
        key = bm.get("key")
        if key not in ALL_BOOKS:
            continue
        row: dict[str, float | str] = {}
        updated = bm.get("last_update")
        for market in bm.get("markets") or []:
            updated = market.get("last_update") or updated
            outcomes = market.get("outcomes") or []
            if market.get("key") == "h2h":
                for o in outcomes:
                    name, price = o.get("name"), o.get("price")
                    if not isinstance(price, (int, float)) or price <= 1:
                        continue
                    if name == home:
                        row["home"] = float(price)
                    elif name == away:
                        row["away"] = float(price)
                    else:  # "Draw"
                        row["draw"] = float(price)
            elif market.get("key") == "totals":
                for o in outcomes:
                    price, point = o.get("price"), o.get("point")
                    if point != 2.5 or not isinstance(price, (int, float)) or price <= 1:
                        continue
                    side = str(o.get("name", "")).lower()
                    if side.startswith("over"):
                        row["over25"] = float(price)
                    elif side.startswith("under"):
                        row["under25"] = float(price)
        if row:
            row["updated"] = updated or ""
            books[key] = row
    return {"home_team": home, "away_team": away, "commence_time": event.get("commence_time"), "books": books}


def _load_cache(path: Path) -> dict:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def _days_left_in_month(now: datetime) -> int:
    first_next = (now.replace(day=28) + timedelta(days=4)).replace(day=1)
    return max(1, (first_next.date() - now.date()).days)  # today included


def _allowance(cache: dict, now: datetime) -> int:
    """Credits this run may spend: an even share per remaining day of the month (self-balancing:
    quiet weekdays leave more for weekends)."""
    remaining = cache.get("remaining")
    if remaining is None:
        return sum(len(_markets(lg)) for lg in DEFAULT_LEAGUES)
    try:
        rem = int(float(remaining))
    except (TypeError, ValueError):
        return 0
    spent = cache.get("spent") or {}
    spent_today = int(spent.get("credits", 0)) if spent.get("date") == now.date().isoformat() else 0
    daily = (rem + spent_today - CREDIT_RESERVE) // _days_left_in_month(now)
    return max(0, min(daily - spent_today, rem - CREDIT_RESERVE))


def _league_due(cache: dict, league: str, now: datetime) -> bool:
    last = (cache.get("league_fetched_at") or {}).get(league)
    return not last or (now - datetime.fromisoformat(last)).total_seconds() / 3600 >= REFRESH_HOURS


def _playing_soon(api_key: str, leagues: list[str], now: datetime, timeout: float) -> list[str]:
    """Leagues with a kick-off in the next LOOKAHEAD_HOURS, soonest first (free endpoint)."""
    found = []
    for league in leagues:
        try:
            response = httpx.get(EVENTS_URL.format(sport=SPORT_KEYS[league]), params={"dateFormat": "iso"},
                                 headers={"x-api-key": api_key}, timeout=timeout)
            response.raise_for_status()
            kicks = []
            for event in response.json():
                try:
                    k = datetime.fromisoformat(str(event.get("commence_time")).replace("Z", "+00:00"))
                except ValueError:
                    continue
                if now < k <= now + timedelta(hours=LOOKAHEAD_HOURS):
                    kicks.append(k)
            if kicks:
                found.append((min(kicks), league))
        except (httpx.HTTPError, ValueError) as exc:
            logger.warning("Odds API events %s: %s", league, type(exc).__name__)
    return [league for _, league in sorted(found)]


def fetch(api_key: str | None = None, now: datetime | None = None, force: bool | None = None,
          cache_path: Path = CACHE_FILE, timeout: float = 20.0, event: str | None = None) -> dict:
    """Return cached odds, refreshed for the leagues that play soon:
    {fetched_at, remaining, leagues: {code: [event...]}, league_fetched_at: {code: iso}}."""
    api_key = api_key if api_key is not None else os.getenv("ODDS_API_KEY", "").strip()
    now = now or datetime.now(timezone.utc)
    force = force if force is not None else os.getenv("ODDS_API_FORCE", "") == "1"
    event = event if event is not None else os.getenv("GITHUB_EVENT_NAME", "")
    cache = _load_cache(cache_path)
    if cache.get("leagues") and not cache.get("league_fetched_at") and cache.get("fetched_at"):
        cache["league_fetched_at"] = {lg: cache["fetched_at"] for lg in cache["leagues"]}  # old cache format
    if not api_key:
        return cache
    if event == "push" and cache.get("leagues") and not force:
        logger.info("Odds API: code push, using cache from %s", cache.get("fetched_at"))
        return cache

    leagues = configured_leagues()
    if force:
        targets, budget = leagues, None
    else:
        due = [lg for lg in leagues if _league_due(cache, lg, now)]
        targets = _playing_soon(api_key, due, now, timeout) if due else []
        budget = _allowance(cache, now)
    if not targets:
        logger.info("Odds API: nothing to price now, using cache from %s", cache.get("fetched_at"))
        return cache

    result = {**cache, "leagues": dict(cache.get("leagues") or {}),
              "league_fetched_at": dict(cache.get("league_fetched_at") or {}), "errors": []}
    spent = 0
    for league in targets:
        cost = len(_markets(league))
        if budget is not None and spent + cost > budget:
            result["errors"].append("budget du jour atteint : championnats suivants au prochain relevé")
            break
        remaining = result.get("remaining")
        if remaining is not None and int(float(remaining)) - cost < (0 if force else CREDIT_RESERVE):
            result["errors"].append("quota épuisé : récupération arrêtée")
            break
        try:
            response = httpx.get(
                API_URL.format(sport=SPORT_KEYS[league]),
                params={"bookmakers": ",".join(ALL_BOOKS), "markets": ",".join(_markets(league)),
                        "oddsFormat": "decimal", "dateFormat": "iso"},
                headers={"x-api-key": api_key},
                timeout=timeout,
            )
            result["remaining"] = response.headers.get("x-requests-remaining", result.get("remaining"))
            if response.status_code in (401, 403):
                result["errors"].append("clé API refusée")
                break
            if response.status_code == 429:
                result["errors"].append("quota ou limite de débit atteint")
                break
            response.raise_for_status()
            spent += cost
            result["leagues"][league] = [parse_event(e) for e in response.json()]
            result["league_fetched_at"][league] = now.isoformat()
        except (httpx.HTTPError, ValueError) as exc:
            result["errors"].append(f"{league}: {type(exc).__name__}")
    if spent:
        result["fetched_at"] = now.isoformat()
        day = now.date().isoformat()
        before = cache.get("spent") or {}
        already = int(before.get("credits", 0)) if before.get("date") == day else 0
        result["spent"] = {"date": day, "credits": spent + already}
    cache_path.parent.mkdir(parents=True, exist_ok=True)
    cache_path.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
    return result


def attach(matches: list[dict], odds: dict, known_teams: dict[str, set[str]]) -> int:
    """Add `french_odds` to the built match dicts (league + mapped names + kick-off date). Returns matches enriched."""
    enriched = 0
    for league, events in (odds.get("leagues") or {}).items():
        matcher = TeamMatcher(known_teams.get(league, set()))
        fetched_at = (odds.get("league_fetched_at") or {}).get(league) or odds.get("fetched_at")
        index = {}
        for ev in events:
            home, away = matcher.match(ev["home_team"]), matcher.match(ev["away_team"])
            if home and away and ev.get("books"):
                index[(home, away)] = ev
        for m in matches:
            if m["league"] != league:
                continue
            ev = index.get((m["home"], m["away"]))
            if not ev:
                continue
            try:
                api_kick = datetime.fromisoformat(str(ev["commence_time"]).replace("Z", "+00:00"))
                our_kick = datetime.fromisoformat(m["kickoff"])
                if abs(api_kick - our_kick) > timedelta(hours=36):
                    continue
            except (TypeError, ValueError):
                continue
            french = {BOOKMAKERS[k]: v for k, v in ev["books"].items() if k in BOOKMAKERS}
            sharp = {SHARP_BOOKS[k]: v for k, v in ev["books"].items() if k in SHARP_BOOKS}
            if french:
                m["french_odds"] = {"fetched_at": fetched_at, "books": french}
                enriched += 1
            if sharp:
                m["sharp_odds"] = sharp
                m["sharp_fetched_at"] = fetched_at
    return enriched
