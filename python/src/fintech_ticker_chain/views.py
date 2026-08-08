"""What one resolution cannot tell you about a symbol.

:func:`resolve_ticker_chain` answers "which symbol, at this instant, as known then". These four
surfaces ask the questions that only exist once you look at the *whole* master, and they are
where the money is:

* :func:`symbol_reuse_scan` — which symbols have had more than one owner. The single most
  expensive assumption in reference data is that a ticker means one company.
* :func:`symbol_timeline` — a listing's symbols as a series of join keys, gaps included, at
  whatever knowledge instant you choose.
* :func:`join_audit` — take a naive symbol-keyed file and show exactly which rows a
  present-day symbol table would attach to the wrong issuer.
* :func:`verify_master` — the structural faults that make resolution impossible or silently
  wrong, including changes that took effect before anybody was told.
"""

from __future__ import annotations

from typing import Any

from .core import (
    ResolutionError,
    format_instant,
    parse_instant,
    prepare,
    visible_assignments,
)


def _as_of(request: dict[str, Any], as_of: Any, data: dict[str, Any]) -> tuple[str, int]:
    """The knowledge instant: the caller's, or the query's own if they did not say."""

    if as_of is None:
        query = data.get("query")
        if not isinstance(query, dict) or query.get("asOf") is None:
            raise TypeError("as_of is required when the request has no query.asOf")
        as_of = query["asOf"]
    seconds = parse_instant(as_of, "as_of")
    return format_instant(seconds), seconds


def _context(master: dict[str, Any], listing_id: str) -> dict[str, str]:
    """Ticker → listing → instrument → issuer. Three hops, every one of them load-bearing."""

    listing = master["listings"][listing_id]
    instrument = master["instruments"][listing["instrumentId"]]
    return {
        "listingId": listing_id,
        "instrumentId": listing["instrumentId"],
        "issuerId": instrument["issuerId"],
        "shareClassId": instrument["shareClassId"],
        "venueMic": listing["venueMic"],
        "currency": listing["currency"],
    }


def _covers(record: dict[str, Any], at: int) -> bool:
    return record["_effective"] <= at and (
        record["_validTo"] is None or at < record["_validTo"]
    )


def _overlaps(left: dict[str, Any], right: dict[str, Any]) -> tuple[int, int | None] | None:
    """The intersection of two half-open windows, or ``None`` if they merely touch."""

    start = max(left["_effective"], right["_effective"])
    ends = [value for value in (left["_validTo"], right["_validTo"]) if value is not None]
    end = min(ends) if ends else None
    if end is not None and end <= start:
        return None
    return (start, end)


def symbol_reuse_scan(data: dict[str, Any], as_of: Any = None) -> dict[str, Any]:
    """Which venue-scoped symbols have had more than one owner, and were they different firms.

    Reuse is *normal*. A venue reclaims a symbol once a line stops using it, and the letters
    go back into the pool. What makes it dangerous is that the reuse is invisible to anything
    keyed on symbol text: a five-year price history keyed on ``ALP`` quietly spans two
    unrelated companies, and no row in it is individually wrong.

    ``crossesIssuers`` is the flag that matters — the same symbol moving between listings of
    one issuer is a housekeeping detail; moving between issuers changes what the data *means*.

    Simultaneous holders are a different animal and are reported separately: two live
    assignments of one symbol at one venue at one instant is not reuse, it is a broken master,
    and it is the only finding here that fails ``ok``.
    """

    master = prepare(data)
    as_of_text, as_of_seconds = _as_of(master, as_of, data)
    visible = visible_assignments(master["assignments"], as_of_seconds)

    groups: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for record in visible:
        venue = master["listings"][record["listingId"]]["venueMic"]
        groups.setdefault((record["symbol"], venue), []).append(record)

    reused: list[dict[str, Any]] = []
    collisions = 0
    cross_issuer = 0

    for key in sorted(groups):
        symbol, venue = key
        records = sorted(
            groups[key], key=lambda item: (item["_effective"], item["assignmentId"])
        )
        listing_ids = {record["listingId"] for record in records}
        if len(listing_ids) < 2:
            continue

        owners = [
            {
                **_context(master, record["listingId"]),
                "assignmentId": record["assignmentId"],
                "revision": record["revision"],
                "from": record["effectiveAt"],
                "to": record["validTo"],
                "changeKind": record["changeKind"],
            }
            for record in records
        ]
        simultaneous: list[dict[str, Any]] = []
        for index, left in enumerate(records):
            for right in records[index + 1:]:
                if left["listingId"] == right["listingId"]:
                    continue
                window = _overlaps(left, right)
                if window is None:
                    continue
                start, end = window
                simultaneous.append({
                    "from": format_instant(start),
                    "to": None if end is None else format_instant(end),
                    "listingIds": sorted({left["listingId"], right["listingId"]}),
                    "assignmentIds": sorted({left["assignmentId"], right["assignmentId"]}),
                })

        issuer_ids = sorted({owner["issuerId"] for owner in owners})
        crosses = len(issuer_ids) > 1
        if crosses:
            cross_issuer += 1
        collisions += len(simultaneous)
        reused.append({
            "symbol": symbol,
            "venueMic": venue,
            "listingCount": len(listing_ids),
            "issuerIds": issuer_ids,
            "crossesIssuers": crosses,
            "owners": owners,
            "simultaneous": simultaneous,
        })

    return {
        "asOf": as_of_text,
        "symbolsExamined": len(groups),
        "reusedSymbolCount": len(reused),
        "crossIssuerReuseCount": cross_issuer,
        "simultaneousCollisionCount": collisions,
        "reused": reused,
        "ok": collisions == 0,
    }


