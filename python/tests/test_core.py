"""Core resolution: a symbol is an attribute of a listing over an interval."""

from __future__ import annotations

import copy

import pytest
from conftest import (
    AFTER_ALL,
    AFTER_FIX,
    AUG,
    BASE,
    EXPECTED,
    G100,
    G200R1,
    G200R2,
    G300,
    G400,
    G900,
    LATE,
    TOPIC_ID,
    assignment,
    payload,
    query,
    reverse,
    run,
    with_assignments,
)

from fintech_ticker_chain import (
    CHANGE_KINDS,
    DIRECTIONS,
    ResolutionError,
    build_chain,
    calculate,
    format_instant,
    normalize_entities,
    parse_instant,
    prepare,
    resolve_ticker_chain,
    visible_assignments,
)

ALL = (G100, G200R1, G200R2, G300, G400, G900)


# --------------------------------------------------------------------------------------- #
# The published fixture
# --------------------------------------------------------------------------------------- #

def test_topic_id_matches_the_catalog():
    assert TOPIC_ID == "D02-F03-A02"


def test_fixture_reproduces_exactly():
    assert run() == EXPECTED


def test_fixture_key_order_matches():
    assert list(run()) == list(EXPECTED)


def test_calculate_is_resolve_ticker_chain():
    assert calculate is resolve_ticker_chain


def test_the_answer_carries_the_whole_hierarchy():
    """Ticker → listing → instrument → issuer. Three hops, every one load-bearing."""

    result = run()
    assert result["symbol"] == "NXT"
    assert result["listingId"] == "SYN-LST-001"
    assert result["instrumentId"] == "SYN-INS-001"
    assert result["issuerId"] == "SYN-ISS-001"
    assert result["shareClassId"] == "SYN-CLS-A"
    assert result["venueMic"] == "XNAS"
    assert result["currency"] == "USD"


def test_the_answer_cites_the_record_it_used():
    result = run()
    assert result["assignmentId"] == "SYN-ASG-200"
    assert result["revision"] == 1
    assert result["sourceId"] == "SYN-SRC-XNAS-200-R1"
    assert result["changeKind"] == "administrative"


# --------------------------------------------------------------------------------------- #
# Two clocks
# --------------------------------------------------------------------------------------- #

def test_a_later_knowledge_instant_selects_the_corrected_revision():
    """Revision 2 extends the window. Same effective instant, later asOf, newer record."""

    early = run()
    late = run(query(asOf=AFTER_FIX))
    assert early["revision"] == 1
    assert early["validTo"] == "2025-01-10T14:30:00Z"
    assert late["revision"] == 2
    assert late["validTo"] == "2025-01-15T14:30:00Z"
    assert early["symbol"] == late["symbol"] == "NXT"


def test_the_correction_turns_an_unanswerable_question_into_an_answer():
    """12 January is outside revision 1's window and inside revision 2's.

    No market event happened. A record was corrected, and an instant that had no symbol
    acquired one retrospectively — which is precisely why the knowledge clock exists.
    """

    with pytest.raises(ResolutionError, match="no visible symbol assignment"):
        run(query(queryAt="2025-01-12T00:00:00Z", asOf=AUG))
    assert run(query(queryAt="2025-01-12T00:00:00Z", asOf=AFTER_FIX))["symbol"] == "NXT"


def test_an_unpublished_record_is_invisible_however_old_its_content():
    """Announced in May, available in December: what matters is when you could read it."""

    assert G200R2["announcedAt"] == "2024-05-15T12:00:00Z"
    assert G200R2["availableAt"] == "2024-12-20T16:10:00Z"
    assert run(query(asOf="2024-12-20T16:09:59Z"))["revision"] == 1
    assert run(query(asOf="2024-12-20T16:10:00Z"))["revision"] == 2


def test_the_successor_symbol_arrives_two_minutes_after_the_correction():
    """The venue fixed the record before the new symbol went live, so nobody saw a gap."""

    with pytest.raises(ResolutionError):
        run(query(queryAt="2025-02-01T00:00:00Z", asOf=AFTER_FIX))
    assert run(query(queryAt="2025-02-01T00:00:00Z", asOf=AFTER_ALL))["symbol"] == "NVA"


