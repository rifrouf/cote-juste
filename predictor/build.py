"""Build the static site data: python -m predictor.build [--skip-backtest] [--no-news]."""

from __future__ import annotations

import argparse
import json
import logging
import time
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from predictor import backtest, clv_study, model, odds_api, schedule
from predictor.config import LEAGUES, NEWS_DAYS, SITE_DATA_DIR, UPCOMING_DAYS, history_seasons
from predictor.data import FootballDataClient, Match, Odds3
from predictor.market import blend, implied_pair, implied_probabilities, margin
from predictor.news import NewsClient

logger = logging.getLogger("predictor.build")
UK = ZoneInfo("Europe/London")

MARKETS_1X2 = ("home", "draw", "away")


def _uk_naive_now() -> datetime:
    return datetime.now(UK).replace(tzinfo=None)


def _to_utc_iso(kickoff_uk: datetime) -> str:
    return kickoff_uk.replace(tzinfo=UK).astimezone(timezone.utc).isoformat()


def _odds_dict(odds: Odds3 | None) -> dict | None:
    return None if odds is None else {"home": odds.home, "draw": odds.draw, "away": odds.away}


def _r(x: float | None, nd: int = 4) -> float | None:
    return None if x is None else round(float(x), nd)


def _form(team: str, played: list[Match], before: datetime, n: int = 5) -> list[dict]:
    rows = [m for m in played if m.kickoff < before and team in (m.home, m.away)][-n:]
    out = []
    for m in reversed(rows):
        home = m.home == team
        gf, ga = (m.home_goals, m.away_goals) if home else (m.away_goals, m.home_goals)
        xgf = m.home_xg if home else m.away_xg
        xga = m.away_xg if home else m.home_xg
        out.append(
            {
                "date": m.kickoff.date().isoformat(),
                "opponent": m.away if home else m.home,
                "venue": "D" if home else "E",
                "score": f"{gf}-{ga}",
                "result": "V" if gf > ga else ("N" if gf == ga else "D"),
                "xg": [_r(xgf, 2), _r(xga, 2)] if xgf is not None and xga is not None else None,
            }
        )
    return out


def _h2h(home: str, away: str, played: list[Match], n: int = 5) -> list[dict]:
    rows = [m for m in played if {m.home, m.away} == {home, away}][-n:]
    return [
        {"date": m.kickoff.date().isoformat(), "home": m.home, "away": m.away,
         "score": f"{m.home_goals}-{m.away_goals}"}
        for m in reversed(rows)
    ]


def _plausible_book(h: float, d: float, a: float) -> bool:
    overround = 1 / h + 1 / d + 1 / a - 1
    return -0.03 <= overround <= 0.15


def _use_sharp_reference(m: dict, w_1x2: float, w_ou: float) -> bool:
    """Today's Pinnacle prices (else the Betfair exchange) from The Odds API become the reference:
    same sharp source as the backtest, but fetched daily instead of twice a week by football-data."""
    for name in ("Pinnacle", "Betfair"):
        row = (m.get("sharp_odds") or {}).get(name) or {}
        h, d, a = row.get("home"), row.get("draw"), row.get("away")
        if not all(isinstance(x, (int, float)) and x > 1 for x in (h, d, a)) or not _plausible_book(h, d, a):
            continue
        over, under = row.get("over25"), row.get("under25")
        _apply_reference(m, h, d, a, over, under, name, w_1x2, w_ou, row.get("updated") or None)
        return True
    return False


ADVICE_MAX_QUOTE_AGE_H = 6.0   # Pinnacle quote at most 6 h older than the bookmakers' snapshot
ADVICE_MAX_LEAD_H = 36.0       # no advice on a match more than 36 h after the snapshot


def _iso(value: str) -> datetime:
    return datetime.fromisoformat(str(value).replace("Z", "+00:00"))


