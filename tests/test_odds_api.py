"""The Odds API integration: parsing, quota/cache rules, attaching to matches (no network)."""

from __future__ import annotations

import json
from datetime import datetime, timezone

import httpx

from predictor import odds_api

EVENT = {
    "id": "abc",
    "sport_key": "soccer_france_ligue_one",
    "commence_time": "2026-12-05T16:15:00Z",
    "home_team": "Lille OSC",
    "away_team": "AJ Auxerre",
    "bookmakers": [
        {"key": "winamax_fr", "title": "Winamax", "markets": [
            {"key": "h2h", "last_update": "2026-12-01T14:00:00Z", "outcomes": [
                {"name": "Lille OSC", "price": 1.62}, {"name": "AJ Auxerre", "price": 5.6}, {"name": "Draw", "price": 4.1}]},
            {"key": "totals", "outcomes": [
                {"name": "Over", "price": 1.85, "point": 2.5}, {"name": "Under", "price": 1.95, "point": 2.5},
                {"name": "Over", "price": 3.1, "point": 3.5}]},
        ]},
        {"key": "betclic_fr", "title": "Betclic", "markets": [
            {"key": "h2h", "outcomes": [
                {"name": "Lille OSC", "price": 1.6}, {"name": "AJ Auxerre", "price": 5.9}, {"name": "Draw", "price": 4.0}]}]},
        {"key": "pinnacle", "title": "Pinnacle", "markets": [
            {"key": "h2h", "last_update": "2026-12-01T14:05:00Z", "outcomes": [
                {"name": "Lille OSC", "price": 1.70}, {"name": "AJ Auxerre", "price": 5.9}, {"name": "Draw", "price": 4.2}]}]},
        {"key": "betfair_ex_eu", "title": "Betfair", "markets": []},
        {"key": "bet365", "title": "Bet365", "markets": [
            {"key": "h2h", "outcomes": [{"name": "Lille OSC", "price": 1.6}]}]},
    ],
}


def test_parse_event_reads_1x2_and_totals_25_only() -> None:
    ev = odds_api.parse_event(EVENT)
    assert set(ev["books"]) == {"winamax_fr", "betclic_fr", "pinnacle"}  # empty / unknown books skipped
    assert ev["books"]["pinnacle"]["home"] == 1.70
    wina = ev["books"]["winamax_fr"]
    assert (wina["home"], wina["draw"], wina["away"]) == (1.62, 4.1, 5.6)
    assert (wina["over25"], wina["under25"]) == (1.85, 1.95)
    assert "over25" not in ev["books"]["betclic_fr"]


class FakeApi:
    """Odds endpoint costs 2 credits; the events endpoint is free and lists the `soon` sports."""

    def __init__(self, remaining: int = 100, status: int = 200, soon: tuple[str, ...] = ("ligue_one",),
                 kickoff: str = "2026-12-01T19:00:00Z") -> None:
        self.calls: list[str] = []      # priced (paid) requests only
        self.events: list[str] = []
        self.remaining = remaining
        self.status = status
        self.soon = soon
        self.kickoff = kickoff

    def __call__(self, url, params, headers, timeout):
        assert headers == {"x-api-key": "k"}
        if url.endswith("/events"):
            self.events.append(url)
            body = [{"commence_time": self.kickoff}] if any(s in url for s in self.soon) else []
            return httpx.Response(200, json=body, request=httpx.Request("GET", url))
        self.calls.append(url)
        assert params["markets"] == ("h2h" if "basketball" in url else "h2h,totals")
        # 7 bookmakers <= 10 = one region: Pinnacle and Betfair cost no extra credit.
        assert params["bookmakers"] == "winamax_fr,betclic_fr,unibet_fr,pmu_fr,netbet_fr,pinnacle,betfair_ex_eu"
        assert "regions" not in params
        self.remaining -= len(params["markets"].split(","))
        body = [EVENT] if "ligue_one" in url else []
        return httpx.Response(self.status, json=body, headers={"x-requests-remaining": str(self.remaining)},
                              request=httpx.Request("GET", url))


