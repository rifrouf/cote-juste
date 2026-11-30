"""Walk-forward backtest: refit weekly on past data only, predict the following week.

Honesty rules:
- no look-ahead (ratings fitted strictly before each prediction window);
- the model/market blend weight is chosen on the first (older) half of the period,
  and profitability is reported on the second (more recent) half only.
"""

from __future__ import annotations

import logging
import math
from dataclasses import dataclass
from datetime import datetime, timedelta

from predictor import model
from predictor.config import BACKTEST_MIN_TRAIN_MATCHES, BACKTEST_REFIT_DAYS
from predictor.data import Match, Odds3
from predictor.market import implied_pair, implied_probabilities

logger = logging.getLogger(__name__)

OUTCOMES_1X2 = ("home", "draw", "away")
WEIGHT_GRID = [round(x * 0.05, 2) for x in range(21)]
EDGE_THRESHOLDS = (0.02, 0.05, 0.10)


@dataclass
class Record:
    league: str
    kickoff: datetime
    result: int                      # 0 home, 1 draw, 2 away
    over25: bool
    model_1x2: tuple[float, float, float]
    market_1x2: tuple[float, float, float] | None
    model_over: float
    market_over: float | None
    odds_avg: Odds3 | None
    odds_max: Odds3 | None
    odds_close: Odds3 | None
    ou_avg: tuple[float, float] | None


def _result(m: Match) -> int:
    if m.home_goals > m.away_goals:  # type: ignore[operator]
        return 0
    return 1 if m.home_goals == m.away_goals else 2


def run(history: dict[str, list[Match]], start: datetime, refit_days: int = BACKTEST_REFIT_DAYS,
        **fit_params: float) -> list[Record]:
    """`fit_params` (xi, xg_weight, ridge) are forwarded to model.fit, for tuning."""
    records: list[Record] = []
    for league, matches in history.items():
        played = [m for m in matches if m.played]
        if not played:
            continue
        cursor = max(start, played[0].kickoff)
        end = played[-1].kickoff + timedelta(days=1)
        while cursor < end:
            window_end = cursor + timedelta(days=refit_days)
            targets = [m for m in played if cursor <= m.kickoff < window_end]
            if targets and sum(1 for m in played if m.kickoff < cursor) >= BACKTEST_MIN_TRAIN_MATCHES:
                try:
                    ratings = model.fit(played, cursor, league, **fit_params)
                except ValueError:
                    ratings = None
                if ratings is not None:
                    for m in targets:
                        if not (ratings.knows(m.home) and ratings.knows(m.away)):
                            continue  # skip first games of promoted teams: no rating yet
                        mk = model.markets(ratings.score_matrix(m.home, m.away))
                        records.append(
                            Record(
                                league=league,
                                kickoff=m.kickoff,
                                result=_result(m),
                                over25=(m.home_goals + m.away_goals) >= 3,  # type: ignore[operator]
                                model_1x2=(mk["home"], mk["draw"], mk["away"]),
                                market_1x2=implied_probabilities(m.odds_ref) if m.odds_ref else None,
                                model_over=mk["over25"],
                                market_over=implied_pair(*m.ou25_avg)[0] if m.ou25_avg else None,
                                odds_avg=m.odds_avg,
                                odds_max=m.odds_max,
                                odds_close=m.odds_avg_close,
                                ou_avg=m.ou25_avg,
                            )
                        )
            cursor = window_end
        logger.info("backtest %s: %d records", league, sum(1 for r in records if r.league == league))
    records.sort(key=lambda r: r.kickoff)
    return records


# ----------------------------------------------------------------------------- metrics
def _blend3(r: Record, w: float) -> tuple[float, float, float]:
    if r.market_1x2 is None:
        return r.model_1x2
    return tuple(w * a + (1 - w) * b for a, b in zip(r.model_1x2, r.market_1x2))  # type: ignore[return-value]


def _blend_over(r: Record, w: float) -> float:
    return r.model_over if r.market_over is None else w * r.model_over + (1 - w) * r.market_over


def _logloss_1x2(records: list[Record], w: float) -> float:
    return -sum(math.log(max(1e-12, _blend3(r, w)[r.result])) for r in records) / max(1, len(records))


def _brier_1x2(records: list[Record], w: float) -> float:
    total = 0.0
    for r in records:
        p = _blend3(r, w)
        total += sum((p[k] - (1.0 if k == r.result else 0.0)) ** 2 for k in range(3))
    return total / max(1, len(records))


def _logloss_over(records: list[Record], w: float) -> float:
    total = 0.0
    for r in records:
        p = _blend_over(r, w)
        total -= math.log(max(1e-12, p if r.over25 else 1 - p))
    return total / max(1, len(records))


def _best_weight(records: list[Record], loss) -> float:
    return min(WEIGHT_GRID, key=lambda w: loss(records, w))


def _calibration(records: list[Record], w: float, bins: int = 10) -> list[dict]:
    buckets = [[0.0, 0.0, 0] for _ in range(bins)]
    for r in records:
        p = _blend3(r, w)
        for k in range(3):
            b = min(bins - 1, int(p[k] * bins))
            buckets[b][0] += p[k]
            buckets[b][1] += 1.0 if k == r.result else 0.0
            buckets[b][2] += 1
    return [
        {"predicted": round(s / n, 4), "observed": round(o / n, 4), "count": n}
        for s, o, n in buckets if n >= 30
    ]