def _advice(m: dict) -> dict:
    """Markets on which the app may advise a bet.

    Audit (02/12/2026, 3 seasons, judged by the closing line): only a *Pinnacle* quote taken at the
    same time as the bookmakers' prices is a fair judge. Betfair pre-match quotes from football-data
    selected losing bets (CLV -7 %), and the French median is circular. Totals need Pinnacle's own
    over/under 2.5 quote (never the stale football-data average)."""
    no = {"1x2": False, "ou": False}
    pin = (m.get("sharp_odds") or {}).get("Pinnacle")
    if m.get("reference_source") != "Pinnacle" or not pin or not m.get("french_odds"):
        return no
    try:
        snapshot = _iso(m["french_odds"]["fetched_at"])
        if pin.get("updated") and (snapshot - _iso(pin["updated"])).total_seconds() / 3600 > ADVICE_MAX_QUOTE_AGE_H:
            return no
        if (_iso(m["kickoff"]) - snapshot).total_seconds() / 3600 > ADVICE_MAX_LEAD_H:
            return no
    except (KeyError, TypeError, ValueError):
        return no
    return {"1x2": True, "ou": bool(pin.get("over25") and pin.get("under25"))}


def _other_sport_events(odds: dict, now: datetime) -> list[dict]:
    """NBA and other sports without a model: Pinnacle's margin-free price is the probability and the
    French bookmakers are compared with it, under the same advice rules as football."""
    out = []
    for league in odds_api.OTHER_SPORTS:
        fetched_at = (odds.get("league_fetched_at") or {}).get(league) or odds.get("fetched_at")
        for ev in (odds.get("leagues") or {}).get(league, []):
            try:
                kick = _iso(ev["commence_time"])
            except (KeyError, TypeError, ValueError):
                continue
            if kick <= now:
                continue
            books = ev.get("books") or {}
            french = {odds_api.BOOKMAKERS[k]: v for k, v in books.items() if k in odds_api.BOOKMAKERS}
            sharp = {odds_api.SHARP_BOOKS[k]: v for k, v in books.items() if k in odds_api.SHARP_BOOKS}
            pin = sharp.get("Pinnacle") or {}
            h, a = pin.get("home"), pin.get("away")
            if not french or not all(isinstance(x, (int, float)) and x > 1 for x in (h, a)):
                continue
            if not -0.03 <= 1 / h + 1 / a - 1 <= 0.10:
                continue
            ph, pa = implied_pair(h, a)
            m = {
                "id": f"{league}:{kick.date().isoformat()}:{ev['home_team']}:{ev['away_team']}",
                "league": league, "sport": league, "kickoff": kick.isoformat(),
                "home": ev["home_team"], "away": ev["away_team"],
                "prob": {"home": _r(ph), "away": _r(pa)}, "market": {"home": _r(ph), "away": _r(pa)},
                "reference_source": "Pinnacle", "reference_at": pin.get("updated") or None,
                "french_odds": {"fetched_at": fetched_at, "books": french}, "sharp_odds": sharp,
            }
            m["advice"] = {**_advice(m), "ou": False}
            out.append(m)
    return sorted(out, key=lambda m: m["kickoff"])


def _use_french_consensus(m: dict, w_1x2: float, w_ou: float) -> bool:
    """No sharp odds but French bookmakers' odds known: use their margin-free median as the
    market reference (much more reliable than the model alone, see backtest)."""
    if m["market"] or not m.get("french_odds"):
        return False
    books = list(m["french_odds"]["books"].values())

    def median(key: str) -> float | None:
        values = sorted(b[key] for b in books if isinstance(b.get(key), (int, float)))
        if len(values) < 2:
            return None
        mid = len(values) // 2
        return values[mid] if len(values) % 2 else (values[mid - 1] + values[mid]) / 2

    h, d, a = median("home"), median("draw"), median("away")
    if not (h and d and a):
        return False
    _apply_reference(m, h, d, a, median("over25"), median("under25"), "FR", w_1x2, w_ou,
                     m["french_odds"].get("fetched_at"))
    return True