AT = lambda d, h, mi=0: datetime(2026, 12, d, h, mi, tzinfo=timezone.utc)  # noqa: E731


def test_fetch_prices_only_leagues_playing_soon(tmp_path, monkeypatch) -> None:
    cache = tmp_path / "odds.json"
    api = FakeApi(remaining=300, soon=("ligue_one", "soccer_epl"))
    monkeypatch.setattr(httpx, "get", api)
    monkeypatch.delenv("ODDS_API_LEAGUES", raising=False)

    first = odds_api.fetch(api_key="k", now=AT(1, 10), force=False, cache_path=cache, event="schedule")
    assert len(api.events) == 9 and len(api.calls) == 2            # 9 free checks, 2 leagues priced
    assert set(first["league_fetched_at"]) == {"F1", "E0"} and "F1" in first["leagues"]
    assert first["spent"] == {"date": "2026-12-01", "credits": 4}

    # 3 h later: those leagues are fresh (< 6 h), nothing else plays soon -> no credit spent.
    odds_api.fetch(api_key="k", now=AT(1, 13), force=False, cache_path=cache, event="schedule")
    assert len(api.calls) == 2
    # 7 h later: re-priced (odds closer to kick-off).
    odds_api.fetch(api_key="k", now=AT(1, 17), force=False, cache_path=cache, event="schedule")
    assert len(api.calls) == 4


def test_code_push_never_spends_credits(tmp_path, monkeypatch) -> None:
    cache = tmp_path / "odds.json"
    cache.write_text(json.dumps({"fetched_at": AT(1, 6).isoformat(), "leagues": {"F1": []}}), encoding="utf-8")
    monkeypatch.setattr(httpx, "get", api := FakeApi())
    out = odds_api.fetch(api_key="k", now=AT(2, 9), force=False, cache_path=cache, event="push")
    assert api.calls == [] and api.events == [] and out["leagues"] == {"F1": []}
    assert out["league_fetched_at"] == {"F1": AT(1, 6).isoformat()}  # old cache format upgraded


def test_daily_allowance_keeps_credits_for_the_rest_of_the_month(tmp_path, monkeypatch) -> None:
    cache = tmp_path / "odds.json"
    # 40 credits left on 28/12 (4 days incl. today): (40 - 10 reserve) // 4 = 7 -> 3 leagues max today.
    cache.write_text(json.dumps({"remaining": "40", "leagues": {}}), encoding="utf-8")
    soon = ("ligue_one", "ligue_two", "epl", "la_liga", "serie_a", "bundesliga", "primeira", "eredivisie")
    monkeypatch.setattr(httpx, "get", api := FakeApi(remaining=40, soon=soon, kickoff="2026-12-28T19:00:00Z"))
    monkeypatch.delenv("ODDS_API_LEAGUES", raising=False)
    out = odds_api.fetch(api_key="k", now=datetime(2026, 12, 28, 9, 0, tzinfo=timezone.utc), force=False,
                         cache_path=cache, event="schedule")
    assert len(api.calls) == 3 and out["spent"]["credits"] == 6
    assert any("budget du jour" in e for e in out["errors"])
    assert odds_api._allowance({"remaining": "12"}, AT(28, 9)) == 0    # reserve never touched