def test_effective_intervals_are_half_open():
    """validTo is the first instant a symbol no longer applies, not the last it does."""

    boundary = "2024-06-10T13:30:00Z"
    assert run(query(queryAt="2024-06-10T13:29:59Z"))["symbol"] == "ALP"
    assert run(query(queryAt=boundary))["symbol"] == "NXT"


def test_effective_intervals_are_closed_on_the_left():
    assert run(query(queryAt="2020-01-02T14:30:00Z"))["symbol"] == "ALP"
    with pytest.raises(ResolutionError):
        run(query(queryAt="2020-01-02T14:29:59Z"))


def test_an_open_ended_assignment_never_expires():
    assert run(query(queryAt="2099-01-01T00:00:00Z", asOf=AFTER_ALL))["symbol"] == "NVA"


def test_querying_before_anything_was_published_is_a_resolution_error():
    with pytest.raises(ResolutionError, match="no visible symbol assignment"):
        run(query(asOf="2019-01-01T00:00:00Z"))


# --------------------------------------------------------------------------------------- #
# The symbol is not the identity
# --------------------------------------------------------------------------------------- #

def test_the_same_symbol_names_a_different_company_five_years_later():
    """ALP on XNAS is issuer 001 in 2021 and issuer 002 in 2026. This is the whole topic."""

    early = calculate(reverse(symbol="ALP", venueMic="XNAS",
                              queryAt="2021-06-01T14:30:00Z", asOf=LATE))
    later = calculate(reverse(symbol="ALP", venueMic="XNAS",
                              queryAt="2026-06-01T14:30:00Z", asOf=LATE))
    assert early["issuerId"] == "SYN-ISS-001"
    assert later["issuerId"] == "SYN-ISS-002"
    assert early["symbol"] == later["symbol"] == "ALP"


def test_between_the_two_owners_the_symbol_belongs_to_nobody():
    with pytest.raises(ResolutionError, match="no visible symbol assignment"):
        calculate(reverse(symbol="ALP", venueMic="XNAS",
                          queryAt="2025-06-01T00:00:00Z", asOf=LATE))


def test_the_same_symbol_at_another_venue_is_a_different_thing():
    """ALP.L on XLON is the same instrument; ALP on XLON is nothing at all."""

    london = calculate(reverse(symbol="ALP.L", venueMic="XLON",
                               queryAt="2021-06-01T00:00:00Z", asOf=AUG))
    assert london["listingId"] == "SYN-LST-002"
    assert london["currency"] == "GBP"
    with pytest.raises(ResolutionError):
        calculate(reverse(symbol="ALP", venueMic="XLON",
                          queryAt="2021-06-01T00:00:00Z", asOf=AUG))


def test_one_instrument_two_listings_two_symbols_at_once():
    """The same shares trade as NXT in New York and ALP.L in London on the same day."""

    us = run(query(queryAt="2024-07-01T15:00:00Z"))
    uk = calculate(reverse(symbol="ALP.L", venueMic="XLON",
                           queryAt="2024-07-01T15:00:00Z", asOf=AUG))
    assert us["instrumentId"] == uk["instrumentId"] == "SYN-INS-001"
    assert us["symbol"] != uk["symbol"]


def test_a_reverse_lookup_needs_a_venue():
    with pytest.raises(TypeError, match="query.venueMic"):
        calculate(reverse(venueMic=None))


def test_a_malformed_mic_is_refused():
    with pytest.raises(ValueError, match="four-character MIC"):
        calculate(reverse(venueMic="NAS"))


def test_both_directions_agree_on_the_same_fact():
    forward = run()
    backward = calculate(reverse())
    for field in ("symbol", "listingId", "instrumentId", "issuerId", "assignmentId"):
        assert forward[field] == backward[field]
    assert forward["direction"] != backward["direction"]


def test_an_unsupported_direction_is_refused():
    with pytest.raises(ValueError, match="query.direction is unsupported"):
        run(query(direction="listing_to_issuer"))


def test_the_supported_directions_are_the_two_useful_ones():
    assert DIRECTIONS == frozenset({"listing_to_symbol", "symbol_to_listing"})


def test_an_unknown_listing_is_a_resolution_error():
    with pytest.raises(ResolutionError, match="unknown listing"):
        run(query(listingId="SYN-LST-777"))


# --------------------------------------------------------------------------------------- #
# The chain
# --------------------------------------------------------------------------------------- #

def test_the_chain_reports_history_not_just_the_answer():
    chain = run()["chain"]
    assert [row["symbol"] for row in chain] == ["ALP", "NXT"]
    assert chain[0]["validTo"] == chain[1]["effectiveAt"]


