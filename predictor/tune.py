"""Tune Dixon-Coles hyper-parameters on the backtest: python -m predictor.tune

Coordinate search (half-life, then ridge, then xG weight) minimising the model's
1X2 log loss on the *first* half of the backtest period; the second half is
reported untouched, so the improvement shown is out-of-sample.
"""

from __future__ import annotations

import json
import logging
import math
import time
from datetime import datetime

from predictor import backtest
from predictor.config import DECAY_XI, LEAGUES, RIDGE, XG_WEIGHT, history_seasons
from predictor.data import FootballDataClient

HALF_LIVES = (60.0, 90.0, 120.0, 180.0, 270.0, 400.0)
RIDGES = (0.01, 0.05, 0.1, 0.2, 0.4)
XG_WEIGHTS = (0.0, 0.3, 0.5, 0.7, 1.0)


def _evaluate(history, start, params) -> tuple[float, float, float]:
    records = backtest.run(history, start, refit_days=14, **params)
    half = len(records) // 2
    tune, test = records[:half], records[half:]
    ll = lambda rs: backtest._logloss_1x2(rs, 1.0)  # noqa: E731 - model only
    xg_recs = [r for r in test if r.kickoff >= datetime(int("20" + history_seasons()[-1][:2]), 7, 1)]
    return ll(tune), ll(test), ll(xg_recs) if xg_recs else float("nan")


def main() -> None:
    logging.basicConfig(level=logging.WARNING)
    seasons = history_seasons()
    history = FootballDataClient().history(list(LEAGUES), seasons)
    start = datetime(int("20" + seasons[1][:2]), 7, 1)
    params = {"xi": DECAY_XI, "ridge": RIDGE, "xg_weight": XG_WEIGHT}
    results = []

    def score(p):
        t0 = time.time()
        tune_ll, test_ll, xg_ll = _evaluate(history, start, p)
        row = {"half_life": round(math.log(2) / p["xi"]), "ridge": p["ridge"], "xg_weight": p["xg_weight"],
               "tune_logloss": round(tune_ll, 5), "test_logloss": round(test_ll, 5),
               "current_season_logloss": round(xg_ll, 5), "seconds": round(time.time() - t0)}
        results.append(row)
        print(json.dumps(row), flush=True)
        return tune_ll

    baseline = score(params)
    best = baseline
    for name, grid in (("xi", [math.log(2) / h for h in HALF_LIVES]), ("ridge", RIDGES), ("xg_weight", XG_WEIGHTS)):
        for value in grid:
            if math.isclose(value, params[name]):
                continue
            candidate = {**params, name: value}
            s = score(candidate)
            if s < best:
                best, params = s, candidate
    print("BEST", json.dumps({"half_life": round(math.log(2) / params["xi"]), "ridge": params["ridge"],
                              "xg_weight": params["xg_weight"], "tune_logloss": round(best, 5),
                              "baseline_tune_logloss": round(baseline, 5)}))


if __name__ == "__main__":
    main()
