"""Bookmaker odds <-> probabilities, blending, expected value and stake sizing."""

from __future__ import annotations

from collections.abc import Sequence

from scipy.optimize import brentq

from predictor.data import Odds3


def demargin(odds: Sequence[float]) -> list[float]:
    """Fair probabilities with the *power* method: p_i = (1/o_i)^k, sum p_i = 1.

    Unlike proportional normalisation, it assigns more of the bookmaker margin to
    long shots (favourite-longshot bias). Backtested on 2024-2026 data it gives
    better log loss and removes most of the false "value" on outsiders.
    """
    inv = [1.0 / o for o in odds]
    total = sum(inv)
    if total <= 1.0:  # no margin (or exchange-like book): proportional is exact enough
        return [v / total for v in inv]
    try:
        k = brentq(lambda x: sum(v**x for v in inv) - 1.0, 1.0, 50.0)
    except ValueError:  # absurd quote (huge margin): fall back to proportional rather than crash
        return [v / total for v in inv]
    return [v**k for v in inv]


def implied_probabilities(odds: Odds3) -> tuple[float, float, float]:
    p = demargin((odds.home, odds.draw, odds.away))
    return p[0], p[1], p[2]


def implied_pair(first: float, second: float) -> tuple[float, float]:
    p = demargin((first, second))
    return p[0], p[1]


def margin(odds: Odds3) -> float:
    return 1 / odds.home + 1 / odds.draw + 1 / odds.away - 1


def blend(model: float, market: float | None, weight_model: float) -> float:
    """Linear pool of model and market probabilities (market missing -> model only)."""
    if market is None:
        return model
    return weight_model * model + (1 - weight_model) * market


def fair_odds(probability: float) -> float:
    return 1 / probability if probability > 0 else float("inf")


def expected_value(probability: float, odds: float) -> float:
    """EV per unit staked: p * odds - 1."""
    return probability * odds - 1


def kelly_fraction(probability: float, odds: float, fraction: float = 0.25, cap: float = 0.02) -> float:
    """Fractional Kelly stake as a share of bankroll, capped. 0 when there is no edge."""
    b = odds - 1
    if b <= 0:
        return 0.0
    full = (probability * odds - 1) / b
    return max(0.0, min(cap, full * fraction))