def _apply_reference(m: dict, h: float, d: float, a: float, over: float | None, under: float | None,
                     source: str, w_1x2: float, w_ou: float, at: str | None) -> None:
    ph, pd, pa = implied_probabilities(Odds3(h, d, a))
    if over and under:
        p_over = implied_pair(over, under)[0]
    else:  # keep the previous totals reference (football-data average) if there was one
        p_over = (m.get("market") or {}).get("over25")
    mod = m["model"]
    final = {k: blend(mod[k], p, w_1x2) for k, p in (("home", ph), ("draw", pd), ("away", pa))}
    total = sum(final.values())
    final = {k: v / total for k, v in final.items()}
    final["over25"] = blend(mod["over25"], p_over, w_ou)
    final["under25"] = 1 - final["over25"]
    final["btts_yes"], final["btts_no"] = mod["btts_yes"], mod["btts_no"]
    final["home_or_draw"] = final["home"] + final["draw"]
    final["away_or_draw"] = final["away"] + final["draw"]
    final["home_or_away"] = final["home"] + final["away"]
    m["prob"] = {k: _r(v) for k, v in final.items()}
    m["market"] = {"home": _r(ph), "draw": _r(pd), "away": _r(pa),
                   "over25": _r(p_over), "under25": _r(1 - p_over) if p_over is not None else None}
    m["reference_source"] = source
    m["reference_at"] = at
    m["divergence"] = _r(max(abs(mod[k] - p) for k, p in (("home", ph), ("draw", pd), ("away", pa))))


