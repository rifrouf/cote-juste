"""Odds from French-licensed bookmakers via The Odds API (free plan: 500 credits / month).

Bookmakers: Winamax, Betclic, Unibet, PMU, NetBet (France). ParionsSport/FDJ is not
available from any API, so its odds are still typed in the app.

Budget: cost = markets x regions per request (5 bookmakers count as one region).
Default: 8 leagues x 2 markets (1X2, over/under) once a day = 16 credits/day ~ 480/month.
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
}
DEFAULT_LEAGUES = ("F1", "F2", "E0", "SP1", "I1", "D1", "P1", "N1")
MARKETS = ("h2h", "totals")
CACHE_FILE = CACHE_DIR / "odds_api.json"
FETCH_FROM_UTC_HOUR = 14          # prefer the afternoon run: odds closer to kick-off
MAX_AGE_HOURS = 30.0              # ...but if the afternoon run was skipped, the next run fetches anyway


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


def _should_fetch(cache: dict, now: datetime, force: bool) -> bool:
    if force or not cache.get("fetched_at"):
        return True
    last = datetime.fromisoformat(cache["fetched_at"])
    if last.date() == now.date():
        return False  # at most one fetch per UTC day: 31 x 16 = 496 credits, under the 500/month plan
    # GitHub often delays or skips scheduled runs: any run of a new day may fetch, the afternoon
    # one by preference, an earlier one only when the odds are getting old.
    age_h = (now - last).total_seconds() / 3600
    return now.hour >= FETCH_FROM_UTC_HOUR or age_h >= MAX_AGE_HOURS


def fetch(api_key: str | None = None, now: datetime | None = None, force: bool | None = None,
          cache_path: Path = CACHE_FILE, timeout: float = 20.0) -> dict:
    """Return cached or freshly fetched odds: {fetched_at, remaining, leagues: {code: [event...]}}."""
    api_key = api_key if api_key is not None else os.getenv("ODDS_API_KEY", "").strip()
    now = now or datetime.now(timezone.utc)
    force = force if force is not None else os.getenv("ODDS_API_FORCE", "") == "1"
    cache = _load_cache(cache_path)
    if not api_key:
        return cache
    if not _should_fetch(cache, now, force):
        logger.info("Odds API: using cache from %s", cache.get("fetched_at"))
        return cache

    result = {"fetched_at": now.isoformat(), "remaining": cache.get("remaining"), "leagues": {}, "errors": []}
    cost = len(MARKETS)
    for league in configured_leagues():
        remaining = result["remaining"]
        if remaining is not None and int(float(remaining)) < cost:
            result["errors"].append("quota épuisé : récupération arrêtée")
            break
        try:
            response = httpx.get(
                API_URL.format(sport=SPORT_KEYS[league]),
                params={"bookmakers": ",".join(ALL_BOOKS), "markets": ",".join(MARKETS),
                        "oddsFormat": "decimal", "dateFormat": "iso"},
                headers={"x-api-key": api_key},
                timeout=timeout,
            )
            result["remaining"] = response.headers.get("x-requests-remaining", result["remaining"])
            if response.status_code in (401, 403):
                result["errors"].append("clé API refusée")
                break
            if response.status_code == 429:
                result["errors"].append("quota ou limite de débit atteint")
                break
            response.raise_for_status()
            result["leagues"][league] = [parse_event(e) for e in response.json()]
        except (httpx.HTTPError, ValueError) as exc:
            result["errors"].append(f"{league}: {type(exc).__name__}")
    if not result["leagues"] and cache.get("leagues"):
        cache["errors"] = result["errors"]  # keep yesterday's odds rather than nothing
        return cache
    cache_path.parent.mkdir(parents=True, exist_ok=True)
    cache_path.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
    return result


def attach(matches: list[dict], odds: dict, known_teams: dict[str, set[str]]) -> int:
    """Add `french_odds` to the built match dicts (league + mapped names + kick-off date). Returns matches enriched."""
    enriched = 0
    for league, events in (odds.get("leagues") or {}).items():
        matcher = TeamMatcher(known_teams.get(league, set()))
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
                m["french_odds"] = {"fetched_at": odds.get("fetched_at"), "books": french}
                enriched += 1
            if sharp:
                m["sharp_odds"] = sharp
    return enriched