def symbol_timeline(data: dict[str, Any], listing_id: Any, as_of: Any = None) -> dict[str, Any]:
    """One listing's symbols in order, as the join keys you would actually use.

    Unlike the ``chain`` inside a resolution, this needs no successful resolution: a listing
    with a hole in its history, or no symbol at all at the instant you care about, still has a
    timeline, and that is exactly when you need to see it.

    Move ``as_of`` and the timeline changes shape. In the fixture, a correction published in
    December extends a window that a August-vintage reader would have seen ending five days
    early — so a question about 12 January answers "nothing known" before the correction and
    ``NXT`` after it, with no market event in between.
    """

    master = prepare(data)
    if not isinstance(listing_id, str) or not listing_id.strip():
        raise TypeError("listing_id must be a non-empty string")
    if listing_id not in master["listings"]:
        raise ResolutionError(f"unknown listing: {listing_id}")
    as_of_text, as_of_seconds = _as_of(master, as_of, data)

    visible = [
        record for record in visible_assignments(master["assignments"], as_of_seconds)
        if record["listingId"] == listing_id
    ]
    chain = sorted(visible, key=lambda item: (item["_effective"], item["assignmentId"]))

    segments: list[dict[str, Any]] = []
    gaps: list[dict[str, str]] = []
    overlaps: list[dict[str, Any]] = []
    seen: set[str] = set()
    reused: set[str] = set()

    for index, record in enumerate(chain):
        if record["symbol"] in seen:
            reused.add(record["symbol"])
        seen.add(record["symbol"])

        gap_after = False
        if index + 1 < len(chain):
            following = chain[index + 1]
            if record["_validTo"] is None or record["_validTo"] > following["_effective"]:
                # Reported, not raised: verify_master exists to find these, and a timeline
                # that refuses to render a broken listing is no help in fixing it.
                overlaps.append({
                    "assignmentIds": [record["assignmentId"], following["assignmentId"]],
                    "from": following["effectiveAt"],
                    "to": record["validTo"],
                })
            elif record["_validTo"] < following["_effective"]:
                gap_after = True
                gaps.append({"from": record["validTo"], "to": following["effectiveAt"]})

        segments.append({
            "symbol": record["symbol"],
            "from": record["effectiveAt"],
            "to": record["validTo"],
            "assignmentId": record["assignmentId"],
            "revision": record["revision"],
            "changeKind": record["changeKind"],
            "sourceId": record["sourceId"],
            "announcedAt": record["announcedAt"],
            "availableAt": record["availableAt"],
            "gapAfter": gap_after,
        })

    return {
        **_context(master, listing_id),
        "asOf": as_of_text,
        "segments": segments,
        "segmentCount": len(segments),
        "symbols": sorted(seen),
        "reusedSymbols": sorted(reused),
        "gaps": gaps,
        "gapCount": len(gaps),
        "overlaps": overlaps,
        "coversFrom": chain[0]["effectiveAt"] if chain else None,
        "coversTo": chain[-1]["validTo"] if chain else None,
        "openEnded": bool(chain) and chain[-1]["_validTo"] is None,
    }


