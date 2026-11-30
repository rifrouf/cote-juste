"""Upcoming fixtures from ESPN's public scoreboard (free, no key, unofficial).

football-data.co.uk only publishes the next round (with odds) around Tuesday/Friday.
ESPN lists fixtures days ahead, so matches show up early with model-only
probabilities; once football-data publishes odds the market-based version replaces them.
"""

from __future__ import annotations

import difflib
import logging
import re
import time
import unicodedata
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import httpx

from predictor.config import USER_AGENT
from predictor.data import Match

logger = logging.getLogger(__name__)
UK = ZoneInfo("Europe/London")
SCOREBOARD = "https://site.api.espn.com/apis/site/v2/sports/soccer/{slug}/scoreboard"

ESPN_SLUGS = {
    "F1": "fra.1", "F2": "fra.2", "E0": "eng.1", "E1": "eng.2", "SP1": "esp.1", "SP2": "esp.2",
    "I1": "ita.1", "I2": "ita.2", "D1": "ger.1", "D2": "ger.2", "N1": "ned.1", "B1": "bel.1",
    "P1": "por.1", "T1": "tur.1", "G1": "gre.1", "SC0": "sco.1",
}

# ESPN display name -> football-data.co.uk name, for names fuzzy matching gets wrong.
ALIASES = {
    "paris saint-germain": "Paris SG",
    "manchester united": "Man United",
    "manchester city": "Man City",
    "nottingham forest": "Nott'm Forest",
    "wolverhampton wanderers": "Wolves",
    "queens park rangers": "QPR",
    "sheffield wednesday": "Sheffield Weds",
    "west bromwich albion": "West Brom",
    "atletico madrid": "Ath Madrid",
    "atlético madrid": "Ath Madrid",
    "athletic club": "Ath Bilbao",
    "rayo vallecano": "Vallecano",
    "espanyol": "Espanol",
    "internazionale": "Inter",
    "ac milan": "Milan",
    "eintracht frankfurt": "Ein Frankfurt",
    "borussia monchengladbach": "M'gladbach",
    "borussia mönchengladbach": "M'gladbach",
    "fc cologne": "FC Koln",
    "1. fc köln": "FC Koln",
    "sporting cp": "Sp Lisbon",
    "sc braga": "Sp Braga",
    "fortuna sittard": "For Sittard",
    "nec nijmegen": "Nijmegen",
    "saint-etienne": "St Etienne",
    "st etienne": "St Etienne",
    "aek athens": "AEK",
    "deportivo": "La Coruna",
    "deportivo la coruña": "La Coruna",
    "rc celta fortuna": "Celta B",
    "amed sfk": "Amedspor",
    "istanbul basaksehir": "Buyuksehyr",
    "i̇stanbul başakşehir": "Buyuksehyr",
}

STOPWORDS = {
    "fc", "ac", "as", "aj", "sc", "cf", "rc", "ogc", "sco", "cd", "ud", "sd", "us", "ss", "afc", "rcd",
    "vfb", "vfl", "tsg", "sv", "fsv", "bsc", "club", "de", "da", "do", "calcio", "sk", "fk", "kv", "krc",
    "kaa", "rsc", "cs", "sporting", "real", "1", "hsc", "stade", "olympique", "racing", "town", "city",
    "united", "albion", "hotspur", "wanderers", "rovers", "athletic", "county", "deportivo",
}


def _normalize(name: str) -> str:
    ascii_name = unicodedata.normalize("NFKD", name).encode("ascii", "ignore").decode().lower()
    return re.sub(r"[^a-z0-9 ]+", " ", ascii_name).strip()


def _core(name: str) -> str:
    tokens = [t for t in _normalize(name).split() if t not in STOPWORDS]
    return " ".join(tokens) or _normalize(name)