def test_the_chain_grows_as_records_become_available():
    assert len(run()["chain"]) == 2
    assert len(run(query(asOf=AFTER_ALL))["chain"]) == 3


def test_the_chain_only_covers_the_resolved_listing():
    assert all(row["assignmentId"] != "SYN-ASG-400" for row in run()["chain"])


def test_diagnostics_count_what_was_visible():
    diagnostics = run()["diagnostics"]
    assert diagnostics["visibleAssignmentCount"] == 3
    assert diagnostics["chainSegmentCount"] == 2
    assert diagnostics["gapCount"] == 0
    assert diagnostics["reusedSymbolsWithinListing"] == []


def test_a_gap_is_reported_rather_than_raised():
    """A suspended line has no symbol. That is a fact, not a fault."""

    later = assignment(G300, effectiveAt="2025-03-01T00:00:00Z")
    data = with_assignments(G100, G200R1, G200R2, later, G400)
    data["query"] = {**data["query"], "asOf": AFTER_ALL}
    diagnostics = calculate(data)["diagnostics"]
    assert diagnostics["gapCount"] == 1
    assert diagnostics["gaps"] == [
        {"from": "2025-01-15T14:30:00Z", "to": "2025-03-01T00:00:00Z"}
    ]


def test_overlapping_intervals_raise_rather_than_pick():
    """A listing cannot trade under two symbols at once; the master is simply wrong.

    The overlap starts *after* the queried instant, so exactly one assignment matches and the
    resolution itself succeeds. The chain is what catches it — which is the point: a query
    can land in a clean stretch of a listing whose history is broken elsewhere.
    """

    overlapping = assignment(G300, effectiveAt="2024-09-01T00:00:00Z",
                             announcedAt="2024-05-15T12:00:00Z",
                             availableAt="2024-05-15T12:07:00Z")
    with pytest.raises(ResolutionError, match="effective intervals overlap"):
        calculate(with_assignments(G100, G200R1, overlapping, G400))


def test_two_assignments_covering_the_queried_instant_are_ambiguous():
    """A different failure with a different message: the query itself cannot be answered."""

    overlapping = assignment(G300, effectiveAt="2024-07-01T00:00:00Z",
                             announcedAt="2024-05-15T12:00:00Z",
                             availableAt="2024-05-15T12:07:00Z")
    with pytest.raises(ResolutionError, match="do not resolve uniquely"):
        calculate(with_assignments(G100, G200R1, overlapping, G400))


def test_a_symbol_reused_by_the_same_listing_is_flagged():
    back_again = assignment(
        G300, symbol="ALP", assignmentId="SYN-ASG-350",
        effectiveAt="2025-01-10T14:30:00Z",
        announcedAt="2024-05-15T12:00:00Z", availableAt="2024-05-15T12:07:00Z",
    )
    result = calculate(with_assignments(G100, G200R1, back_again, G400))
    assert result["diagnostics"]["reusedSymbolsWithinListing"] == ["ALP"]


def test_build_chain_is_usable_on_its_own():
    master = prepare(payload())
    visible = visible_assignments(master["assignments"], parse_instant(AUG, "t"))
    chain, gaps, reused = build_chain(visible, "SYN-LST-001")
    assert [row["symbol"] for row in chain] == ["ALP", "NXT"]
    assert gaps == [] and reused == []


# --------------------------------------------------------------------------------------- #
# Revision chains
# --------------------------------------------------------------------------------------- #

def test_only_the_latest_available_revision_is_used():
    master = prepare(payload())
    visible = visible_assignments(master["assignments"], parse_instant(AFTER_ALL, "t"))
    revisions = {row["assignmentId"]: row["revision"] for row in visible}
    assert revisions["SYN-ASG-200"] == 2


def test_a_cancelled_latest_revision_hides_the_whole_assignment():
    """It does not fall back to revision 1: the venue withdrew the assignment."""

    cancelled = assignment(G200R2, status="cancelled")
    master = prepare(with_assignments(G100, G200R1, cancelled, G400))
    visible = visible_assignments(master["assignments"], parse_instant(AFTER_FIX, "t"))
    assert all(row["assignmentId"] != "SYN-ASG-200" for row in visible)


