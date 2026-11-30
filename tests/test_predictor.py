"""Offline tests for the predictor package (no network)."""

from __future__ import annotations

import json
import random
from datetime import datetime, timedelta

import numpy as np
import pytest

from predictor import backtest, build, market, model
from predictor.config import history_seasons, season_code
from predictor.data import Match, Odds3, parse_csv
from predictor.news import parse_rss

CSV = """﻿Div,Date,Time,HomeTeam,AwayTeam,FTHG,FTAG,FTR,HxG,AxG,PSH,PSD,PSA,BFEH,BFED,BFEA,AvgH,AvgD,AvgA,MaxH,MaxD,MaxA,AvgCH,AvgCD,AvgCA,Avg>2.5,Avg<2.5
F1,21/08/2026,19:45,Marseille,Strasbourg,4,0,H,1.86,0.19,1.75,4.1,4.4,1.78,4.3,4.7,1.72,4.05,4.28,1.78,4.3,4.7,1.73,4.02,4.25,1.51,2.46
F1,22/08/2026,16:15,Lens,Auxerre,,,,,,,,,1.59,4.5,1.32,1.55,4.23,5.37,1.59,4.5,6,,,,1.63,2.21
"""


def test_parse_csv_reads_results_odds_and_rejects_garbage_reference() -> None:
    played, upcoming = parse_csv(CSV)
    assert played.played and played.home_goals == 4 and played.home_xg == 1.86
    assert played.odds_ref == Odds3(1.75, 4.1, 4.4) and played.odds_ref_source == "PS"
    assert played.odds_avg_close == Odds3(1.73, 4.02, 4.25)
    assert played.ou25_avg == (1.51, 2.46)
    assert not upcoming.played
    # BFE away price 1.32 is implausible (book sum > 1.15): falls back to the average
    assert upcoming.odds_ref_source == "Avg"


def test_season_helpers() -> None:
    assert season_code(2026) == "2627"
    assert history_seasons(datetime(2026, 11, 30).date()) == ["2324", "2425", "2526", "2627"]
    assert history_seasons(datetime(2027, 3, 1).date())[-1] == "2627"


def test_power_demargin_sums_to_one_and_shades_longshots() -> None:
    odds = (1.30, 5.50, 11.0)
    power = market.demargin(odds)
    proportional = [(1 / o) / sum(1 / x for x in odds) for o in odds]
    assert sum(power) == pytest.approx(1.0, abs=1e-9)
    assert power[2] < proportional[2]  # longshot gets a lower fair probability
    assert power[0] > proportional[0]


def test_expected_value_and_capped_kelly() -> None:
    assert market.expected_value(0.5, 2.2) == pytest.approx(0.1)
    assert market.kelly_fraction(0.5, 1.8) == 0.0
    assert market.kelly_fraction(0.6, 2.5, fraction=0.25, cap=0.02) == 0.02
    assert market.kelly_fraction(0.52, 2.0, fraction=0.25, cap=0.05) == pytest.approx(0.01)


def _synthetic_league(seed: int = 1, seasons: int = 2) -> list[Match]:
    rng = np.random.default_rng(seed)
    teams = [f"T{i:02d}" for i in range(12)]
    attack = {t: 0.5 - 0.08 * i for i, t in enumerate(teams)}   # T00 strongest
    defence = {t: -0.4 + 0.07 * i for i, t in enumerate(teams)}
    start = datetime(2024, 8, 1)
    matches = []
    day = 0
    for _ in range(seasons * 2):
        for h in teams:
            for a in teams:
                if h == a:
                    continue
                lam = np.exp(0.1 + 0.25 + attack[h] + defence[a])
                mu = np.exp(0.1 + attack[a] + defence[h])
                hg, ag = int(rng.poisson(lam)), int(rng.poisson(mu))
                fair = model.markets(model.score_matrix(lam, mu, 0.0))
                odds = Odds3(*(round(0.95 / fair[k], 2) for k in ("home", "draw", "away")))
                matches.append(Match("X1", start + timedelta(days=day / 6), h, a, hg, ag,
                                     odds_ref=odds, odds_ref_source="PS", odds_avg=odds, odds_max=odds,
                                     odds_avg_close=odds, ou25_avg=(1.9, 1.9)))
                day += 1
    return matches