class TeamMatcher:
    """Maps external team names onto the names used in a league's history."""

    def __init__(self, known: set[str]) -> None:
        self.known = sorted(known)
        self._by_norm = {_normalize(k): k for k in self.known}
        self._by_core = {}
        for k in self.known:
            self._by_core.setdefault(_core(k), []).append(k)

    def match(self, *names: str) -> str | None:
        for raw in names:
            if not raw:
                continue
            alias = ALIASES.get(raw.strip().lower())
            if alias in self.known:
                return alias
            norm = _normalize(raw)
            if norm in self._by_norm:
                return self._by_norm[norm]
            core = _core(raw)
            if len(self._by_core.get(core, [])) == 1:
                return self._by_core[core][0]
        # fuzzy fallback on the core names: accept only a clear, unique winner
        for raw in names:
            if not raw:
                continue
            core = _core(raw)
            scored = sorted(
                ((difflib.SequenceMatcher(None, core, _core(k)).ratio(), k) for k in self.known),
                reverse=True,
            )
            if scored and scored[0][0] >= 0.8 and (len(scored) == 1 or scored[0][0] - scored[1][0] >= 0.1):
                return scored[0][1]
            # containment ("lens" in "rc lens")
            hits = [k for k in self.known if core and (core in _core(k) or _core(k) in core) and len(_core(k)) >= 4]
            if len(hits) == 1:
                return hits[0]
        return None


def _events(slug: str, day: date, timeout: float) -> list[dict]:
    response = httpx.get(
        SCOREBOARD.format(slug=slug),
        params={"dates": day.strftime("%Y%m%d")},
        headers={"User-Agent": USER_AGENT},
        timeout=timeout,
    )
    response.raise_for_status()
    return response.json().get("events") or []


def parse_events(events: list[dict], league: str, matcher: TeamMatcher, include_played: bool = False
                 ) -> tuple[list[Match], list[str]]:
    matches: list[Match] = []
    unmatched: list[str] = []
    for event in events:
        try:
            comp = event["competitions"][0]
            sides = {c["homeAway"]: c for c in comp["competitors"]}
            kickoff_utc = datetime.fromisoformat(event["date"].replace("Z", "+00:00"))
            completed = bool(event.get("status", {}).get("type", {}).get("completed"))
        except (KeyError, IndexError, ValueError):
            continue
        if completed and not include_played:
            continue
        names = []
        for side in ("home", "away"):
            team = sides.get(side, {}).get("team", {})
            names.append(matcher.match(team.get("displayName", ""), team.get("shortDisplayName", ""),
                                       team.get("name", "")))
            if names[-1] is None:
                unmatched.append(f"{league}:{team.get('displayName')}")
        if None in names:
            continue
        kickoff_uk = kickoff_utc.astimezone(UK).replace(tzinfo=None)
        match = Match(league=league, kickoff=kickoff_uk, home=names[0], away=names[1])
        if include_played and completed:
            try:
                match.home_goals = int(sides["home"]["score"])
                match.away_goals = int(sides["away"]["score"])
            except (KeyError, TypeError, ValueError):
                pass
        matches.append(match)
    return matches, unmatched


def upcoming(known_teams: dict[str, set[str]], start: date, days: int, timeout: float = 15.0,
             pause: float = 0.15) -> tuple[list[Match], list[str]]:
    """Fixtures for the next `days` days for every league we have ratings for."""
    found: list[Match] = []
    unmatched: list[str] = []
    for league, teams in known_teams.items():
        slug = ESPN_SLUGS.get(league)
        if not slug or not teams:
            continue
        matcher = TeamMatcher(teams)
        for offset in range(days + 1):
            day = start + timedelta(days=offset)
            try:
                events = _events(slug, day, timeout)
            except (httpx.HTTPError, ValueError) as exc:
                logger.warning("ESPN %s %s failed: %s", slug, day, exc)
                continue
            matches, missing = parse_events(events, league, matcher)
            found.extend(matches)
            unmatched.extend(missing)
            time.sleep(pause)
    return found, sorted(set(unmatched))


def recent_results(known_teams: dict[str, set[str]], end: date, days: int = 4, timeout: float = 15.0,
                   pause: float = 0.15) -> list[Match]:
    """Finished matches of the last `days` days (ESPN publishes scores right after the game,
    football-data only about twice a week): used to settle logged bets quickly."""
    played: list[Match] = []
    for league, teams in known_teams.items():
        slug = ESPN_SLUGS.get(league)
        if not slug or not teams:
            continue
        matcher = TeamMatcher(teams)
        for offset in range(days + 1):
            day = end - timedelta(days=offset)
            try:
                events = _events(slug, day, timeout)
            except (httpx.HTTPError, ValueError) as exc:
                logger.warning("ESPN results %s %s failed: %s", slug, day, exc)
                continue
            matches, _ = parse_events(events, league, matcher, include_played=True)
            played.extend(m for m in matches if m.played)
            time.sleep(pause)
    return played


def utc_today() -> date:
    return datetime.now(timezone.utc).date()