def build(skip_backtest: bool = False, with_news: bool = True, with_schedule: bool = True) -> dict:
    started = time.time()
    client = FootballDataClient()
    seasons = history_seasons()
    leagues = list(LEAGUES)
    logger.info("Downloading history %s for %d leagues", seasons, len(leagues))
    history = client.history(leagues, seasons)
    fixtures = client.fixtures()

    SITE_DATA_DIR.mkdir(parents=True, exist_ok=True)
    backtest_file = SITE_DATA_DIR / "backtest.json"
    if skip_backtest and backtest_file.exists():
        summary = json.loads(backtest_file.read_text(encoding="utf-8"))
    else:
        logger.info("Running walk-forward backtest")
        start = datetime(int("20" + seasons[1][:2]), 7, 1)
        summary = backtest.summarize(backtest.run(history, start))
        try:  # closing-line test of the assistant's rule (see predictor/clv_study.py)
            summary["clv_study"] = clv_study.study()
        except (OSError, ValueError) as exc:
            logger.warning("CLV study failed: %s", exc)
        summary["generated_at"] = datetime.now(timezone.utc).isoformat()
        backtest_file.write_text(json.dumps(summary, ensure_ascii=False, indent=1), encoding="utf-8")
    weights = summary.get("weights", {"model_1x2": 0.0, "model_ou25": 0.0})
    w_1x2, w_ou = float(weights["model_1x2"]), float(weights["model_ou25"])

    now_uk = _uk_naive_now()
    ratings: dict[str, model.Ratings] = {}
    for league in leagues:
        try:
            ratings[league] = model.fit(history.get(league, []), now_uk, league)
        except ValueError as exc:
            logger.warning("%s", exc)

    window_start, window_end = now_uk - timedelta(hours=2), now_uk + timedelta(days=UPCOMING_DAYS)
    upcoming = [m for m in fixtures if m.league in ratings and window_start <= m.kickoff <= window_end]
    sources = {m.key: "football-data" for m in upcoming}

    # Fixtures announced further ahead (no odds yet): model-only until football-data publishes odds.
    unmatched_teams: list[str] = []
    if with_schedule:
        known = {
            lg: {m.home for m in history[lg][-400:]} | {m.away for m in history[lg][-400:]}
            for lg in ratings
        }
        extra, unmatched_teams = schedule.upcoming(known, now_uk.date(), UPCOMING_DAYS)
        seen = {(m.league, m.home, m.away) for m in upcoming}
        for m in extra:
            if (m.league, m.home, m.away) in seen or not (window_start <= m.kickoff <= window_end):
                continue
            seen.add((m.league, m.home, m.away))
            upcoming.append(m)
            sources[m.key] = "espn"
        if unmatched_teams:
            logger.warning("Unmatched ESPN team names (matches skipped): %s", unmatched_teams)
    upcoming.sort(key=lambda m: (m.kickoff, m.league))
    news = NewsClient() if with_news else None

    matches_out = []
    for m in upcoming:
        r = ratings[m.league]
        played = history[m.league]
        matrix = r.score_matrix(m.home, m.away)
        mod = model.markets(matrix)
        mkt_1x2 = implied_probabilities(m.odds_ref) if m.odds_ref else None
        mkt_ou = implied_pair(*m.ou25_avg) if m.ou25_avg else None

        final = {k: blend(mod[k], mkt_1x2[i] if mkt_1x2 else None, w_1x2) for i, k in enumerate(MARKETS_1X2)}
        total = sum(final.values())
        final = {k: v / total for k, v in final.items()}
        final["over25"] = blend(mod["over25"], mkt_ou[0] if mkt_ou else None, w_ou)
        final["under25"] = 1 - final["over25"]
        final["btts_yes"], final["btts_no"] = mod["btts_yes"], mod["btts_no"]
        final["home_or_draw"] = final["home"] + final["draw"]
        final["away_or_draw"] = final["away"] + final["draw"]
        final["home_or_away"] = final["home"] + final["away"]

        lam, mu = r.expected_goals(m.home, m.away)
        divergence = max(abs(mod[k] - mkt_1x2[i]) for i, k in enumerate(MARKETS_1X2)) if mkt_1x2 else None
        team_news = {"home": [], "away": []}
        if news is not None and m.kickoff <= now_uk + timedelta(days=NEWS_DAYS):
            team_news = {"home": news.team_news(m.home, m.league), "away": news.team_news(m.away, m.league)}

        matches_out.append(
            {
                "id": m.key,
                "league": m.league,
                "kickoff": _to_utc_iso(m.kickoff),
                "home": m.home,
                "away": m.away,
                "expected_goals": [_r(lam, 2), _r(mu, 2)],
                "top_scores": model.top_scores(matrix, 4),
                "prob": {k: _r(v) for k, v in final.items()},
                "model": {k: _r(v) for k, v in mod.items()},
                "market": (
                    {"home": _r(mkt_1x2[0]), "draw": _r(mkt_1x2[1]), "away": _r(mkt_1x2[2]),
                     "over25": _r(mkt_ou[0]) if mkt_ou else None, "under25": _r(mkt_ou[1]) if mkt_ou else None}
                    if mkt_1x2 else None
                ),
                "reference_source": m.odds_ref_source,
                "fixture_source": sources.get(m.key, "football-data"),
                "odds": {
                    "reference": _odds_dict(m.odds_ref),
                    "average": _odds_dict(m.odds_avg),
                    "best": _odds_dict(m.odds_max),
                    "ou25_average": list(m.ou25_avg) if m.ou25_avg else None,
                    "average_margin": _r(margin(m.odds_avg)) if m.odds_avg else None,
                },
                "divergence": _r(divergence),
                "known_teams": [r.knows(m.home), r.knows(m.away)],
                "form": {"home": _form(m.home, played, m.kickoff), "away": _form(m.away, played, m.kickoff)},
                "h2h": _h2h(m.home, m.away, played),
                "news": team_news,
            }
        )

    # Odds of French-licensed bookmakers (only when ODDS_API_KEY is set; cached once a day).
    french = odds_api.fetch()
    teams_by_league = {
        lg: {m.home for m in history[lg][-400:]} | {m.away for m in history[lg][-400:]} for lg in ratings
    }
    french_count = odds_api.attach(matches_out, french, teams_by_league) if french.get("leagues") else 0
    sharp_reference = sum(_use_sharp_reference(m, w_1x2, w_ou) for m in matches_out)
    french_reference = sum(_use_french_consensus(m, w_1x2, w_ou) for m in matches_out)
    for m in matches_out:
        m["advice"] = _advice(m)
    other_events = _other_sport_events(french, datetime.now(timezone.utc))

    generated_at = datetime.now(timezone.utc).isoformat()
    payload = {
        "generated_at": generated_at,
        "weights": {"model_1x2": w_1x2, "model_ou25": w_ou},
        "leagues": {code: {"name": name, "flag": flag}
                    for code, (name, flag) in {**LEAGUES, **odds_api.OTHER_SPORTS}.items()},
        "reference_odds_published": client.fixtures_published_at(),
        "french_odds": {
            "fetched_at": french.get("fetched_at"),
            "remaining_credits": french.get("remaining"),
            "errors": french.get("errors", []),
            "leagues": sorted((french.get("leagues") or {}).keys()),
        },
        "matches": matches_out,
        "other_events": other_events,
    }
    (SITE_DATA_DIR / "predictions.json").write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    tables = {
        code: {"fitted_at": r.fitted_at.isoformat(), "home_advantage": _r(r.home_adv, 3), "rho": _r(r.rho, 3),
               "teams": r.table()}
        for code, r in ratings.items()
    }
    (SITE_DATA_DIR / "ratings.json").write_text(json.dumps(tables, ensure_ascii=False), encoding="utf-8")
    # Recent results, keyed like match ids, so the app can settle logged bets automatically.
    recent_cutoff = now_uk - timedelta(days=21)
    results = {
        m.key: [m.home_goals, m.away_goals]
        for matches in history.values() for m in matches
        if m.played and m.kickoff >= recent_cutoff
    }
    if with_schedule:  # ESPN scores arrive right after the final whistle (football-data: ~2x/week)
        for m in schedule.recent_results(teams_by_league, now_uk.date(), days=4):
            results.setdefault(m.key, [m.home_goals, m.away_goals])
    (SITE_DATA_DIR / "results.json").write_text(
        json.dumps({"generated_at": generated_at, "results": results}, ensure_ascii=False), encoding="utf-8"
    )
    info = {
        "generated_at": generated_at,
        "matches": len(matches_out),
        "leagues": len(ratings),
        "matches_with_odds": sum(1 for m in matches_out if m["market"]),
        "matches_with_french_odds": french_count,
        "matches_with_sharp_reference": sharp_reference,
        "matches_with_advice": sum(1 for m in matches_out if m["advice"]["1x2"]),
        "other_events": len(other_events),
        "other_events_with_advice": sum(1 for m in other_events if m["advice"]["1x2"]),
        "matches_with_french_reference": french_reference,
        "odds_api_remaining": french.get("remaining"),
        "odds_api_errors": french.get("errors", []),
        "unmatched_teams": unmatched_teams,
        "news_requests_failed": news.failures if news else None,
        "duration_seconds": round(time.time() - started, 1),
    }
    logger.info("Build done: %s", info)
    return info


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--skip-backtest", action="store_true", help="reuse site/data/backtest.json if present")
    parser.add_argument("--no-news", action="store_true", help="do not query Google News")
    parser.add_argument("--no-schedule", action="store_true", help="do not add ESPN fixtures (no odds yet)")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    logging.getLogger("httpx").setLevel(logging.WARNING)
    info = build(skip_backtest=args.skip_backtest, with_news=not args.no_news, with_schedule=not args.no_schedule)
    print(json.dumps(info, indent=1, ensure_ascii=False))


if __name__ == "__main__":
    main()
