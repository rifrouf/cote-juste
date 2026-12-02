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
    def __init__(self, remaining: int = 100, status: int = 200) -> None:
        self.calls: list[str] = []
        self.remaining = remaining
        self.status = status

    def __call__(self, url, params, headers, timeout):
        self.calls.append(url)
        assert headers == {"x-api-key": "k"} and params["markets"] == "h2h,totals"
        # 7 bookmakers <= 10 = one region: Pinnacle and Betfair cost no extra credit.
        assert params["bookmakers"] == "winamax_fr,betclic_fr,unibet_fr,pmu_fr,netbet_fr,pinnacle,betfair_ex_eu"
        assert "regions" not in params
        self.remaining -= 2
        body = [EVENT] if "ligue_one" in url else []
        return httpx.Response(self.status, json=body, headers={"x-requests-remaining": str(self.remaining)},
                              request=httpx.Request("GET", url))


def test_fetch_respects_quota_and_daily_cache(tmp_path, monkeypatch) -> None:
    cache = tmp_path / "odds.json"
    api = FakeApi(remaining=5)  # enough for 2 leagues only (2 credits each)
    monkeypatch.setattr(httpx, "get", api)
    monkeypatch.delenv("ODDS_API_LEAGUES", raising=False)
    afternoon = datetime(2026, 12, 1, 15, 0, tzinfo=timezone.utc)

    first = odds_api.fetch(api_key="k", now=afternoon, force=False, cache_path=cache)
    assert len(api.calls) == 2 and "quota épuisé : récupération arrêtée" in first["errors"]
    assert "F1" in first["leagues"] and json.loads(cache.read_text(encoding="utf-8"))["fetched_at"]

    # Same day, later run: served from cache, no request spent.
    again = odds_api.fetch(api_key="k", now=datetime(2026, 12, 1, 20, 0, tzinfo=timezone.utc), force=False,
                           cache_path=cache)
    assert len(api.calls) == 2 and again["fetched_at"] == first["fetched_at"]
    # Next morning (before 14:00 UTC): still cached; next afternoon: refreshed.
    odds_api.fetch(api_key="k", now=datetime(2026, 12, 2, 6, 0, tzinfo=timezone.utc), force=False, cache_path=cache)
    assert len(api.calls) == 2


def test_fetch_survives_delayed_or_skipped_runs(tmp_path, monkeypatch) -> None:
    cache = tmp_path / "odds.json"
    monkeypatch.setattr(httpx, "get", api := FakeApi(remaining=400))
    monkeypatch.setenv("ODDS_API_LEAGUES", "F1")
    at = lambda d, h, mi=0: datetime(2026, 12, d, h, mi, tzinfo=timezone.utc)  # noqa: E731
    cache.write_text(json.dumps({"fetched_at": at(1, 6, 45).isoformat(), "leagues": {"F1": []}}), encoding="utf-8")

    odds_api.fetch(api_key="k", now=at(1, 23, 28), force=False, cache_path=cache)  # same day: never twice
    assert len(api.calls) == 0
    odds_api.fetch(api_key="k", now=at(2, 7, 42), force=False, cache_path=cache)   # new day, morning, 25 h old
    assert len(api.calls) == 0
    odds_api.fetch(api_key="k", now=at(2, 14, 30), force=False, cache_path=cache)  # afternoon: refreshed
    assert len(api.calls) == 1
    # Afternoon runs of day 3 skipped by GitHub: the next morning run catches up (> 30 h).
    odds_api.fetch(api_key="k", now=at(4, 5, 20), force=False, cache_path=cache)
    assert len(api.calls) == 2


def test_fetch_without_key_does_nothing(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr(httpx, "get", lambda *a, **k: (_ for _ in ()).throw(AssertionError("no call")))
    assert odds_api.fetch(api_key="", cache_path=tmp_path / "none.json") == {}


def test_rejected_key_keeps_previous_odds(tmp_path, monkeypatch) -> None:
    cache = tmp_path / "odds.json"
    cache.write_text(json.dumps({"fetched_at": "2026-11-29T15:00:00+00:00", "leagues": {"F1": []}}), encoding="utf-8")
    monkeypatch.setattr(httpx, "get", FakeApi(status=401))
    out = odds_api.fetch(api_key="k", now=datetime(2026, 12, 1, 15, 0, tzinfo=timezone.utc), force=False,
                         cache_path=cache)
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
