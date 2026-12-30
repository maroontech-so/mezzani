#!/usr/bin/env python3
"""Restore the readable Meza homepage from the canonical compressed source."""

from __future__ import annotations

import base64
import gzip
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOURCE_DIR = ROOT / ".source"
OUTPUT_FILE = ROOT / "index.html"


def main() -> None:
    parts = sorted(SOURCE_DIR.glob("homepage-*.gz.b64"))
    if not parts:
        raise SystemExit("No compressed homepage source parts were found.")

    encoded = "".join(
        part.read_text(encoding="ascii").strip()
        for part in parts
    )

    try:
        compressed = base64.b64decode(encoded, validate=True)
        html = gzip.decompress(compressed)
    except (ValueError, OSError) as exc:
        raise SystemExit(f"Homepage source could not be restored: {exc}") from exc

    if not html.lstrip().lower().startswith(b"<!doctype html"):
        raise SystemExit("Restored content is not a valid HTML document.")

    temporary_file = OUTPUT_FILE.with_suffix(".html.tmp")
    temporary_file.write_bytes(html)
    temporary_file.replace(OUTPUT_FILE)

    print(
        f"Restored {OUTPUT_FILE.relative_to(ROOT)} "
        f"({len(html):,} bytes) from {len(parts)} source parts."
    )


if __name__ == "__main__":
    main()
