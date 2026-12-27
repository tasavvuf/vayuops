#!/usr/bin/env python3
"""Trigger seed-site upserts on a running VayuOps AI service.

The service already auto-seeds on startup when its sites table is empty. Use this
script to re-seed or to seed a remote instance manually:

    python sample_data/seed_sites.py --api-url http://localhost:8000

Uses only the standard library so it runs outside the service virtualenv.
"""

from __future__ import annotations

import argparse
import json
import sys
import urllib.error
import urllib.request
from pathlib import Path

DEFAULT_API_URL = "http://localhost:8000"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--api-url",
        default=DEFAULT_API_URL,
        help="Base URL of the ai-service (default: %(default)s)",
    )
    args = parser.parse_args()

    seed_file = Path(__file__).with_name("seed_sites.json")
    local_sites = json.loads(seed_file.read_text(encoding="utf-8"))["sites"]

    request = urllib.request.Request(
        url=f"{args.api_url.rstrip('/')}/sites/seed",
        data=b"{}",
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            body = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")
        print(f"seed request failed with HTTP {exc.code}: {detail}", file=sys.stderr)
        return 1
    except urllib.error.URLError as exc:
        print(f"could not reach {args.api_url}: {exc.reason}", file=sys.stderr)
        return 1

    print(
        f"seed file has {len(local_sites)} sites; service upserted "
        f"{body.get('upserted', '?')} (total sites now {body.get('total_sites', '?')})"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
