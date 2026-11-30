"""Static configuration: leagues, seasons, model hyper-parameters, paths."""

from __future__ import annotations

import math
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CACHE_DIR = ROOT / "data" / "cache"
SITE_DIR = ROOT / "site"
SITE_DATA_DIR = SITE_DIR / "data"

FOOTBALL_DATA_BASE = "https://www.football-data.co.uk"
USER_AGENT = "Mozilla/5.0 (compatible; personal-football-stats/1.0)"

# football-data.co.uk division code -> (French label, country flag emoji)
LEAGUES: dict[str, tuple[str, str]] = {
    "F1": ("Ligue 1", "🇫🇷"),
    "F2": ("Ligue 2", "🇫🇷"),
    "E0": ("Premier League", "🏴"),
    "E1": ("Championship", "🏴"),
    "SP1": ("Liga", "🇪🇸"),
    "SP2": ("Liga 2", "🇪🇸"),
    "I1": ("Serie A", "🇮🇹"),
    "I2": ("Serie B", "🇮🇹"),
    "D1": ("Bundesliga", "🇩🇪"),
    "D2": ("2. Bundesliga", "🇩🇪"),
    "N1": ("Eredivisie", "🇳🇱"),
    "B1": ("Pro League", "🇧🇪"),
    "P1": ("Liga Portugal", "🇵🇹"),
    "T1": ("Süper Lig", "🇹🇷"),
    "G1": ("Super League", "🇬🇷"),
    "SC0": ("Premiership", "🏴"),
}

# Number of seasons (current included) used to fit ratings and run the backtest.
SEASONS_HISTORY = 4

# Dixon-Coles fit
HALF_LIFE_DAYS = 400.0     # tuned by predictor.tune (2026-11-30): 60..400 tested
DECAY_XI = math.log(2) / HALF_LIFE_DAYS
XG_WEIGHT = 0.5          # target = (1 - w) * goals + w * xG when xG is available
RIDGE = 0.2              # tuned: L2 shrinkage of attack/defence towards league average
MAX_GOALS = 10

# Backtest
BACKTEST_REFIT_DAYS = 7
BACKTEST_MIN_TRAIN_MATCHES = 150

# Fixtures considered "upcoming"
UPCOMING_DAYS = 8
NEWS_DAYS = 3            # only fetch news for matches in the next N days


def season_code(start_year: int) -> str:
    """2026 -> '2627' (football-data.co.uk folder naming)."""
    return f"{start_year % 100:02d}{(start_year + 1) % 100:02d}"


def current_season_start(today: date | None = None) -> int:
    today = today or date.today()
    return today.year if today.month >= 7 else today.year - 1


def history_seasons(today: date | None = None) -> list[str]:
    start = current_season_start(today)
    return [season_code(y) for y in range(start - SEASONS_HISTORY + 1, start + 1)]
