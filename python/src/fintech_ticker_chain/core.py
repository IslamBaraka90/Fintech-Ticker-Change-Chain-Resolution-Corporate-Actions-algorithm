"""A ticker is a label a venue rents out. It is never an identity.

The same four letters can name one company today, a different company in three years, and
nothing at all in between. So this module never treats symbol text as an entity key. It
resolves through a normalized master — issuer → instrument → listing → assignment — and the
symbol is only ever an *attribute of a listing over an interval*.

Two clocks, as everywhere in this family:

* ``queryAt`` — the effective instant. Which symbol the listing was actually trading under.
* ``asOf`` — the knowledge instant. Which revisions of the assignment records had been
  published by the time you asked.

They are independent, and the fixture proves it: revision 2 of ``SYN-ASG-200`` extends a
validity window, but it is not available until December. Ask in August and the chain has a
five-day hole in it; ask in January and the hole was never there.

One deliberate difference from :mod:`fintech_identifier_mapping`, its sibling in this family.
There, ambiguity is a returned *state*, because a crosswalk is expected to carry unresolved
overlap. Here it **raises** :class:`ResolutionError`. A venue does not knowingly run two live
symbol assignments on one listing; if the evidence says otherwise, the master is broken and
proceeding would fabricate an answer.

Article: https://thefintechbuilder.com/corporate-actions-and-security-master-data/identity-continuity/ticker-change-chain-resolution/
"""

from __future__ import annotations

import re
from typing import Any

#: What caused a symbol to change. An initial listing has nothing before it.
CHANGE_KINDS = frozenset({"initial_listing", "administrative", "corporate_action"})
STATUSES = frozenset({"active", "cancelled"})
DIRECTIONS = frozenset({"listing_to_symbol", "symbol_to_listing"})

_INSTANT = re.compile(r"^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$")
_MIC = re.compile(r"^[A-Z0-9]{4}$")
_CURRENCY = re.compile(r"^[A-Z]{3}$")
_MONTH_LENGTHS = (31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)


class ResolutionError(ValueError):
    """The supplied evidence cannot produce exactly one point-in-time answer.

    Distinct from a plain validation failure: the records are well-formed, they simply do not
    identify a single symbol assignment. Callers usually want to handle the two differently —
    one is a bad request, the other is a gap in the master.
    """


