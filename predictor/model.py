"""Dixon-Coles team-strength model with time decay and optional xG blending.

log(lambda_home) = c + home_adv + attack[home] + defence[away]
log(lambda_away) = c + attack[away] + defence[home]

Low-score dependence is corrected with the Dixon & Coles (1997) tau factor (rho).
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime

import numpy as np
from scipy.optimize import minimize, minimize_scalar
from scipy.stats import poisson

from predictor.config import DECAY_XI, MAX_GOALS, RIDGE, XG_WEIGHT
from predictor.data import Match


@dataclass
class Ratings:
    league: str
    teams: list[str]
    attack: np.ndarray
    defence: np.ndarray
    intercept: float
    home_adv: float
    rho: float
    fitted_at: datetime
    n_matches: int

    def __post_init__(self) -> None:
        self._index = {team: i for i, team in enumerate(self.teams)}

    def _team(self, team: str) -> tuple[float, float]:
        i = self._index.get(team)
        if i is not None:
            return float(self.attack[i]), float(self.defence[i])
        # Unknown team (usually promoted): assume a below-average side.
        return float(np.quantile(self.attack, 0.2)), float(np.quantile(self.defence, 0.8))

    def knows(self, team: str) -> bool:
        return team in self._index

    def expected_goals(self, home: str, away: str) -> tuple[float, float]:
        att_h, def_h = self._team(home)
        att_a, def_a = self._team(away)
        lam = np.exp(self.intercept + self.home_adv + att_h + def_a)
        mu = np.exp(self.intercept + att_a + def_h)
        return float(lam), float(mu)

    def score_matrix(self, home: str, away: str) -> np.ndarray:
        lam, mu = self.expected_goals(home, away)
        return score_matrix(lam, mu, self.rho)

    def table(self) -> list[dict]:
        rows = [
            {
                "team": t,
                "attack": round(float(np.exp(self.attack[i])), 3),
                "defence": round(float(np.exp(self.defence[i])), 3),
                "strength": round(float(self.attack[i] - self.defence[i]), 3),
            }
            for i, t in enumerate(self.teams)
        ]
        return sorted(rows, key=lambda r: r["strength"], reverse=True)


def score_matrix(lam: float, mu: float, rho: float, max_goals: int = MAX_GOALS) -> np.ndarray:
    goals = np.arange(max_goals + 1)
    matrix = np.outer(poisson.pmf(goals, lam), poisson.pmf(goals, mu))
    matrix[0, 0] *= max(1e-6, 1 - lam * mu * rho)
    matrix[0, 1] *= max(1e-6, 1 + lam * rho)
    matrix[1, 0] *= max(1e-6, 1 + mu * rho)
    matrix[1, 1] *= max(1e-6, 1 - rho)
    return matrix / matrix.sum()


def markets(matrix: np.ndarray) -> dict[str, float]:
    """Derive betting-market probabilities from a score matrix (rows = home goals)."""
    n = matrix.shape[0]
    i, j = np.indices((n, n))
    home = float(matrix[i > j].sum())
    draw = float(np.trace(matrix))
    away = float(matrix[i < j].sum())
    over25 = float(matrix[(i + j) >= 3].sum())
    btts = float(matrix[(i >= 1) & (j >= 1)].sum())
    return {
        "home": home,
        "draw": draw,
        "away": away,
        "over25": over25,
        "under25": 1.0 - over25,
        "btts_yes": btts,
        "btts_no": 1.0 - btts,
        "home_or_draw": home + draw,
        "away_or_draw": away + draw,
        "home_or_away": home + away,
    }


def top_scores(matrix: np.ndarray, k: int = 3) -> list[tuple[str, float]]:
    flat = np.argsort(matrix, axis=None)[::-1][:k]
    n = matrix.shape[1]
    return [(f"{idx // n}-{idx % n}", round(float(matrix.flat[idx]), 4)) for idx in flat]


def _targets(m: Match, xg_weight: float) -> tuple[float, float]:
    hg, ag = float(m.home_goals or 0), float(m.away_goals or 0)
    if xg_weight > 0 and m.home_xg is not None and m.away_xg is not None:
        return (1 - xg_weight) * hg + xg_weight * m.home_xg, (1 - xg_weight) * ag + xg_weight * m.away_xg
    return hg, ag


def fit(
    matches: list[Match],
    as_of: datetime,
    league: str = "",
    xi: float = DECAY_XI,
    xg_weight: float = XG_WEIGHT,
    ridge: float = RIDGE,
) -> Ratings:
    """Fit ratings on played matches strictly before `as_of` (no look-ahead)."""
    train = [m for m in matches if m.played and m.kickoff < as_of]
    if len(train) < 30:
        raise ValueError(f"not enough matches to fit {league or 'league'} ({len(train)})")

    teams = sorted({m.home for m in train} | {m.away for m in train})
    index = {t: i for i, t in enumerate(teams)}
    n = len(teams)
    hi = np.array([index[m.home] for m in train])
    ai = np.array([index[m.away] for m in train])
    targets = np.array([_targets(m, xg_weight) for m in train])
    kh, ka = targets[:, 0], targets[:, 1]
    days = np.array([(as_of - m.kickoff).total_seconds() / 86400.0 for m in train])
    w = np.exp(-xi * days)
    ridge_scale = ridge * w.sum() * 2.0 / n

    def objective(theta: np.ndarray) -> tuple[float, np.ndarray]:
        att, de, c, h = theta[:n], theta[n:2 * n], theta[2 * n], theta[2 * n + 1]
        lh = c + h + att[hi] + de[ai]
        la = c + att[ai] + de[hi]
        eh, ea = np.exp(lh), np.exp(la)
        nll = np.sum(w * (eh - kh * lh)) + np.sum(w * (ea - ka * la))
        nll += ridge_scale * (np.sum(att**2) + np.sum(de**2)) + 100.0 * att.sum() ** 2
        gh, ga = w * (eh - kh), w * (ea - ka)
        g_att = np.bincount(hi, gh, n) + np.bincount(ai, ga, n) + 2 * ridge_scale * att + 200.0 * att.sum()
        g_def = np.bincount(ai, gh, n) + np.bincount(hi, ga, n) + 2 * ridge_scale * de
        grad = np.concatenate([g_att, g_def, [gh.sum() + ga.sum(), gh.sum()]])
        return float(nll), grad

    mean_goals = max(0.2, float(np.average((kh + ka) / 2, weights=w)))
    theta0 = np.concatenate([np.zeros(2 * n), [np.log(mean_goals), 0.25]])
    result = minimize(objective, theta0, jac=True, method="L-BFGS-B")
    theta = result.x
    att, de, c, h = theta[:n], theta[n:2 * n], float(theta[2 * n]), float(theta[2 * n + 1])

    # rho on actual (integer) scores, with expected goals fixed.
    lam = np.exp(c + h + att[hi] + de[ai])
    mu = np.exp(c + att[ai] + de[hi])
    hg = np.array([m.home_goals for m in train])
    ag = np.array([m.away_goals for m in train])

    def rho_nll(rho: float) -> float:
        tau = np.ones_like(lam)
        tau = np.where((hg == 0) & (ag == 0), 1 - lam * mu * rho, tau)
        tau = np.where((hg == 0) & (ag == 1), 1 + lam * rho, tau)
        tau = np.where((hg == 1) & (ag == 0), 1 + mu * rho, tau)
        tau = np.where((hg == 1) & (ag == 1), 1 - rho, tau)
        return float(-np.sum(w * np.log(np.clip(tau, 1e-6, None))))

    rho = float(minimize_scalar(rho_nll, bounds=(-0.25, 0.25), method="bounded").x)
    return Ratings(league, teams, att, de, c, h, rho, as_of, len(train))
