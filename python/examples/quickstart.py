"""A ticker is a label a venue rents out. It is never an identity.

Run:  python examples/quickstart.py
"""

from __future__ import annotations

import copy
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from fintech_ticker_chain import (  # noqa: E402
    ResolutionError,
    calculate,
    join_audit,
    symbol_reuse_scan,
    symbol_timeline,
    verify_master,
)

FIXTURE = json.loads(
    (Path(__file__).resolve().parents[1] / "tests" / "fixtures" / "fixtures.json")
    .read_text(encoding="utf-8")
)
BASE = FIXTURE["base"]
CANONICAL = FIXTURE["canonicalQuery"]
REVERSE = FIXTURE["reverseQuery"]

AUG = "2024-08-01T12:00:00Z"
AFTER_FIX = "2024-12-20T16:11:00Z"
LATE = "2026-03-03T00:00:00Z"


def rule(title: str) -> None:
    print(f"\n{title}\n{'-' * len(title)}")


def pad(value: object, width: int) -> str:
    return str(value).ljust(width)


def flag(value: bool) -> str:
    """Python prints True, TypeScript prints true. Neither spelling is the point."""

    return "yes" if value else "no"


def forward(**overrides) -> dict:
    return {**copy.deepcopy(BASE), "query": {**copy.deepcopy(CANONICAL), **overrides}}


def backward(**overrides) -> dict:
    return {**copy.deepcopy(BASE), "query": {**copy.deepcopy(REVERSE), **overrides}}


# --- 1. the same four letters, two different companies -------------------------------- #
rule("1. ALP on XNAS is two different companies")

for at in ("2021-06-01T14:30:00Z", "2025-06-01T00:00:00Z", "2026-06-01T14:30:00Z"):
    try:
        answer = calculate(backward(symbol="ALP", venueMic="XNAS", queryAt=at, asOf=LATE))
        print(f"  {pad(at, 22)}{pad(answer['issuerId'], 14)}{answer['listingId']}")
    except ResolutionError:
        print(f"  {pad(at, 22)}{pad('(nobody)', 14)}the symbol was dormant")
print("  Between the two owners the letters belong to nobody at all. A price history keyed")
print("  on 'ALP' spans two unrelated firms and a hole, and not one row in it looks wrong.")

# --- 2. the knowledge clock moves on its own -------------------------------------------- #
rule("2. A correction changes what a past instant means")

question = "2025-01-12T00:00:00Z"
for as_of in (AUG, AFTER_FIX):
    try:
        answer = calculate(forward(queryAt=question, asOf=as_of))
        print(f"  asked on {pad(as_of, 22)}-> {answer['symbol']}"
              f"   (assignment {answer['assignmentId']} r{answer['revision']})")
    except ResolutionError:
        print(f"  asked on {pad(as_of, 22)}-> nothing known covers that instant")
print("  Nothing happened in the market on 12 January. A revision published in December")
print("  extended a validity window, and an instant that had no symbol acquired one.")

# --- 3. the listing's symbols as join keys ---------------------------------------------- #
rule("3. The timeline you would actually join on")

timeline = symbol_timeline(forward(), "SYN-LST-001", "2024-12-20T16:12:00Z")
print(f"  {pad('symbol', 9)}{pad('from', 22)}{pad('to', 22)}why")
for row in timeline["segments"]:
    print(f"  {pad(row['symbol'], 9)}{pad(row['from'], 22)}"
          f"{pad(row['to'] or '(open)', 22)}{row['changeKind']}")
print(f"  issuer {timeline['issuerId']}   venue {timeline['venueMic']}"
      f"   gaps {timeline['gapCount']}   open-ended {flag(timeline['openEnded'])}")
print("  One listing, three symbols, one continuous identity. The join key changes twice")
print("  and the thing it identifies never does.")

# --- 4. what a present-day symbol table does to old rows --------------------------------- #
rule("4. Joining history on today's symbol table")

rows = [
    {"symbol": "ALP", "venueMic": "XNAS", "at": "2021-06-01T14:30:00Z"},
    {"symbol": "ALP", "venueMic": "XNAS", "at": "2026-06-01T14:30:00Z"},
    {"symbol": "NXT", "venueMic": "XNAS", "at": "2024-07-01T15:00:00Z"},
    {"symbol": "ALP", "venueMic": "XNAS", "at": "2025-06-01T14:30:00Z"},
]
audit = join_audit(forward(), rows, LATE)
print(f"  {pad('row', 34)}{pad('correct', 14)}{pad('naive join', 14)}verdict")
for row in audit["rows"]:
    label = f"{row['symbol']}@{row['venueMic']} {row['at'][:10]}"
    correct = row["issuerId"] or "(none)"
    naive = row["naiveIssuerId"] or "(none)"
    if row["agreesWithNaiveJoin"]:
        verdict = "ok"
    elif row["index"] in audit["misattributedRows"]:
        verdict = "WRONG ISSUER"
    elif row["index"] in audit["naiveDroppedRows"]:
        verdict = "silently dropped"
    else:
        verdict = "silently invented"
    print(f"  {pad(label, 34)}{pad(correct, 14)}{pad(naive, 14)}{verdict}")
print(f"  misattributed {audit['misattributedCount']}"
      f"   dropped {audit['naiveDroppedCount']}"
      f"   invented {audit['naiveInventedCount']}   safe: {flag(audit['ok'])}")
print("  Three different failures, three different repairs. The first is the dangerous one:")
print("  nothing errors, the row count is right, and the data belongs to another company.")

# --- 5. auditing the master itself --------------------------------------------------------- #
rule("5. Faults that no single query can show you")

report = verify_master(forward(), LATE)
print(f"  listings {report['listingsExamined']}"
      f"   assignments in force {report['assignmentsInForce']}"
      f"   structurally sound: {flag(report['ok'])}")
for row in report["latePublications"]:
    print(f"  late publication: {row['assignmentId']} r{row['revision']} took effect"
          f" {row['effectiveAt'][:10]}")
    print(f"                    and could not be read until {row['availableAt'][:10]}")
scan = symbol_reuse_scan(forward(), LATE)
entry = scan["reused"][0]
print(f"  reused symbol:    {entry['symbol']}@{entry['venueMic']} held by"
      f" {entry['listingCount']} listings")
print(f"                    across issuers {', '.join(entry['issuerIds'])}"
      f"   crosses issuers: {flag(entry['crossesIssuers'])}")
print("  The records are all perfectly well-formed. A change that took effect six months")
print("  before it could be read was still correct when published, and useless to anyone")
print("  who resolved that window at the time.")