def test_fetch_without_key_does_nothing(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr(httpx, "get", lambda *a, **k: (_ for _ in ()).throw(AssertionError("no call")))
    assert odds_api.fetch(api_key="", cache_path=tmp_path / "none.json") == {}


def test_rejected_key_keeps_previous_odds(tmp_path, monkeypatch) -> None:
    cache = tmp_path / "odds.json"
    cache.write_text(json.dumps({"fetched_at": "2026-11-29T15:00:00+00:00", "leagues": {"F1": []}}), encoding="utf-8")
    monkeypatch.setattr(httpx, "get", FakeApi(status=401, kickoff="2026-12-01T19:00:00Z"))
    monkeypatch.setenv("ODDS_API_LEAGUES", "F1")
    out = odds_api.fetch(api_key="k", now=datetime(2026, 12, 1, 15, 0, tzinfo=timezone.utc), force=False,
                         cache_path=cache, event="schedule")
    assert out["leagues"] == {"F1": []} and out["errors"] == ["clé API refusée"]


def test_attach_maps_names_and_checks_kickoff() -> None:
    odds = {"fetched_at": "2026-12-01T15:00:00+00:00", "leagues": {"F1": [odds_api.parse_event(EVENT)]}}
    matches = [
        {"league": "F1", "home": "Lille", "away": "Auxerre", "kickoff": "2026-12-05T16:15:00+00:00"},
        {"league": "F1", "home": "Lille", "away": "Auxerre", "kickoff": "2027-03-05T16:15:00+00:00"},  # other leg
        {"league": "F1", "home": "Lens", "away": "Nantes", "kickoff": "2026-12-05T18:00:00+00:00"},
    ]
    n = odds_api.attach(matches, odds, {"F1": {"Lille", "Auxerre", "Lens", "Nantes"}})
    assert n == 1
    assert matches[0]["french_odds"]["books"]["Winamax"]["home"] == 1.62
    assert set(matches[0]["french_odds"]["books"]) == {"Winamax", "Betclic"}  # sharp books kept apart
    assert matches[0]["sharp_odds"]["Pinnacle"]["away"] == 5.9
    assert "french_odds" not in matches[1] and "french_odds" not in matches[2]


def test_sharp_reference_beats_french_median() -> None:
    from predictor import build

    model = {"home": 0.5, "draw": 0.25, "away": 0.25, "over25": 0.55, "under25": 0.45,
             "btts_yes": 0.5, "btts_no": 0.5}
    french = {"Winamax": {"home": 1.62, "draw": 4.1, "away": 5.6}, "Betclic": {"home": 1.6, "draw": 4.0, "away": 5.9}}
    m = {"market": None, "model": model, "french_odds": {"fetched_at": "x", "books": french},
         "sharp_odds": {"Pinnacle": {"home": 1.70, "draw": 4.2, "away": 5.9, "updated": "2026-12-02T14:05:00Z"}}}
    assert build._use_sharp_reference(m, 0.0, 0.0)
    assert m["reference_source"] == "Pinnacle" and m["reference_at"] == "2026-12-02T14:05:00Z"
    assert abs(sum(m["prob"][k] for k in ("home", "draw", "away")) - 1) < 1e-3
    assert m["prob"]["home"] < 1 / 1.62  # Pinnacle's fair price: Winamax's 1.62 is not value here
    assert not build._use_french_consensus(m, 0.0, 0.0)  # sharp reference kept

    absurd = {"market": None, "model": model, "sharp_odds": {"Pinnacle": {"home": 1.1, "draw": 1.5, "away": 2.0}}}
    assert not build._use_sharp_reference(absurd, 0.0, 0.0)  # implausible book ignored


def test_advice_only_with_fresh_pinnacle_quote() -> None:
    from predictor import build

    pin = {"home": 1.70, "draw": 4.2, "away": 5.9, "over25": 1.9, "under25": 2.0, "updated": "2026-12-02T14:05:00Z"}
    base = {"reference_source": "Pinnacle", "kickoff": "2026-12-02T20:00:00+00:00", "sharp_odds": {"Pinnacle": pin},
            "french_odds": {"fetched_at": "2026-12-02T14:23:00+00:00", "books": {}}}
    assert build._advice(base) == {"1x2": True, "ou": True}
    no_totals = {**base, "sharp_odds": {"Pinnacle": {**pin, "over25": None}}}
    assert build._advice(no_totals) == {"1x2": True, "ou": False}          # never the stale O/U average
    assert build._advice({**base, "reference_source": "BFE"}) == {"1x2": False, "ou": False}
    assert build._advice({**base, "reference_source": "FR"}) == {"1x2": False, "ou": False}
    old_quote = {**base, "sharp_odds": {"Pinnacle": {**pin, "updated": "2026-12-01T20:00:00Z"}}}
    assert build._advice(old_quote) == {"1x2": False, "ou": False}         # Pinnacle quote 18 h old
    far = {**base, "kickoff": "2026-12-05T20:00:00+00:00"}
    assert build._advice(far) == {"1x2": False, "ou": False}               # match 3 days after the snapshot


def test_demargin_survives_absurd_quotes() -> None:
    from predictor.market import demargin

    p = demargin([1.01, 1.02, 1.03])  # 194 % margin: no crash
    assert abs(sum(p) - 1) < 1e-9


def test_clv_study_judges_by_closing_line(tmp_path) -> None:
    from predictor import clv_study

    head = "Div,FTR,PSH,PSD,PSA,PSCH,PSCD,PSCA,B365H,B365D,B365A,BWH,BWD,BWA\n"
    # Bet365 pays 2.30 on the home side while Pinnacle says ~2.0 and closes at 2.0: shown edge, no real edge.
    line = "E0,{r},2.04,3.5,3.9,2.04,3.5,3.9,2.30,3.3,3.5,2.0,3.3,3.6\n"
    season = tmp_path / "2526"
    season.mkdir()
    (season / "E0.csv").write_text(head + "".join(line.format(r=r) for r in "HAHDAHDAAH" * 2), encoding="latin-1")
    out = clv_study.study(tmp_path)
    s = out["references"]["Pinnacle"]["edge_5pct"]
    assert s["bets"] == 20 and s["clv"] > 0.05   # closing price unchanged: the edge was real here
    top = [b for b in out["references"]["Pinnacle"]["buckets"] if b["shown"] > 0.05][0]
    assert top["closing"] == top["shown"]  # unchanged closing price -> CLV equals shown edge


def test_nba_costs_one_credit_and_parses_two_way_odds(tmp_path, monkeypatch) -> None:
    cache = tmp_path / "odds.json"
    monkeypatch.setattr(httpx, "get", api := FakeApi(remaining=100, soon=("basketball_nba",)))
    monkeypatch.setenv("ODDS_API_LEAGUES", "F1,NBA")
    out = odds_api.fetch(api_key="k", now=AT(1, 10), force=False, cache_path=cache, event="schedule")
    assert api.calls == ["https://api.the-odds-api.com/v4/sports/basketball_nba/odds"]
    assert out["spent"]["credits"] == 1
    ev = odds_api.parse_event({"home_team": "Boston Celtics", "away_team": "Miami Heat", "commence_time": "x",
                               "bookmakers": [{"key": "pinnacle", "markets": [{"key": "h2h", "outcomes": [
                                   {"name": "Boston Celtics", "price": 1.45}, {"name": "Miami Heat", "price": 2.85}]}]}]})
    assert ev["books"]["pinnacle"] == {"home": 1.45, "away": 2.85, "updated": ""}


def test_nba_events_use_pinnacle_fair_price() -> None:
    from predictor import build

    now = datetime(2026, 12, 2, 15, 0, tzinfo=timezone.utc)
    odds = {"league_fetched_at": {"NBA": "2026-12-02T14:23:00+00:00"}, "leagues": {"NBA": [
        {"home_team": "Boston Celtics", "away_team": "Miami Heat", "commence_time": "2026-12-03T00:30:00Z",
         "books": {"pinnacle": {"home": 1.45, "away": 2.85, "updated": "2026-12-02T14:20:00Z"},
                   "winamax_fr": {"home": 1.40, "away": 3.30, "updated": "2026-12-02T14:21:00Z"}}},
        {"home_team": "Past", "away_team": "Game", "commence_time": "2026-12-02T01:00:00Z",
         "books": {"pinnacle": {"home": 1.5, "away": 2.6}, "winamax_fr": {"home": 1.5, "away": 2.6}}},
    ]}}
    events = build._other_sport_events(odds, now)
    assert len(events) == 1                                   # past game dropped
    e = events[0]
    assert e["league"] == "NBA" and e["advice"] == {"1x2": True, "ou": False}
    assert abs(e["prob"]["home"] + e["prob"]["away"] - 1) < 1e-3
    assert e["prob"]["away"] * 3.30 - 1 > 0.05                # Winamax 3.30 beats Pinnacle's fair price
