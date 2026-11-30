"""Generate the PWA PNG icons without any imaging dependency: python -m predictor.icons."""

from __future__ import annotations

import struct
import zlib

from predictor.config import SITE_DIR

TEAL = (15, 118, 110)
WHITE = (255, 255, 255)


def _coverage(x: float, y: float, size: int) -> tuple[int, int, int]:
    c = size / 2
    r = ((x - c) ** 2 + (y - c) ** 2) ** 0.5 / size
    # white ring + white centre dot on teal background (safe zone for maskable icons)
    if 0.25 <= r <= 0.31 or r <= 0.09:
        return WHITE
    # three "probability bars" inside the ring
    for i, h in enumerate((0.10, 0.16, 0.07)):
        bx = c + (i - 1) * size * 0.09
        if abs(x - bx) <= size * 0.03 and c - h * size <= y <= c + 0.12 * size and r > 0.11:
            return WHITE
    return TEAL


def render(size: int) -> bytes:
    rows = []
    for py in range(size):
        row = bytearray([0])
        for px in range(size):
            acc = [0, 0, 0]
            for sx, sy in ((0.25, 0.25), (0.75, 0.25), (0.25, 0.75), (0.75, 0.75)):
                col = _coverage(px + sx, py + sy, size)
                for k in range(3):
                    acc[k] += col[k]
            row.extend(v // 4 for v in acc)
        rows.append(bytes(row))
    raw = b"".join(rows)

    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b"")


def main() -> None:
    out = SITE_DIR / "icons"
    out.mkdir(parents=True, exist_ok=True)
    for size in (192, 512):
        (out / f"icon-{size}.png").write_bytes(render(size))
        print(f"icons/icon-{size}.png")


if __name__ == "__main__":
    main()