def _value_sim(records: list[Record], w_1x2: float, w_ou: float, threshold: float) -> dict:
    bets = wins = 0
    profit = 0.0
    clv_sum, clv_n = 0.0, 0
    for r in records:
        if r.odds_avg is not None:
            p = _blend3(r, w_1x2)
            odds = (r.odds_avg.home, r.odds_avg.draw, r.odds_avg.away)
            for k in range(3):
                if p[k] * odds[k] - 1 >= threshold:
                    bets += 1
                    won = r.result == k
                    wins += won
                    profit += odds[k] - 1 if won else -1.0
                    if r.odds_close is not None:
                        close = (r.odds_close.home, r.odds_close.draw, r.odds_close.away)[k]
                        clv_sum += odds[k] / close - 1
                        clv_n += 1
        if r.ou_avg is not None:
            p_over = _blend_over(r, w_ou)
            for prob, price, won in ((p_over, r.ou_avg[0], r.over25), (1 - p_over, r.ou_avg[1], not r.over25)):
                if prob * price - 1 >= threshold:
                    bets += 1
                    wins += won
                    profit += price - 1 if won else -1.0
    return {
        "threshold": threshold,
        "bets": bets,
        "hit_rate": round(wins / bets, 4) if bets else None,
        "roi": round(profit / bets, 4) if bets else None,
        "profit_units": round(profit, 2),
        "clv": round(clv_sum / clv_n, 4) if clv_n else None,
    }


def _line_shopping_sim(records: list[Record], threshold: float, field: str) -> dict:
    """Bet when a bookmaker price beats the sharp market's fair price by `threshold`."""
    bets = wins = 0
    profit = 0.0
    for r in records:
        quoted = getattr(r, field)
        if r.market_1x2 is None or quoted is None:
            continue
        odds = (quoted.home, quoted.draw, quoted.away)
        for k in range(3):
            if r.market_1x2[k] * odds[k] - 1 >= threshold:
                bets += 1
                won = r.result == k
                wins += won
                profit += odds[k] - 1 if won else -1.0
    return {
        "threshold": threshold,
        "bets": bets,
        "share_of_outcomes": round(bets / max(1, 3 * sum(1 for r in records if r.market_1x2)), 4),
        "hit_rate": round(wins / bets, 4) if bets else None,
        "roi": round(profit / bets, 4) if bets else None,
        "profit_units": round(profit, 2),
    }


def summarize(records: list[Record]) -> dict:
    if len(records) < 200:
        return {"available": False, "records": len(records)}
    half = len(records) // 2
    tune, test = records[:half], records[half:]
    with_market = [r for r in tune if r.market_1x2 is not None]
    with_ou = [r for r in tune if r.market_over is not None]
    w_1x2 = _best_weight(with_market, _logloss_1x2) if with_market else 1.0
    w_ou = _best_weight(with_ou, _logloss_over) if with_ou else 1.0

    test_market = [r for r in test if r.market_1x2 is not None]
    baseline = {
        "logloss": round(-math.log(1 / 3), 4),
        "brier": round(2 / 3, 4),
    }
    scores = {
        name: {"logloss": round(_logloss_1x2(test_market, w), 4), "brier": round(_brier_1x2(test_market, w), 4)}
        for name, w in (("model", 1.0), ("market", 0.0), ("blend", w_1x2))
    }
    per_league = {}
    for league in sorted({r.league for r in test_market}):
        subset = [r for r in test_market if r.league == league]
        per_league[league] = {
            "matches": len(subset),
            "model_logloss": round(_logloss_1x2(subset, 1.0), 4),
            "market_logloss": round(_logloss_1x2(subset, 0.0), 4),
            "blend_logloss": round(_logloss_1x2(subset, w_1x2), 4),
        }
    return {
        "available": True,
        "records": len(records),
        "period": {"from": records[0].kickoff.date().isoformat(), "to": records[-1].kickoff.date().isoformat()},
        "test_period": {"from": test[0].kickoff.date().isoformat(), "to": test[-1].kickoff.date().isoformat(),
                        "matches": len(test)},
        "weights": {"model_1x2": w_1x2, "model_ou25": w_ou},
        "baseline_uniform": baseline,
        "scores_1x2": scores,
        "ou25_logloss": {
            "model": round(_logloss_over([r for r in test if r.market_over is not None], 1.0), 4),
            "market": round(_logloss_over([r for r in test if r.market_over is not None], 0.0), 4),
            "blend": round(_logloss_over([r for r in test if r.market_over is not None], w_ou), 4),
        },
        "calibration": _calibration(test_market, w_1x2),
        "value_bets_avg_odds": [_value_sim(test, w_1x2, w_ou, t) for t in EDGE_THRESHOLDS],
        "line_shopping_best_odds": [_line_shopping_sim(test, t, "odds_max") for t in EDGE_THRESHOLDS],
        "line_shopping_avg_odds": [_line_shopping_sim(test, t, "odds_avg") for t in EDGE_THRESHOLDS],
        "per_league": per_league,
    }
