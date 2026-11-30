"""Download and parse football-data.co.uk CSV files (free, no API key)."""

from __future__ import annotations

import csv
import io
import logging
import time
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path

import httpx

from predictor.config import CACHE_DIR, FOOTBALL_DATA_BASE, USER_AGENT

logger = logging.getLogger(__name__)

# Market reference, best first: Pinnacle (sharpest bookmaker), Betfair Exchange, market average.
REFERENCE_PREFIXES = ("PS", "BFE", "Avg")


@dataclass(frozen=True)
class Odds3:
    home: float
    draw: float
    away: float


@dataclass
class Match:
    league: str
    kickoff: datetime
    home: str
    away: str
    home_goals: int | None = None
    away_goals: int | None = None
    home_xg: float | None = None
    away_xg: float | None = None
    odds_ref: Odds3 | None = None          # sharp/reference 1X2 odds before kickoff
    odds_ref_source: str | None = None
    odds_avg: Odds3 | None = None          # market average 1X2
    odds_max: Odds3 | None = None          # best available 1X2
    odds_avg_close: Odds3 | None = None    # market average closing 1X2
    ou25_avg: tuple[float, float] | None = None   # (over, under) average odds
    extra: dict[str, str] = field(default_factory=dict)

    @property
    def played(self) -> bool:
        return self.home_goals is not None and self.away_goals is not None

    @property
    def key(self) -> str:
        return f"{self.league}:{self.kickoff:%Y-%m-%d}:{self.home}:{self.away}"


def _float(row: dict[str, str], col: str) -> float | None:
    raw = (row.get(col) or "").strip()
    if not raw:
        return None
    try:
        value = float(raw)
    except ValueError:
        return None
    return value


def _int(row: dict[str, str], col: str) -> int | None:
    value = _float(row, col)
    return int(value) if value is not None else None


def _odds3(row: dict[str, str], prefix: str, closing: bool = False) -> Odds3 | None:
    tag = "C" if closing else ""
    values = [_float(row, f"{prefix}{tag}{side}") for side in ("H", "D", "A")]
    if any(v is None or v <= 1.0 for v in values):
        return None
    return Odds3(*values)  # type: ignore[arg-type]


def _plausible(odds: Odds3) -> bool:
    """Reject illiquid/garbage quotes: implied overround must look like a real 1X2 book."""
    booksum = 1 / odds.home + 1 / odds.draw + 1 / odds.away
    return 0.97 <= booksum <= 1.15


def _parse_kickoff(row: dict[str, str]) -> datetime | None:
    raw_date = (row.get("Date") or "").strip()
    raw_time = (row.get("Time") or "").strip() or "15:00"
    for fmt in ("%d/%m/%Y %H:%M", "%d/%m/%y %H:%M"):
        try:
            return datetime.strptime(f"{raw_date} {raw_time}", fmt)
        except ValueError:
            continue
    return None


def parse_csv(text: str, league: str | None = None) -> list[Match]:
    """Parse a football-data.co.uk CSV (results or fixtures). Times are UK local time."""
    reader = csv.DictReader(io.StringIO(text.lstrip("﻿")))
    matches: list[Match] = []
    for row in reader:
        div = (row.get("Div") or league or "").strip()
        home = (row.get("HomeTeam") or "").strip()
        away = (row.get("AwayTeam") or "").strip()
        kickoff = _parse_kickoff(row)
        if not div or not home or not away or kickoff is None:
            continue
        odds_ref, ref_source = None, None
        for prefix in REFERENCE_PREFIXES:
            candidate = _odds3(row, prefix)
            if candidate is not None and _plausible(candidate):
                odds_ref, ref_source = candidate, prefix
                break
        over, under = _float(row, "Avg>2.5"), _float(row, "Avg<2.5")
        matches.append(
            Match(
                league=div,
                kickoff=kickoff,
                home=home,
                away=away,
                home_goals=_int(row, "FTHG"),
                away_goals=_int(row, "FTAG"),
                home_xg=_float(row, "HxG"),
                away_xg=_float(row, "AxG"),
                odds_ref=odds_ref,
                odds_ref_source=ref_source,
                odds_avg=_odds3(row, "Avg"),
                odds_max=_odds3(row, "Max"),
                odds_avg_close=_odds3(row, "Avg", closing=True),
                ou25_avg=(over, under) if over and under and over > 1 and under > 1 else None,
            )
        )
    return matches


class FootballDataClient:
    """Downloads CSVs with an on-disk cache. Past seasons never change and are cached forever."""

    def __init__(self, cache_dir: Path = CACHE_DIR, timeout: float = 30.0) -> None:
        self.cache_dir = cache_dir
        self.timeout = timeout

    def _get(self, url: str, cache_file: Path, max_age: timedelta | None) -> str:
        if cache_file.exists():
            age = datetime.now() - datetime.fromtimestamp(cache_file.stat().st_mtime)
            if max_age is None or age < max_age:
                return cache_file.read_text(encoding="utf-8")
        last_error: Exception | None = None
        for attempt in range(3):
            try:
                response = httpx.get(url, headers={"User-Agent": USER_AGENT}, timeout=self.timeout,
                                     follow_redirects=True)
                response.raise_for_status()
                text = response.content.decode("utf-8-sig", errors="replace")
                cache_file.parent.mkdir(parents=True, exist_ok=True)
                cache_file.write_text(text, encoding="utf-8")
                modified = response.headers.get("last-modified")
                if modified:  # when the provider published this file (odds snapshot time)
                    cache_file.with_suffix(".modified").write_text(modified, encoding="utf-8")
                return text
            except httpx.HTTPError as exc:
                last_error = exc
                time.sleep(1.5 * (attempt + 1))
        if cache_file.exists():
            logger.warning("Download failed (%s), using stale cache %s", last_error, cache_file)
            return cache_file.read_text(encoding="utf-8")
        raise RuntimeError(f"Cannot download {url}: {last_error}")

    def season(self, season: str, league: str, is_current: bool) -> list[Match]:
        url = f"{FOOTBALL_DATA_BASE}/mmz4281/{season}/{league}.csv"
        cache = self.cache_dir / season / f"{league}.csv"
        try:
            text = self._get(url, cache, max_age=timedelta(hours=6) if is_current else None)
        except RuntimeError as exc:
            logger.warning("%s", exc)
            return []
        return [m for m in parse_csv(text, league) if m.played]

    def fixtures(self) -> list[Match]:
        has_date = (self.cache_dir / "fixtures.modified").exists()  # re-download once to learn it
        text = self._get(f"{FOOTBALL_DATA_BASE}/fixtures.csv", self.cache_dir / "fixtures.csv",
                         max_age=timedelta(hours=3) if has_date else timedelta(0))
        return [m for m in parse_csv(text) if not m.played]

    def fixtures_published_at(self) -> str | None:
        """ISO UTC time football-data published the current fixtures (and their odds), if known."""
        meta = self.cache_dir / "fixtures.modified"
        try:
            return parsedate_to_datetime(meta.read_text(encoding="utf-8").strip()).astimezone(timezone.utc).isoformat()
        except (OSError, TypeError, ValueError):
            return None

    def history(self, leagues: list[str], seasons: list[str]) -> dict[str, list[Match]]:
        current = seasons[-1]
        result: dict[str, list[Match]] = {}
        for league in leagues:
            matches: list[Match] = []
            for season in seasons:
                matches.extend(self.season(season, league, is_current=(season == current)))
            matches.sort(key=lambda m: m.kickoff)
            result[league] = matches
        return result