def test_fit_recovers_team_order_and_home_advantage() -> None:
    matches = _synthetic_league()
    ratings = model.fit(matches, matches[-1].kickoff + timedelta(days=1), "X1")
    table = [row["team"] for row in ratings.table()]
    assert table[0] in {"T00", "T01"} and table[-1] in {"T10", "T11"}
    assert 0.1 < ratings.home_adv < 0.4
    probs = model.markets(ratings.score_matrix("T00", "T11"))
    assert probs["home"] + probs["draw"] + probs["away"] == pytest.approx(1.0, abs=1e-9)
    assert probs["home"] > 0.6
    assert probs["over25"] + probs["under25"] == pytest.approx(1.0)
    assert not ratings.knows("Promoted FC")
    lam_new, _ = ratings.expected_goals("Promoted FC", "T05")
    lam_top, _ = ratings.expected_goals("T00", "T05")
    assert lam_new < lam_top


def test_fit_ignores_future_matches() -> None:
    matches = _synthetic_league()
    cutoff = matches[len(matches) // 2].kickoff
    future_changed = [
        m if m.kickoff < cutoff else Match(m.league, m.kickoff, m.home, m.away, 9, 0)
        for m in matches
    ]
    a = model.fit(matches, cutoff, "X1")
    b = model.fit(future_changed, cutoff, "X1")
    assert np.allclose(a.attack, b.attack) and a.n_matches == b.n_matches


def test_backtest_runs_walk_forward_and_summarizes() -> None:
    matches = _synthetic_league(seasons=2)
    records = backtest.run({"X1": matches}, start=matches[200].kickoff)
    assert records and all(r.kickoff >= matches[200].kickoff for r in records)
    summary = backtest.summarize(records)
    assert summary["available"]
    assert 0.0 <= summary["weights"]["model_1x2"] <= 1.0
    assert summary["scores_1x2"]["market"]["logloss"] < summary["baseline_uniform"]["logloss"]
    assert {"line_shopping_best_odds", "calibration", "per_league"} <= summary.keys()


def test_team_matcher_maps_espn_names_without_false_positives() -> None:
    from predictor.schedule import TeamMatcher, parse_events

    known = {"Paris SG", "Le Havre", "Lens", "Lille", "Auxerre", "Monaco", "St Etienne", "Paris FC", "Lyon"}
    matcher = TeamMatcher(known)
    assert matcher.match("Paris Saint-Germain") == "Paris SG"
    assert matcher.match("Le Havre AC") == "Le Havre"
    assert matcher.match("AJ Auxerre", "Auxerre") == "Auxerre"
    assert matcher.match("AS Monaco") == "Monaco"
    assert matcher.match("Saint-Étienne") == "St Etienne"
    assert matcher.match("Paris FC") == "Paris FC"
    assert matcher.match("Olympique Lyonnais", "Lyon") == "Lyon"
    assert matcher.match("Real Madrid") is None

    events = [{
        "date": "2026-12-05T16:15Z",
        "status": {"type": {"completed": False}},
        "competitions": [{"competitors": [
            {"homeAway": "home", "team": {"displayName": "Lille", "shortDisplayName": "Lille"}},
            {"homeAway": "away", "team": {"displayName": "AJ Auxerre", "shortDisplayName": "Auxerre"}},
        ]}],
    }]
    matches, unmatched = parse_events(events, "F1", matcher)
    assert unmatched == [] and (matches[0].home, matches[0].away) == ("Lille", "Auxerre")
    assert matches[0].kickoff == datetime(2026, 12, 5, 16, 15)  # UK time (GMT in December)


def test_backtest_forwards_fit_parameters() -> None:
    matches = _synthetic_league(seasons=2)
    start = matches[300].kickoff
    short = backtest.run({"X1": matches}, start, refit_days=14, xi=0.05)
    long = backtest.run({"X1": matches}, start, refit_days=14, xi=0.001)
    assert len(short) == len(long) > 0
    assert short[0].model_1x2 != long[0].model_1x2


def test_parse_rss_filters_betting_spam_and_flags_absences() -> None:
    xml = """<rss><channel>
      <item><title>Lens : Thauvin forfait contre Lille - La Voix du Nord</title><link>https://example.org/a</link>
        <source>La Voix du Nord</source><pubDate>Mon, 30 Nov 2026 08:00:00 GMT</pubDate></item>
      <item><title>Lens vs Lille prediction, betting tips and odds - TipsSite</title><link>https://example.org/b</link>
        <source>TipsSite</source><pubDate>Mon, 30 Nov 2026 09:00:00 GMT</pubDate></item>
      <item><title>Lens prépare la réception de Lille - L'Equipe</title><link>https://example.org/c</link>
        <source>L'Equipe</source><pubDate>Sun, 29 Nov 2026 09:00:00 GMT</pubDate></item>
    </channel></rss>"""
    items = parse_rss(xml)
    assert [i["title"] for i in items] == ["Lens : Thauvin forfait contre Lille", "Lens prépare la réception de Lille"]
    assert items[0]["absence_flag"] and not items[1]["absence_flag"]


def test_build_writes_site_data_offline(tmp_path, monkeypatch) -> None:
    history = _synthetic_league()
    now = history[-1].kickoff + timedelta(days=2)
    fixture = Match("F1", now + timedelta(days=1), "T00", "T11", odds_ref=Odds3(1.5, 4.2, 6.5),
                    odds_ref_source="PS", odds_avg=Odds3(1.45, 4.0, 6.0), ou25_avg=(1.7, 2.1))
    league_matches = [Match("F1", m.kickoff, m.home, m.away, m.home_goals, m.away_goals,
                            odds_ref=m.odds_ref, odds_ref_source="PS", odds_avg=m.odds_avg,
                            odds_max=m.odds_max, odds_avg_close=m.odds_avg_close, ou25_avg=m.ou25_avg)
                      for m in history]

    class FakeClient:
        def history(self, leagues, seasons):
            return {lg: (league_matches if lg == "F1" else []) for lg in leagues}

        def fixtures(self):
            return [fixture]

        def fixtures_published_at(self):
            return "2026-11-27T10:25:50+00:00"

    espn_only = Match("F1", now + timedelta(days=4), "T03", "T04")
    duplicate = Match("F1", now + timedelta(days=1, hours=1), "T00", "T11")
    monkeypatch.setattr(build.schedule, "upcoming", lambda known, start, days: ([espn_only, duplicate], []))
    monkeypatch.setattr(build, "FootballDataClient", FakeClient)
    monkeypatch.setattr(build.odds_api, "fetch", lambda: {})
    finished = Match("F1", now - timedelta(days=1), "T05", "T06", 2, 2)
    monkeypatch.setattr(build.schedule, "recent_results", lambda known, end, days=4: [finished])
    monkeypatch.setattr(build, "SITE_DATA_DIR", tmp_path)
    monkeypatch.setattr(build, "_uk_naive_now", lambda: now)
    monkeypatch.setattr(build, "history_seasons", lambda: ["2425", "2526"])
    random.seed(0)

    info = build.build(skip_backtest=False, with_news=False)
    assert info["matches"] == 2 and info["matches_with_odds"] == 1  # ESPN duplicate dropped
    data = json.loads((tmp_path / "predictions.json").read_text(encoding="utf-8"))
    m, later = data["matches"]
    assert m["home"] == "T00" and m["reference_source"] == "PS" and m["fixture_source"] == "football-data"
    assert later["fixture_source"] == "espn" and later["market"] is None
    assert later["prob"]["home"] == pytest.approx(later["model"]["home"], abs=1e-3)
    assert sum(m["prob"][k] for k in ("home", "draw", "away")) == pytest.approx(1.0, abs=1e-3)
    assert m["prob"]["home_or_draw"] == pytest.approx(m["prob"]["home"] + m["prob"]["draw"], abs=1e-3)
    assert len(m["form"]["home"]) == 5
    for name in ("backtest.json", "ratings.json", "results.json"):
        assert (tmp_path / name).exists()
    results = json.loads((tmp_path / "results.json").read_text(encoding="utf-8"))["results"]
    assert results[finished.key] == [2, 2]  # ESPN score available before football-data's update


def test_french_consensus_becomes_reference_when_no_sharp_odds() -> None:
    m = {
        "market": None,
        "model": {"home": 0.6, "draw": 0.25, "away": 0.15, "over25": 0.55, "btts_yes": 0.5, "btts_no": 0.5},
        "french_odds": {"books": {
            "Winamax": {"home": 2.0, "draw": 3.4, "away": 3.9, "over25": 1.9, "under25": 1.9},
            "Betclic": {"home": 2.1, "draw": 3.3, "away": 3.7, "over25": 1.95, "under25": 1.85},
            "Unibet": {"home": 2.05, "draw": 3.35, "away": 3.8},
        }},
    }
    assert build._use_french_consensus(m, 0.0, 0.0)
    assert m["reference_source"] == "FR" and m["market"]["home"] > m["market"]["away"]
    assert m["prob"]["home"] == m["market"]["home"]  # weight 0 on the model -> market
    assert sum(m["prob"][k] for k in ("home", "draw", "away")) == pytest.approx(1.0, abs=1e-3)
    assert m["prob"]["over25"] == pytest.approx(0.5, abs=0.02)
    single = {"market": None, "model": m["model"], "french_odds": {"books": {"Winamax": {"home": 2, "draw": 3, "away": 4}}}}
    assert not build._use_french_consensus(single, 0.0, 0.0)  # one bookmaker is not a consensus