def test_revisions_must_be_contiguous_from_one():
    with pytest.raises(ValueError, match="revisions must be contiguous from 1"):
        calculate(with_assignments(G100, G200R2, G400))


def test_a_revision_may_not_move_the_identity_fields():
    moved = assignment(G200R2, symbol="OTHER")
    with pytest.raises(ValueError, match="changes immutable identity fields"):
        calculate(with_assignments(G100, G200R1, moved, G400))


def test_a_revision_may_not_move_its_listing():
    moved = assignment(G200R2, listingId="SYN-LST-002")
    with pytest.raises(ValueError, match="changes immutable identity fields"):
        calculate(with_assignments(G100, G200R1, moved, G400))


def test_revision_availability_must_increase():
    backwards = assignment(G200R2, availableAt=G200R1["availableAt"])
    with pytest.raises(ValueError, match="availability must increase"):
        calculate(with_assignments(G100, G200R1, backwards, G400))


def test_duplicate_revisions_are_refused():
    with pytest.raises(ValueError, match="duplicate assignment revision"):
        calculate(with_assignments(G100, G200R1, assignment(G200R1), G400))


def test_a_revision_number_must_be_a_positive_integer():
    with pytest.raises(TypeError, match="revision must be a positive integer"):
        calculate(with_assignments(assignment(G100, revision=0), G400))


def test_a_boolean_is_not_a_revision_number():
    with pytest.raises(TypeError, match="revision must be a positive integer"):
        calculate(with_assignments(assignment(G100, revision=True), G400))


# --------------------------------------------------------------------------------------- #
# The master
# --------------------------------------------------------------------------------------- #

def test_a_dangling_instrument_reference_is_refused():
    data = payload(instruments=[{"instrumentId": "SYN-INS-001", "issuerId": "SYN-ISS-XXX",
                                 "shareClassId": "SYN-CLS-A"}])
    with pytest.raises(ValueError, match="unknown issuer"):
        calculate(data)


def test_a_dangling_listing_reference_is_refused():
    data = payload(listings=[{"listingId": "SYN-LST-001", "instrumentId": "SYN-INS-XXX",
                              "venueMic": "XNAS", "currency": "USD"}])
    with pytest.raises(ValueError, match="unknown instrument"):
        calculate(data)


def test_a_dangling_assignment_reference_is_refused():
    with pytest.raises(ValueError, match="unknown listing"):
        calculate(with_assignments(assignment(G100, listingId="SYN-LST-777")))


def test_duplicate_entity_ids_are_refused():
    data = payload(issuers=[{"issuerId": "SYN-ISS-001"}, {"issuerId": "SYN-ISS-001"}])
    with pytest.raises(ValueError, match="duplicate issuerId"):
        calculate(data)


def test_a_listing_mic_must_be_four_characters():
    data = payload(listings=[{"listingId": "SYN-LST-001", "instrumentId": "SYN-INS-001",
                              "venueMic": "NASDAQ", "currency": "USD"}])
    with pytest.raises(ValueError, match="four-character MIC"):
        calculate(data)


def test_a_listing_currency_must_be_three_letters():
    data = payload(listings=[{"listingId": "SYN-LST-001", "instrumentId": "SYN-INS-001",
                              "venueMic": "XNAS", "currency": "USDX"}])
    with pytest.raises(ValueError, match="three-letter code"):
        calculate(data)


def test_an_unsupported_change_kind_is_refused():
    with pytest.raises(ValueError, match="changeKind is unsupported"):
        calculate(with_assignments(assignment(G100, changeKind="rebrand"), G400))


def test_the_change_kinds_are_the_three_that_matter():
    assert CHANGE_KINDS == frozenset(
        {"initial_listing", "administrative", "corporate_action"}
    )


def test_an_unsupported_status_is_refused():
    with pytest.raises(ValueError, match="status is unsupported"):
        calculate(with_assignments(assignment(G100, status="pending"), G400))


def test_availability_cannot_precede_the_announcement():
    with pytest.raises(ValueError, match="available before it was announced"):
        calculate(with_assignments(assignment(G100, availableAt="2019-12-18T14:59:59Z"), G400))


def test_valid_to_must_follow_effective_at():
    with pytest.raises(ValueError, match="validTo must be after effectiveAt"):
        calculate(with_assignments(assignment(G100, validTo=G100["effectiveAt"]), G400))