def join_audit(
    data: dict[str, Any],
    rows: Any,
    as_of: Any = None,
    join_at: Any = None,
) -> dict[str, Any]:
    """Score a symbol-keyed file against a present-day symbol table, row by row.

    This is the failure everybody has already shipped at least once. You have historical rows
    keyed on ``(symbol, venue)``, you join them to a security master using *today's* symbol
    table, and the rows land on whichever company holds those letters now. Nothing errors.
    The history simply belongs to the wrong issuer, and the further back you go the more of it
    is wrong.

    Each row is resolved twice: correctly, at its own instant, and naively, at ``join_at``
    (default: the knowledge instant). The disagreements come back in three separate counts,
    because they are three different repairs:

    * ``misattributedCount`` — both resolve, different **issuer**. Silently *wrong* data. The
      worst of the three, and the only one no downstream check will notice. Issuer rather than
      listing, because a listing change inside one issuer is usually survivable.
    * ``naiveDroppedCount`` — the row has a real owner and the naive join finds none. Silently
      *lost* data: an inner join quietly shrinks and the row count looks plausible.
    * ``naiveInventedCount`` — nothing owned that symbol then, and the naive join attaches an
      owner anyway. Silently *invented* data.
    """

    master = prepare(data)
    as_of_text, as_of_seconds = _as_of(master, as_of, data)
    join_seconds = as_of_seconds if join_at is None else parse_instant(join_at, "join_at")
    join_text = format_instant(join_seconds)

    if not isinstance(rows, list):
        raise TypeError("rows must be a list")
    visible = visible_assignments(master["assignments"], as_of_seconds)

    def _match(symbol: str, venue: str, at: int) -> list[dict[str, Any]]:
        return [
            record for record in visible
            if record["symbol"] == symbol
            and master["listings"][record["listingId"]]["venueMic"] == venue
            and _covers(record, at)
        ]

    audited: list[dict[str, Any]] = []
    misattributed: list[int] = []
    dropped: list[int] = []
    invented: list[int] = []
    unresolved = 0
    ambiguous = 0

    for index, raw in enumerate(rows):
        if not isinstance(raw, dict):
            raise TypeError(f"rows[{index}] must be an object")
        symbol = raw.get("symbol")
        venue = raw.get("venueMic")
        if not isinstance(symbol, str) or not symbol.strip():
            raise TypeError(f"rows[{index}].symbol must be a non-empty string")
        if not isinstance(venue, str) or not venue.strip():
            raise TypeError(f"rows[{index}].venueMic must be a non-empty string")
        at_seconds = parse_instant(raw.get("at"), f"rows[{index}].at")

        actual = _match(symbol, venue, at_seconds)
        naive = _match(symbol, venue, join_seconds)

        def _describe(matches: list[dict[str, Any]]) -> tuple[str, dict[str, Any] | None]:
            if not matches:
                return ("unmapped", None)
            if len(matches) > 1:
                return ("ambiguous", None)
            return ("resolved", _context(master, matches[0]["listingId"]))

        actual_status, actual_context = _describe(actual)
        naive_status, naive_context = _describe(naive)
        if actual_status == "unmapped":
            unresolved += 1
        if actual_status == "ambiguous" or naive_status == "ambiguous":
            ambiguous += 1

        agrees = (
            actual_context is not None
            and naive_context is not None
            and actual_context["issuerId"] == naive_context["issuerId"]
        )
        if actual_context is not None and naive_context is not None:
            if not agrees:
                misattributed.append(index)
        elif actual_context is not None:
            dropped.append(index)
        elif naive_context is not None:
            invented.append(index)

        audited.append({
            "index": index,
            "symbol": symbol,
            "venueMic": venue,
            "at": format_instant(at_seconds),
            "status": actual_status,
            "listingId": None if actual_context is None else actual_context["listingId"],
            "issuerId": None if actual_context is None else actual_context["issuerId"],
            "naiveStatus": naive_status,
            "naiveListingId": None if naive_context is None else naive_context["listingId"],
            "naiveIssuerId": None if naive_context is None else naive_context["issuerId"],
            "agreesWithNaiveJoin": agrees,
        })

    return {
        "asOf": as_of_text,
        "joinAt": join_text,
        "rowCount": len(audited),
        "resolvedCount": sum(1 for row in audited if row["status"] == "resolved"),
        "unresolvedCount": unresolved,
        "ambiguousCount": ambiguous,
        "misattributedCount": len(misattributed),
        "misattributedRows": misattributed,
        "naiveDroppedCount": len(dropped),
        "naiveDroppedRows": dropped,
        "naiveInventedCount": len(invented),
        "naiveInventedRows": invented,
        "rows": audited,
        # True only when a present-day symbol table would reproduce the correct join exactly.
        "ok": not misattributed and not dropped and not invented,
    }


