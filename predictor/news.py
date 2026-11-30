"""Team news from Google News RSS (free, no key): recent headlines, absence keywords flagged."""

from __future__ import annotations

import logging
import re
import time
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime

import httpx

from predictor.config import USER_AGENT

logger = logging.getLogger(__name__)

RSS_URL = "https://news.google.com/rss/search"
FRENCH_LEAGUES = {"F1", "F2"}

# football-data.co.uk short names -> names used by the press
SEARCH_ALIASES = {
    "Paris SG": "PSG",
    "St Etienne": "Saint-Etienne",
    "Man United": "Manchester United",
    "Man City": "Manchester City",
    "Nott'm Forest": "Nottingham Forest",
    "Sheffield Weds": "Sheffield Wednesday",
    "Ath Madrid": "Atletico Madrid",
    "Ath Bilbao": "Athletic Bilbao",
    "Sociedad": "Real Sociedad",
    "Vallecano": "Rayo Vallecano",
    "Espanol": "Espanyol",
    "Betis": "Real Betis",
    "Celta": "Celta Vigo",
    "Inter": "Inter Milan",
    "Milan": "AC Milan",
    "Bayern Munich": "Bayern Munich",
    "Ein Frankfurt": "Eintracht Frankfurt",
    "M'gladbach": "Borussia Monchengladbach",
    "Dortmund": "Borussia Dortmund",
    "Leverkusen": "Bayer Leverkusen",
    "FC Koln": "FC Cologne",
    "Sp Lisbon": "Sporting CP",
    "Sp Braga": "Braga",
    "For Sittard": "Fortuna Sittard",
    "Nijmegen": "NEC Nijmegen",
}

ABSENCE_PATTERN = re.compile(
    r"bless|forfait|absent|absence|suspendu|suspension|incertain|indisponible|out pour|"
    r"injur|ruled out|doubt|suspended|sidelined|fitness|hamstring|ankle|knee",
    re.IGNORECASE,
)


NOISE_PATTERN = re.compile(
    r"prediction|predicted|tips|betting|bet builder|odds|live stream|how to watch|pronostic|cote|"
    r"paris sportif|pari |bookmaker|preview & ",
    re.IGNORECASE,
)


def search_name(team: str) -> str:
    return SEARCH_ALIASES.get(team, team)


def _query(team: str, league: str) -> tuple[str, dict[str, str]]:
    name = search_name(team)
    if league in FRENCH_LEAGUES:
        q = f'"{name}" (blessure OR blessé OR forfait OR absent OR suspendu OR incertain OR compo) when:4d'
        return q, {"hl": "fr", "gl": "FR", "ceid": "FR:fr"}
    q = f'"{name}" (injury OR injured OR "ruled out" OR doubt OR suspended OR "team news") when:4d'
    return q, {"hl": "en-GB", "gl": "GB", "ceid": "GB:en"}


def parse_rss(xml_text: str, limit: int = 5) -> list[dict]:
    root = ET.fromstring(xml_text)
    items = []
    for item in root.iter("item"):
        title = (item.findtext("title") or "").strip()
        link = (item.findtext("link") or "").strip()
        source = (item.findtext("source") or "").strip()
        published = None
        raw_date = item.findtext("pubDate")
        if raw_date:
            try:
                published = parsedate_to_datetime(raw_date).astimezone(timezone.utc).isoformat()
            except (TypeError, ValueError):
                published = None
        if source and title.endswith(f" - {source}"):
            title = title[: -len(source) - 3]
        if not title or NOISE_PATTERN.search(title):
            continue  # betting-tips spam carries no team information
        items.append(
            {
                "title": title,
                "url": link,
                "source": source,
                "published": published,
                "absence_flag": bool(ABSENCE_PATTERN.search(title)),
            }
        )
    items.sort(key=lambda x: x["published"] or "", reverse=True)
    return items[:limit]


class NewsClient:
    def __init__(self, pause_seconds: float = 1.5, timeout: float = 15.0) -> None:
        self.pause_seconds = pause_seconds
        self.timeout = timeout
        self._cache: dict[str, list[dict]] = {}
        self.failures = 0

    def team_news(self, team: str, league: str) -> list[dict]:
        key = f"{league}:{team}"
        if key in self._cache:
            return self._cache[key]
        if self.failures >= 5:  # Google throttling: stop hammering, keep the build going
            return []
        q, locale = _query(team, league)
        try:
            response = httpx.get(RSS_URL, params={"q": q, **locale}, timeout=self.timeout,
                                 headers={"User-Agent": USER_AGENT}, follow_redirects=True)
            response.raise_for_status()
            items = parse_rss(response.text)
        except (httpx.HTTPError, ET.ParseError) as exc:
            logger.warning("news failed for %s: %s", team, exc)
            self.failures += 1
            items = []
        self._cache[key] = items
        time.sleep(self.pause_seconds)
        return items


def fetched_at() -> str:
    return datetime.now(timezone.utc).isoformat()