def _object(value: Any, name: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise TypeError(f"{name} must be an object")
    return value


def _objects(value: Any, name: str) -> list[dict[str, Any]]:
    if not isinstance(value, list):
        raise TypeError(f"{name} must be a list")
    return [_object(item, f"{name}[{index}]") for index, item in enumerate(value)]


def _text(value: Any, name: str) -> str:
    """A non-empty string with no surrounding whitespace.

    Not trimmed for you: a symbol that arrives as ``"ALP "`` is a data problem upstream, and
    silently repairing it here would hide a feed that is about to produce ``"ALP"`` and
    ``"ALP "`` as two different keys.
    """

    if not isinstance(value, str) or not value or value != value.strip():
        raise TypeError(f"{name} must be a non-empty, trimmed string")
    return value


def _is_leap(year: int) -> bool:
    return year % 4 == 0 and (year % 100 != 0 or year % 400 == 0)


def parse_instant(value: Any, name: str) -> int:
    """An RFC 3339 UTC instant ending in ``Z``, to the second, as epoch seconds.

    A malformed *spelling* is a ``TypeError`` — the field is the wrong shape. An impossible
    *date* is a ``ValueError`` — the shape is right and the content is not. Both clocks are
    ordering boundaries, so offsets and sub-second precision are refused rather than
    normalised.
    """

    text = _text(value, name)
    match = _INSTANT.match(text)
    if match is None:
        raise TypeError(f"{name} must be an ISO 8601 UTC instant ending in Z")
    year, month, day, hour, minute, second = (int(part) for part in match.groups())

    if not 1 <= month <= 12:
        raise ValueError(f"{name} is not a valid calendar instant")
    length = _MONTH_LENGTHS[month - 1] + (1 if month == 2 and _is_leap(year) else 0)
    if not 1 <= day <= length:
        raise ValueError(f"{name} is not a valid calendar instant")
    if hour > 23 or minute > 59 or second > 59:
        raise ValueError(f"{name} is not a valid calendar instant")

    # Floor division throughout. The published form of this algorithm branches on sign
    # because C truncates toward zero; here that branch would be the bug, not the fix.
    shifted = year - (month <= 2)
    era = shifted // 400
    year_of_era = shifted - era * 400
    day_of_year = (153 * (month + (-3 if month > 2 else 9)) + 2) // 5 + day - 1
    day_of_era = year_of_era * 365 + year_of_era // 4 - year_of_era // 100 + day_of_year
    days = era * 146097 + day_of_era - 719468
    return days * 86400 + hour * 3600 + minute * 60 + second


def format_instant(seconds: int) -> str:
    """Render epoch seconds back to the canonical ``...Z`` spelling."""

    days, rest = divmod(seconds, 86400)
    hour, rest = divmod(rest, 3600)
    minute, second = divmod(rest, 60)

    shifted = days + 719468
    era = shifted // 146097
    day_of_era = shifted - era * 146097
    year_of_era = (
        day_of_era - day_of_era // 1460 + day_of_era // 36524 - day_of_era // 146096
    ) // 365
    year = year_of_era + era * 400
    day_of_year = day_of_era - (365 * year_of_era + year_of_era // 4 - year_of_era // 100)
    shifted_month = (5 * day_of_year + 2) // 153
    day = day_of_year - (153 * shifted_month + 2) // 5 + 1
    month = shifted_month + (3 if shifted_month < 10 else -9)
    year += month <= 2
    return f"{year:04d}-{month:02d}-{day:02d}T{hour:02d}:{minute:02d}:{second:02d}Z"


def _unique(records: list[dict[str, Any]], key: str, name: str) -> dict[str, dict[str, Any]]:
    indexed: dict[str, dict[str, Any]] = {}
    for index, record in enumerate(records):
        identifier = _text(record.get(key), f"{name}[{index}].{key}")
        if identifier in indexed:
            raise ValueError(f"duplicate {key}: {identifier}")
        indexed[identifier] = record
    return indexed


def normalize_entities(
    data: dict[str, Any],
) -> tuple[dict[str, dict[str, Any]], dict[str, dict[str, Any]], dict[str, dict[str, Any]]]:
    """Issuer → instrument → listing, with every reference checked to exist.

    The hierarchy is the point. A symbol belongs to a *listing*, a listing belongs to an
    instrument, and only at the top is there an issuer — so "which company is this?" is three
    hops from the ticker, and every hop is somewhere the naive answer can go wrong.
    """

    issuers = _unique(_objects(data.get("issuers"), "issuers"), "issuerId", "issuers")
    instruments = _unique(
        _objects(data.get("instruments"), "instruments"), "instrumentId", "instruments"
    )
    listings = _unique(_objects(data.get("listings"), "listings"), "listingId", "listings")

    for instrument_id, instrument in instruments.items():
        issuer_id = _text(instrument.get("issuerId"), f"instrument {instrument_id}.issuerId")
        _text(instrument.get("shareClassId"), f"instrument {instrument_id}.shareClassId")
        if issuer_id not in issuers:
            raise ValueError(
                f"instrument {instrument_id} references unknown issuer {issuer_id}"
            )

    for listing_id, listing in listings.items():
        instrument_id = _text(listing.get("instrumentId"), f"listing {listing_id}.instrumentId")
        venue_mic = _text(listing.get("venueMic"), f"listing {listing_id}.venueMic")
        currency = _text(listing.get("currency"), f"listing {listing_id}.currency")
        if instrument_id not in instruments:
            raise ValueError(
                f"listing {listing_id} references unknown instrument {instrument_id}"
            )
        if not _MIC.fullmatch(venue_mic):
            raise ValueError(f"listing {listing_id}.venueMic must be a four-character MIC")
        if not _CURRENCY.fullmatch(currency):
            raise ValueError(f"listing {listing_id}.currency must be a three-letter code")

    return issuers, instruments, listings


def normalize_assignments(
    data: dict[str, Any], listings: dict[str, dict[str, Any]]
) -> list[dict[str, Any]]:
    """Validate every assignment revision and stamp its instants as epoch seconds.

    Three rules on a revision chain, each of which exists because breaking it makes
    point-in-time selection undefined rather than merely wrong:

    * revisions run contiguously from 1 — a missing revision 2 means a record you cannot see;
    * the identity fields (listing, symbol, effective instant) never change — a revision that
      moves them is a *different* assignment reusing an id;
    * availability strictly increases with the revision number — equal instants give no order.
    """

    assignments = _objects(data.get("assignments"), "assignments")
    versions: dict[str, list[dict[str, Any]]] = {}
    seen: set[tuple[str, int]] = set()
    normalized: list[dict[str, Any]] = []

    for index, raw in enumerate(assignments):
        assignment_id = _text(raw.get("assignmentId"), f"assignments[{index}].assignmentId")
        revision = raw.get("revision")
        if isinstance(revision, bool) or not isinstance(revision, int) or revision < 1:
            raise TypeError(f"assignments[{index}].revision must be a positive integer")
        if (assignment_id, revision) in seen:
            raise ValueError(f"duplicate assignment revision: {assignment_id} r{revision}")
        seen.add((assignment_id, revision))

        status = _text(raw.get("status"), f"assignments[{index}].status")
        change_kind = _text(raw.get("changeKind"), f"assignments[{index}].changeKind")
        listing_id = _text(raw.get("listingId"), f"assignments[{index}].listingId")
        symbol = _text(raw.get("symbol"), f"assignments[{index}].symbol")
        source_id = _text(raw.get("sourceId"), f"assignments[{index}].sourceId")
        if status not in STATUSES:
            raise ValueError(f"assignments[{index}].status is unsupported")
        if change_kind not in CHANGE_KINDS:
            raise ValueError(f"assignments[{index}].changeKind is unsupported")
        if listing_id not in listings:
            raise ValueError(
                f"assignment {assignment_id} references unknown listing {listing_id}"
            )

        announced = parse_instant(raw.get("announcedAt"), f"assignments[{index}].announcedAt")
        available = parse_instant(raw.get("availableAt"), f"assignments[{index}].availableAt")
        effective = parse_instant(raw.get("effectiveAt"), f"assignments[{index}].effectiveAt")
        if available < announced:
            raise ValueError(f"assignment {assignment_id} is available before it was announced")

        valid_to: int | None = None
        if raw.get("validTo") is not None:
            valid_to = parse_instant(raw.get("validTo"), f"assignments[{index}].validTo")
            if valid_to <= effective:
                raise ValueError(f"assignment {assignment_id}.validTo must be after effectiveAt")

        record = {
            "assignmentId": assignment_id,
            "revision": revision,
            "status": status,
            "listingId": listing_id,
            "symbol": symbol,
            "changeKind": change_kind,
            "sourceId": source_id,
            "announcedAt": format_instant(announced),
            "availableAt": format_instant(available),
            "effectiveAt": format_instant(effective),
            "validTo": None if valid_to is None else format_instant(valid_to),
            "_announced": announced,
            "_available": available,
            "_effective": effective,
            "_validTo": valid_to,
        }
        normalized.append(record)
        versions.setdefault(assignment_id, []).append(record)

    for assignment_id in sorted(versions):
        records = sorted(versions[assignment_id], key=lambda item: item["revision"])
        if [record["revision"] for record in records] != list(range(1, len(records) + 1)):
            raise ValueError(f"assignment {assignment_id} revisions must be contiguous from 1")
        anchor = (records[0]["listingId"], records[0]["symbol"], records[0]["effectiveAt"])
        previous: int | None = None
        for record in records:
            if (record["listingId"], record["symbol"], record["effectiveAt"]) != anchor:
                raise ValueError(
                    f"assignment {assignment_id} revision changes immutable identity fields"
                )
            if previous is not None and record["_available"] <= previous:
                raise ValueError(
                    f"assignment {assignment_id} revision availability must increase"
                )
            previous = record["_available"]

    return normalized


def visible_assignments(
    assignments: list[dict[str, Any]], as_of: int
) -> list[dict[str, Any]]:
    """The latest revision of each assignment published by ``as_of``, if still active.

    Cancellation is applied *after* selection, not before. A cancelled revision 2 hides
    revision 1 rather than falling back to it — the venue withdrew the assignment, and the
    superseded record is not a replacement for it.
    """

    versions: dict[str, list[dict[str, Any]]] = {}
    for record in assignments:
        if record["_available"] <= as_of:
            versions.setdefault(record["assignmentId"], []).append(record)

    selected: list[dict[str, Any]] = []
    for assignment_id in sorted(versions):
        latest = max(versions[assignment_id], key=lambda item: item["revision"])
        if latest["status"] == "active":
            selected.append(latest)
    return selected


def _covers(record: dict[str, Any], query_at: int) -> bool:
    """Half-open: ``validTo`` is the first instant the symbol no longer applies."""

    return record["_effective"] <= query_at and (
        record["_validTo"] is None or query_at < record["_validTo"]
    )


def _public(record: dict[str, Any]) -> dict[str, Any]:
    return {
        "assignmentId": record["assignmentId"],
        "revision": record["revision"],
        "symbol": record["symbol"],
        "effectiveAt": record["effectiveAt"],
        "validTo": record["validTo"],
        "changeKind": record["changeKind"],
        "sourceId": record["sourceId"],
        "announcedAt": record["announcedAt"],
        "availableAt": record["availableAt"],
    }


def build_chain(
    records: list[dict[str, Any]], listing_id: str
) -> tuple[list[dict[str, Any]], list[dict[str, str]], list[str]]:
    """One listing's symbols in effective order, with gaps and any symbol it has reused.

    Overlap raises: a listing cannot be trading under two symbols at once, so overlapping
    windows mean the master is wrong rather than interesting. A *gap* does not raise — it is
    a real and common state (a suspension, or a restatement not yet published) and callers
    need to see it, which is why it comes back as data.
    """

    chain = sorted(
        (record for record in records if record["listingId"] == listing_id),
        key=lambda item: (item["_effective"], item["assignmentId"]),
    )
    gaps: list[dict[str, str]] = []
    seen: set[str] = set()
    reused: set[str] = set()

    for index, record in enumerate(chain):
        if record["symbol"] in seen:
            reused.add(record["symbol"])
        seen.add(record["symbol"])
        if index == 0:
            continue
        previous = chain[index - 1]
        if previous["_validTo"] is None or previous["_validTo"] > record["_effective"]:
            raise ResolutionError(f"ambiguous chain for {listing_id}: effective intervals overlap")
        if previous["_validTo"] < record["_effective"]:
            gaps.append({"from": previous["validTo"], "to": record["effectiveAt"]})

    return [_public(record) for record in chain], gaps, sorted(reused)


def prepare(data: dict[str, Any]) -> dict[str, Any]:
    """Validate the whole master without resolving anything.

    Split out so the analysis surfaces re-ask the same records at other clocks without
    re-implementing — or quietly loosening — a single validation rule.
    """

    source = _object(data, "data")
    issuers, instruments, listings = normalize_entities(source)
    return {
        "issuers": issuers,
        "instruments": instruments,
        "listings": listings,
        "assignments": normalize_assignments(source, listings),
    }


def resolve_ticker_chain(data: dict[str, Any]) -> dict[str, Any]:
    """Resolve one venue-scoped symbol assignment under both clocks.

    Either direction is supported, and neither is a shortcut for the other.
    ``symbol_to_listing`` **requires** a venue: a symbol without one is not a key, because the
    same letters are rented out by every exchange independently.
    """

    master = prepare(data)
    listings = master["listings"]
    instruments = master["instruments"]

    query = _object(_object(data, "data").get("query"), "query")
    direction = _text(query.get("direction"), "query.direction")
    if direction not in DIRECTIONS:
        raise ValueError("query.direction is unsupported")
    query_at = parse_instant(query.get("queryAt"), "query.queryAt")
    as_of = parse_instant(query.get("asOf"), "query.asOf")
    visible = visible_assignments(master["assignments"], as_of)

    if direction == "listing_to_symbol":
        listing_id = _text(query.get("listingId"), "query.listingId")
        if listing_id not in listings:
            raise ResolutionError(f"unknown listing: {listing_id}")
        matches = [
            record for record in visible
            if record["listingId"] == listing_id and _covers(record, query_at)
        ]
    else:
        symbol = _text(query.get("symbol"), "query.symbol")
        venue_mic = _text(query.get("venueMic"), "query.venueMic")
        if not _MIC.fullmatch(venue_mic):
            raise ValueError("query.venueMic must be a four-character MIC")
        matches = [
            record for record in visible
            if record["symbol"] == symbol
            and listings[record["listingId"]]["venueMic"] == venue_mic
            and _covers(record, query_at)
        ]

    if not matches:
        raise ResolutionError(
            "no visible symbol assignment covers queryAt; the result is a gap, cancellation, "
            "or unavailable revision"
        )
    if len(matches) != 1:
        raise ResolutionError(
            "ambiguous point-in-time symbol assignment; venue, listing, and interval evidence "
            "do not resolve uniquely"
        )

    selected = matches[0]
    listing = listings[selected["listingId"]]
    instrument = instruments[listing["instrumentId"]]
    chain, gaps, reused = build_chain(visible, selected["listingId"])

    return {
        "status": "resolved",
        "direction": direction,
        "queryAt": format_instant(query_at),
        "asOf": format_instant(as_of),
        "symbol": selected["symbol"],
        "listingId": selected["listingId"],
        "instrumentId": listing["instrumentId"],
        "issuerId": instrument["issuerId"],
        "shareClassId": instrument["shareClassId"],
        "venueMic": listing["venueMic"],
        "currency": listing["currency"],
        "assignmentId": selected["assignmentId"],
        "revision": selected["revision"],
        "changeKind": selected["changeKind"],
        "sourceId": selected["sourceId"],
        "announcedAt": selected["announcedAt"],
        "availableAt": selected["availableAt"],
        "effectiveAt": selected["effectiveAt"],
        "validTo": selected["validTo"],
        "chain": chain,
        "diagnostics": {
            "visibleAssignmentCount": len(visible),
            "chainSegmentCount": len(chain),
            "gapCount": len(gaps),
            "gaps": gaps,
            "reusedSymbolsWithinListing": reused,
        },
    }


#: Package entry point, matching the rest of the library's naming.
calculate = resolve_ticker_chain