def verify_master(data: dict[str, Any], as_of: Any = None) -> dict[str, Any]:
    """The structural faults that make resolution impossible, or quietly wrong at the time.

    Two of these are not validation errors at all — the records are perfectly well-formed, and
    that is what makes them worth a surface of their own:

    * **Retroactive changes** (``effectiveAt`` before ``announcedAt``). The symbol changed
      before anyone was told. Everything published in that window was correct when published
      and is wrong now, and no amount of care at read time can fix it.
    * **Late publications** (``availableAt`` after ``effectiveAt``). The change was already in
      force before the record describing it could be read. Anything that resolved in that
      window got the *previous* symbol, correctly and uselessly.

    Overlaps fail the audit because resolution genuinely cannot proceed through them. Gaps do
    not: a suspended line has no symbol, and that is a fact rather than a fault.
    """

    master = prepare(data)
    as_of_text, as_of_seconds = _as_of(master, as_of, data)
    visible = visible_assignments(master["assignments"], as_of_seconds)

    by_listing: dict[str, list[dict[str, Any]]] = {}
    for record in visible:
        by_listing.setdefault(record["listingId"], []).append(record)

    overlaps: list[dict[str, Any]] = []
    gaps: list[dict[str, Any]] = []
    for listing_id in sorted(by_listing):
        chain = sorted(
            by_listing[listing_id], key=lambda item: (item["_effective"], item["assignmentId"])
        )
        for index in range(1, len(chain)):
            previous, current = chain[index - 1], chain[index]
            if previous["_validTo"] is None or previous["_validTo"] > current["_effective"]:
                overlaps.append({
                    "listingId": listing_id,
                    "assignmentIds": [previous["assignmentId"], current["assignmentId"]],
                    "symbols": [previous["symbol"], current["symbol"]],
                    "from": current["effectiveAt"],
                    "to": previous["validTo"],
                })
            elif previous["_validTo"] < current["_effective"]:
                gaps.append({
                    "listingId": listing_id,
                    "from": previous["validTo"],
                    "to": current["effectiveAt"],
                    "afterAssignmentId": previous["assignmentId"],
                    "beforeAssignmentId": current["assignmentId"],
                })

    retroactive: list[dict[str, Any]] = []
    late: list[dict[str, Any]] = []
    for record in sorted(visible, key=lambda item: (item["assignmentId"], item["revision"])):
        if record["_effective"] < record["_announced"]:
            retroactive.append({
                "assignmentId": record["assignmentId"],
                "revision": record["revision"],
                "listingId": record["listingId"],
                "symbol": record["symbol"],
                "effectiveAt": record["effectiveAt"],
                "announcedAt": record["announcedAt"],
            })
        if record["_available"] > record["_effective"]:
            late.append({
                "assignmentId": record["assignmentId"],
                "revision": record["revision"],
                "listingId": record["listingId"],
                "symbol": record["symbol"],
                "effectiveAt": record["effectiveAt"],
                "availableAt": record["availableAt"],
            })

    covered = set(by_listing)
    silent = sorted(listing_id for listing_id in master["listings"] if listing_id not in covered)
    reuse = symbol_reuse_scan(data, as_of_text)

    return {
        "asOf": as_of_text,
        "listingsExamined": len(master["listings"]),
        "assignmentsInForce": len(visible),
        "overlaps": overlaps,
        "gaps": gaps,
        "retroactiveChanges": retroactive,
        "latePublications": late,
        "listingsWithoutSymbol": silent,
        "simultaneousSymbolCollisions": [
            {"symbol": row["symbol"], "venueMic": row["venueMic"], "windows": row["simultaneous"]}
            for row in reuse["reused"] if row["simultaneous"]
        ],
        "crossIssuerReuseCount": reuse["crossIssuerReuseCount"],
        "ok": not overlaps and reuse["simultaneousCollisionCount"] == 0,
    }
