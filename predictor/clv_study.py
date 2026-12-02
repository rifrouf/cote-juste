"""Does "bookmaker price above the sharp fair price" really beat the market?

Judged by the closing line (CLV), the robust test used by professional bettors: for each bet,
CLV = price x closing fair probability - 1. It needs ~10x fewer bets than profit to be conclusive.

Soft books: Bet365 and Bwin from football-data.co.uk (stand-ins for the French bookmakers, whose
history is not public; French margins are about twice as high, so this is a best case).
References: Pinnacle (published until 2025-26) and the Betfair exchange pre-match quote.
"""

from __future__ import annotations

import csv
import io
import math
from pathlib import Path

from predictor.config import CACHE_DIR
from predictor.market import demargin

SOFT_BOOKS = ("B365", "BW")
REFERENCES = {"Pinnacle": ("PS", "PSC"), "Betfair": ("BFE", "BFEC")}
BUCKETS = ((-0.02, 0.0), (0.0, 0.02), (0.02, 0.04), (0.04, 0.06), (0.06, 0.10), (0.10, 9.0))


def _price(row: dict, key: str) -> float | None:
    try:
        v = float(row.get(key) or "nan")
    except ValueError:
        return None
    return v if v > 1 else None


def _plausible(quotes: list[float]) -> bool:
    return -0.03 <= sum(1 / q for q in quotes) - 1 <= 0.15


def _rows(cache_dir: Path) -> list[dict]:
    rows = []
    for path in sorted(cache_dir.glob("[0-9][0-9][0-9][0-9]/*.csv")):
        text = path.read_text(encoding="latin-1").lstrip("﻿")
        rows.extend(r for r in csv.DictReader(io.StringIO(text)) if r.get("FTR") in ("H", "D", "A"))
    return rows


def _ci(values: list[float]) -> tuple[float, float]:
    n = len(values)
    mean = sum(values) / n
    sd = math.sqrt(sum((v - mean) ** 2 for v in values) / max(1, n - 1))
    return mean, 1.96 * sd / math.sqrt(n)


def study(cache_dir: Path = CACHE_DIR) -> dict:
    rows = _rows(cache_dir)
    out: dict = {"soft_books": "Bet365 + Bwin", "references": {}}
    for name, (pre, close) in REFERENCES.items():
        samples: list[tuple[float, float, float]] = []  # (shown edge, closing edge, profit)
        for r in rows:
            ref = [_price(r, pre + x) for x in "HDA"]
            cl = [_price(r, close + x) for x in "HDA"]
            if None in ref or None in cl or not (_plausible(ref) and _plausible(cl)):
                continue
            p, pc = demargin(ref), demargin(cl)
            for i, x in enumerate("HDA"):
                prices = [q for q in (_price(r, b + x) for b in SOFT_BOOKS) if q]
                if not prices:
                    continue
                o = max(prices)
                won = r["FTR"] == x
                samples.append((p[i] * o - 1, o * pc[i] - 1, o - 1 if won else -1.0))
        if not samples:
            continue
        buckets = []
        for lo, hi in BUCKETS:
            sel = [s for s in samples if lo <= s[0] < hi]
            if len(sel) < 10:
                continue
            closing, ci = _ci([s[1] for s in sel])
            buckets.append({"from": lo, "to": hi if hi < 1 else None, "bets": len(sel),
                            "shown": round(sum(s[0] for s in sel) / len(sel), 4),
                            "closing": round(closing, 4), "ci95": round(ci, 4)})
        value = [s for s in samples if s[0] >= 0.05]
        summary = None
        if len(value) >= 10:
            clv, clv_ci = _ci([s[1] for s in value])
            roi, roi_ci = _ci([s[2] for s in value])
            summary = {"bets": len(value), "clv": round(clv, 4), "clv_ci95": round(clv_ci, 4),
                       "roi": round(roi, 4), "roi_ci95": round(roi_ci, 4)}
        out["references"][name] = {"outcomes": len(samples), "buckets": buckets, "edge_5pct": summary}
    return out