def test_a_symbol_with_stray_whitespace_is_refused():
    """Repairing it here would hide a feed about to emit two keys for one symbol."""

    with pytest.raises(TypeError, match="must be a non-empty, trimmed string"):
        calculate(with_assignments(assignment(G100, symbol="ALP "), G400))


def test_normalize_entities_is_usable_on_its_own():
    issuers, instruments, listings = normalize_entities(copy.deepcopy(BASE))
    assert set(issuers) == {"SYN-ISS-001", "SYN-ISS-002"}
    assert set(listings) == {"SYN-LST-001", "SYN-LST-002", "SYN-LST-099"}
    assert instruments["SYN-INS-001"]["issuerId"] == "SYN-ISS-001"


def test_prepare_validates_without_resolving():
    master = prepare(payload())
    assert set(master) == {"issuers", "instruments", "listings", "assignments"}
    assert len(master["assignments"]) == 6


def test_the_input_is_never_mutated():
    data = payload()
    before = copy.deepcopy(data)
    calculate(data)
    assert data == before


def test_data_must_be_an_object():
    with pytest.raises(TypeError, match="data must be an object"):
        calculate([])  # type: ignore[arg-type]


def test_assignments_must_be_a_list():
    with pytest.raises(TypeError, match="assignments must be a list"):
        calculate(payload(assignments={}))


def test_an_assignment_must_be_an_object():
    with pytest.raises(TypeError, match=r"assignments\[0\] must be an object"):
        calculate(payload(assignments=["SYN-ASG-100"]))


def test_an_empty_master_resolves_nothing():
    with pytest.raises(ResolutionError, match="no visible symbol assignment"):
        calculate(payload(assignments=[]))


# --------------------------------------------------------------------------------------- #
# Instants
# --------------------------------------------------------------------------------------- #

def test_instants_round_trip():
    for text in ("2024-07-01T15:00:00Z", "1970-01-01T00:00:00Z", "2099-12-31T23:59:59Z",
                 "2024-02-29T12:00:00Z", "2000-02-29T00:00:00Z"):
        assert format_instant(parse_instant(text, "t")) == text


@pytest.mark.parametrize("text", [
    "0000-01-01T00:00:00Z",
    "0000-02-29T00:00:00Z",
    "0001-01-01T00:00:00Z",
    "1969-12-31T23:59:59Z",
    "9999-12-31T23:59:59Z",
])
def test_instants_round_trip_before_the_epoch_too(text):
    """The published form of this calendar branches on sign for C's truncating division.

    Transliterated into a language whose integer division floors, that branch is the bug: it
    picks the wrong era for any instant before 1970 and silently shifts the date by a day.
    """

    assert format_instant(parse_instant(text, "t")) == text


@pytest.mark.parametrize("text", [
    "2024-07-01T15:00:00",
    "2024-07-01T15:00:00+00:00",
    "2024-07-01T15:00:00.500Z",
    "2024-07-01 15:00:00Z",
    "2024-07-01",
])
def test_a_malformed_spelling_is_a_type_error(text):
    """Wrong shape, not wrong content — and the two deserve different exceptions."""

    with pytest.raises(TypeError, match="ISO 8601 UTC instant"):
        parse_instant(text, "t")


@pytest.mark.parametrize("text", [
    "2024-02-30T00:00:00Z",
    "2023-02-29T00:00:00Z",
    "1900-02-29T00:00:00Z",
    "2024-04-31T00:00:00Z",
    "2024-13-01T00:00:00Z",
    "2024-07-01T24:00:00Z",
])
def test_an_impossible_date_is_a_value_error(text):
    with pytest.raises(ValueError, match="not a valid calendar instant"):
        parse_instant(text, "t")


def test_leap_days_that_do_exist_are_accepted():
    assert format_instant(parse_instant("2024-02-29T00:00:00Z", "t")) == "2024-02-29T00:00:00Z"
    assert format_instant(parse_instant("2000-02-29T00:00:00Z", "t")) == "2000-02-29T00:00:00Z"


def test_seconds_advance_one_at_a_time_across_a_leap_day():
    start = parse_instant("2024-02-28T23:59:59Z", "t")
    assert [format_instant(start + offset) for offset in range(3)] == [
        "2024-02-28T23:59:59Z", "2024-02-29T00:00:00Z", "2024-02-29T00:00:01Z",
    ]


def test_the_epoch_is_zero():
    assert parse_instant("1970-01-01T00:00:00Z", "t") == 0
