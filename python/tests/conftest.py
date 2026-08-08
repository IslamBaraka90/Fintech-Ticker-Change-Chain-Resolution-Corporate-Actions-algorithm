"""Shared fixture access. The same JSON backs the TypeScript suite."""

from __future__ import annotations

import copy
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

FIXTURE = json.loads(
    (Path(__file__).parent / "fixtures" / "fixtures.json").read_text(encoding="utf-8")
)
TOPIC_ID = FIXTURE["topicId"]
BASE = FIXTURE["base"]
CANONICAL_QUERY = FIXTURE["canonicalQuery"]
REVERSE_QUERY = FIXTURE["reverseQuery"]
EXPECTED = FIXTURE["expectedCanonical"]

#: The six fixture assignments, by index.
#: 0 = ASG-100 ALP        1 = ASG-200 r1 NXT      2 = ASG-200 r2 NXT (the correction)
#: 3 = ASG-300 NVA        4 = ASG-400 ALP.L       5 = ASG-900 ALP on another issuer's listing
G100, G200R1, G200R2, G300, G400, G900 = (
    copy.deepcopy(row) for row in BASE["assignments"]
)

#: Knowledge instants worth naming.
AUG = "2024-08-01T12:00:00Z"          # the fixture's own asOf; only revision 1 is visible
AFTER_FIX = "2024-12-20T16:11:00Z"    # revision 2 published, the successor not yet
AFTER_ALL = "2024-12-20T16:12:00Z"    # the successor is published too
LATE = "2026-03-03T00:00:00Z"         # the symbol has been reissued to another company


def payload(**overrides) -> dict:
    """The fixture master plus the canonical query, with top-level fields patched."""

    return {**copy.deepcopy(BASE), "query": copy.deepcopy(CANONICAL_QUERY), **overrides}


def query(**overrides) -> dict:
    return payload(query={**copy.deepcopy(CANONICAL_QUERY), **overrides})


def reverse(**overrides) -> dict:
    return payload(query={**copy.deepcopy(REVERSE_QUERY), **overrides})


def assignment(base: dict, **overrides) -> dict:
    return {**copy.deepcopy(base), **overrides}


def with_assignments(*rows: dict) -> dict:
    return payload(assignments=[copy.deepcopy(row) for row in rows])


def run(data: dict | None = None) -> dict:
    from fintech_ticker_chain import calculate

    return calculate(payload() if data is None else data)
