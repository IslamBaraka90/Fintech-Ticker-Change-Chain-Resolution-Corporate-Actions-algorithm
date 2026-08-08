"""The four analysis surfaces — what one resolution cannot tell you about a symbol."""

from __future__ import annotations

import pytest
from conftest import (
    AFTER_ALL,
    AFTER_FIX,
    AUG,
    G100,
    G200R1,
    G200R2,
    G300,
    G400,
    G900,
    LATE,
    assignment,
    payload,
    with_assignments,
)

from fintech_ticker_chain import (
    ResolutionError,
    join_audit,
    symbol_reuse_scan,
    symbol_timeline,
    verify_master,
)


# --------------------------------------------------------------------------------------- #
# symbol_reuse_scan
# --------------------------------------------------------------------------------------- #

def test_no_reuse_is_visible_before_the_symbol_is_reissued():
    scan = symbol_reuse_scan(payload())
    assert scan["asOf"] == AUG
    assert scan["reusedSymbolCount"] == 0
    assert scan["reused"] == []


def test_the_reissued_symbol_appears_once_it_is_published():
    """ALP@XNAS belonged to one company until 2024 and another from 2026."""

    scan = symbol_reuse_scan(payload(), LATE)
    assert scan["reusedSymbolCount"] == 1
    entry = scan["reused"][0]
    assert entry["symbol"] == "ALP"
    assert entry["venueMic"] == "XNAS"
    assert entry["listingCount"] == 2
    assert entry["issuerIds"] == ["SYN-ISS-001", "SYN-ISS-002"]


def test_cross_issuer_reuse_is_the_flag_that_matters():
    scan = symbol_reuse_scan(payload(), LATE)
    assert scan["reused"][0]["crossesIssuers"] is True
    assert scan["crossIssuerReuseCount"] == 1


def test_each_owner_carries_its_interval_and_its_issuer():
    owners = symbol_reuse_scan(payload(), LATE)["reused"][0]["owners"]
    assert [owner["listingId"] for owner in owners] == ["SYN-LST-001", "SYN-LST-099"]
    assert owners[0]["to"] == "2024-06-10T13:30:00Z"
    assert owners[1]["from"] == "2026-03-02T14:30:00Z"
    assert owners[1]["to"] is None


def test_sequential_reuse_is_not_a_collision():
    """Reuse is normal. Two live holders at once is not."""

    scan = symbol_reuse_scan(payload(), LATE)
    assert scan["reused"][0]["simultaneous"] == []
    assert scan["simultaneousCollisionCount"] == 0
    assert scan["ok"] is True


def test_two_live_holders_of_one_symbol_is_a_collision():
    clash = assignment(G900, effectiveAt="2021-01-01T00:00:00Z",
                       announcedAt="2020-12-01T00:00:00Z",
                       availableAt="2020-12-01T00:00:00Z")
    scan = symbol_reuse_scan(with_assignments(G100, G400, clash), LATE)
    assert scan["simultaneousCollisionCount"] == 1
    assert scan["ok"] is False
    window = scan["reused"][0]["simultaneous"][0]
    assert window["from"] == "2021-01-01T00:00:00Z"
    assert window["to"] == "2024-06-10T13:30:00Z"
    assert window["listingIds"] == ["SYN-LST-001", "SYN-LST-099"]


def test_the_same_symbol_at_two_venues_is_not_reuse():
    """XNAS and XLON rent their letters out independently; they never collide."""

    also_london = assignment(G900, listingId="SYN-LST-002", assignmentId="SYN-ASG-901",
                             effectiveAt="2021-01-01T00:00:00Z",
                             announcedAt="2020-12-01T00:00:00Z",
                             availableAt="2020-12-01T00:00:00Z")
    scan = symbol_reuse_scan(with_assignments(G100, also_london), LATE)
    assert scan["reusedSymbolCount"] == 0


def test_a_symbol_moved_between_listings_of_one_issuer_does_not_cross_issuers():
    """Housekeeping, not a change of meaning — so it is reported without the issuer flag."""

    data = with_assignments(
        G100, assignment(G900, listingId="SYN-LST-003", assignmentId="SYN-ASG-902"),
    )
    data["listings"] = [
        *data["listings"],
        {"listingId": "SYN-LST-003", "instrumentId": "SYN-INS-001",
         "venueMic": "XNAS", "currency": "USD"},
    ]
    scan = symbol_reuse_scan(data, LATE)
    assert scan["reusedSymbolCount"] == 1
    assert scan["reused"][0]["crossesIssuers"] is False
    assert scan["crossIssuerReuseCount"] == 0


def test_the_scan_counts_every_symbol_it_looked_at():
    assert symbol_reuse_scan(payload(), LATE)["symbolsExamined"] == 4


# --------------------------------------------------------------------------------------- #
# symbol_timeline
# --------------------------------------------------------------------------------------- #

def test_the_timeline_reads_as_a_series_of_join_keys():
    timeline = symbol_timeline(payload(), "SYN-LST-001")
    assert [row["symbol"] for row in timeline["segments"]] == ["ALP", "NXT"]
    assert timeline["segments"][0]["from"] == "2020-01-02T14:30:00Z"
    assert timeline["segments"][0]["to"] == "2024-06-10T13:30:00Z"


def test_the_timeline_carries_the_listing_context():
    timeline = symbol_timeline(payload(), "SYN-LST-001")
    assert timeline["issuerId"] == "SYN-ISS-001"
    assert timeline["venueMic"] == "XNAS"
    assert timeline["currency"] == "USD"


def test_the_timeline_changes_shape_with_the_knowledge_clock():
    """The correction extends a window that an August reader saw ending five days early."""

    august = symbol_timeline(payload(), "SYN-LST-001", AUG)
    december = symbol_timeline(payload(), "SYN-LST-001", AFTER_FIX)
    assert august["coversTo"] == "2025-01-10T14:30:00Z"
    assert december["coversTo"] == "2025-01-15T14:30:00Z"
    assert august["segmentCount"] == december["segmentCount"] == 2


def test_the_successor_appears_and_the_timeline_opens_up():
    timeline = symbol_timeline(payload(), "SYN-LST-001", AFTER_ALL)
    assert [row["symbol"] for row in timeline["segments"]] == ["ALP", "NXT", "NVA"]
    assert timeline["openEnded"] is True
    assert timeline["coversTo"] is None


def test_the_venue_fixed_the_record_before_the_successor_went_live():
    """Two minutes apart, in the right order, so no consumer ever saw the gap."""

    assert symbol_timeline(payload(), "SYN-LST-001", AFTER_FIX)["gapCount"] == 0
    assert symbol_timeline(payload(), "SYN-LST-001", AFTER_ALL)["gapCount"] == 0


def test_a_gap_is_reported_on_the_segment_that_precedes_it():
    later = assignment(G300, effectiveAt="2025-03-01T00:00:00Z")
    timeline = symbol_timeline(
        with_assignments(G100, G200R1, G200R2, later, G400), "SYN-LST-001", AFTER_ALL
    )
    assert timeline["gapCount"] == 1
    assert timeline["segments"][1]["gapAfter"] is True
    assert timeline["segments"][0]["gapAfter"] is False
    assert timeline["gaps"] == [
        {"from": "2025-01-15T14:30:00Z", "to": "2025-03-01T00:00:00Z"}
    ]


def test_the_timeline_renders_a_broken_listing_rather_than_refusing_it():
    """A timeline that will not draw a broken history is no help in repairing one."""

    overlapping = assignment(G300, effectiveAt="2024-09-01T00:00:00Z",
                             announcedAt="2024-05-15T12:00:00Z",
                             availableAt="2024-05-15T12:07:00Z")
    timeline = symbol_timeline(
        with_assignments(G100, G200R1, overlapping, G400), "SYN-LST-001", AUG
    )
    assert timeline["segmentCount"] == 3
    assert timeline["overlaps"] == [{
        "assignmentIds": ["SYN-ASG-200", "SYN-ASG-300"],
        "from": "2024-09-01T00:00:00Z",
        "to": "2025-01-10T14:30:00Z",
    }]


def test_a_listing_with_nothing_visible_yet_still_has_a_timeline():
    timeline = symbol_timeline(payload(), "SYN-LST-099", AUG)
    assert timeline["segments"] == []
    assert timeline["coversFrom"] is None
    assert timeline["openEnded"] is False


def test_an_unknown_listing_is_a_resolution_error():
    with pytest.raises(ResolutionError, match="unknown listing"):
        symbol_timeline(payload(), "SYN-LST-777")


def test_an_empty_listing_id_is_refused():
    with pytest.raises(TypeError, match="listing_id must be a non-empty string"):
        symbol_timeline(payload(), "  ")


def test_a_symbol_the_listing_reuses_is_flagged():
    back_again = assignment(G300, symbol="ALP", assignmentId="SYN-ASG-350",
                            effectiveAt="2025-01-10T14:30:00Z",
                            announcedAt="2024-05-15T12:00:00Z",
                            availableAt="2024-05-15T12:07:00Z")
    timeline = symbol_timeline(
        with_assignments(G100, G200R1, back_again, G400), "SYN-LST-001", AUG
    )
    assert timeline["reusedSymbols"] == ["ALP"]
    assert timeline["symbols"] == ["ALP", "NXT"]


# --------------------------------------------------------------------------------------- #
# join_audit
# --------------------------------------------------------------------------------------- #

ROWS = [
    {"symbol": "ALP", "venueMic": "XNAS", "at": "2021-06-01T14:30:00Z"},
    {"symbol": "ALP", "venueMic": "XNAS", "at": "2026-06-01T14:30:00Z"},
    {"symbol": "NXT", "venueMic": "XNAS", "at": "2024-07-01T15:00:00Z"},
    {"symbol": "ALP", "venueMic": "XNAS", "at": "2025-06-01T14:30:00Z"},
]


def test_a_present_day_symbol_table_misattributes_the_old_rows():
    """The 2021 rows belong to issuer 001. Joined on today's table they land on issuer 002."""

    audit = join_audit(payload(), ROWS, LATE)
    assert audit["misattributedRows"] == [0]
    row = audit["rows"][0]
    assert row["issuerId"] == "SYN-ISS-001"
    assert row["naiveIssuerId"] == "SYN-ISS-002"
    assert row["agreesWithNaiveJoin"] is False


def test_rows_from_the_current_owner_join_correctly():
    row = join_audit(payload(), ROWS, LATE)["rows"][1]
    assert row["issuerId"] == row["naiveIssuerId"] == "SYN-ISS-002"
    assert row["agreesWithNaiveJoin"] is True


def test_a_symbol_that_no_longer_exists_is_silently_dropped():
    """NXT had a real owner in 2024 and no owner today. An inner join just loses the row."""

    audit = join_audit(payload(), ROWS, LATE)
    assert audit["naiveDroppedRows"] == [2]
    row = audit["rows"][2]
    assert row["status"] == "resolved"
    assert row["naiveStatus"] == "unmapped"


def test_a_row_from_the_dormant_window_is_silently_invented():
    """Nobody held ALP in mid-2025, and the naive join hands it an owner anyway."""

    audit = join_audit(payload(), ROWS, LATE)
    assert audit["naiveInventedRows"] == [3]
    row = audit["rows"][3]
    assert row["status"] == "unmapped"
    assert row["naiveIssuerId"] == "SYN-ISS-002"


def test_the_three_failure_modes_are_counted_separately():
    """Wrong, lost and invented are three different repairs, so they are three counts."""

    audit = join_audit(payload(), ROWS, LATE)
    assert audit["misattributedCount"] == 1
    assert audit["naiveDroppedCount"] == 1
    assert audit["naiveInventedCount"] == 1
    assert audit["ok"] is False


def test_a_join_at_the_right_instant_is_clean():
    """Point the naive join at 2021 and the 2021 row is fine — it is the vintage that bites."""

    audit = join_audit(payload(), [ROWS[0]], LATE, "2021-06-01T14:30:00Z")
    assert audit["ok"] is True
    assert audit["misattributedCount"] == 0
    assert audit["joinAt"] == "2021-06-01T14:30:00Z"


def test_join_at_defaults_to_the_knowledge_instant():
    audit = join_audit(payload(), [ROWS[0]], LATE)
    assert audit["joinAt"] == LATE
    assert audit["asOf"] == LATE


def test_an_empty_file_is_trivially_clean():
    audit = join_audit(payload(), [], LATE)
    assert audit["rowCount"] == 0
    assert audit["ok"] is True


def test_rows_must_be_a_list():
    with pytest.raises(TypeError, match="rows must be a list"):
        join_audit(payload(), {}, LATE)


def test_a_row_must_be_an_object():
    with pytest.raises(TypeError, match=r"rows\[0\] must be an object"):
        join_audit(payload(), ["ALP"], LATE)


def test_a_row_needs_a_symbol_and_a_venue():
    with pytest.raises(TypeError, match=r"rows\[0\].symbol"):
        join_audit(payload(), [{"venueMic": "XNAS", "at": AUG}], LATE)
    with pytest.raises(TypeError, match=r"rows\[0\].venueMic"):
        join_audit(payload(), [{"symbol": "ALP", "at": AUG}], LATE)


def test_a_row_needs_a_well_formed_instant():
    with pytest.raises(TypeError, match=r"rows\[0\].at"):
        join_audit(payload(), [{"symbol": "ALP", "venueMic": "XNAS", "at": "2021-06-01"}], LATE)


def test_the_audit_reports_which_rows_resolved():
    audit = join_audit(payload(), ROWS, LATE)
    assert audit["rowCount"] == 4
    assert audit["resolvedCount"] == 3
    assert audit["unresolvedCount"] == 1


# --------------------------------------------------------------------------------------- #
# verify_master
# --------------------------------------------------------------------------------------- #

def test_the_fixture_master_is_structurally_sound():
    report = verify_master(payload(), LATE)
    assert report["ok"] is True
    assert report["overlaps"] == []
    assert report["gaps"] == []


def test_it_counts_listings_and_assignments_in_force():
    report = verify_master(payload(), LATE)
    assert report["listingsExamined"] == 3
    assert report["assignmentsInForce"] == 5


def test_a_late_publication_is_found_even_though_nothing_is_malformed():
    """The correction took effect in June and could not be read until December."""

    report = verify_master(payload(), LATE)
    assert report["latePublications"] == [{
        "assignmentId": "SYN-ASG-200",
        "revision": 2,
        "listingId": "SYN-LST-001",
        "symbol": "NXT",
        "effectiveAt": "2024-06-10T13:30:00Z",
        "availableAt": "2024-12-20T16:10:00Z",
    }]


def test_a_retroactive_change_is_found():
    """The symbol changed before anybody was told, and no care at read time repairs that."""

    retro = assignment(G300, effectiveAt="2024-12-01T00:00:00Z")
    report = verify_master(
        with_assignments(G100, G200R1, G200R2, retro, G400), AFTER_ALL
    )
    assert [row["assignmentId"] for row in report["retroactiveChanges"]] == ["SYN-ASG-300"]
    assert report["retroactiveChanges"][0]["effectiveAt"] == "2024-12-01T00:00:00Z"
    assert report["retroactiveChanges"][0]["announcedAt"] == "2024-12-18T13:00:00Z"


def test_an_overlap_fails_the_audit():
    overlapping = assignment(G300, effectiveAt="2024-09-01T00:00:00Z",
                             announcedAt="2024-05-15T12:00:00Z",
                             availableAt="2024-05-15T12:07:00Z")
    report = verify_master(with_assignments(G100, G200R1, overlapping, G400), AUG)
    assert report["ok"] is False
    assert report["overlaps"] == [{
        "listingId": "SYN-LST-001",
        "assignmentIds": ["SYN-ASG-200", "SYN-ASG-300"],
        "symbols": ["NXT", "NVA"],
        "from": "2024-09-01T00:00:00Z",
        "to": "2025-01-10T14:30:00Z",
    }]


def test_a_gap_is_reported_without_failing_the_audit():
    """A suspended line has no symbol. That is a fact, not a fault."""

    later = assignment(G300, effectiveAt="2025-03-01T00:00:00Z")
    report = verify_master(
        with_assignments(G100, G200R1, G200R2, later, G400), AFTER_ALL
    )
    assert report["ok"] is True
    assert report["gaps"] == [{
        "listingId": "SYN-LST-001",
        "from": "2025-01-15T14:30:00Z",
        "to": "2025-03-01T00:00:00Z",
        "afterAssignmentId": "SYN-ASG-200",
        "beforeAssignmentId": "SYN-ASG-300",
    }]


def test_a_listing_with_no_symbol_at_all_is_named():
    report = verify_master(payload(), AUG)
    assert report["listingsWithoutSymbol"] == ["SYN-LST-099"]


def test_a_simultaneous_collision_fails_the_audit():
    clash = assignment(G900, effectiveAt="2021-01-01T00:00:00Z",
                       announcedAt="2020-12-01T00:00:00Z",
                       availableAt="2020-12-01T00:00:00Z")
    report = verify_master(with_assignments(G100, G400, clash), LATE)
    assert report["ok"] is False
    assert report["simultaneousSymbolCollisions"][0]["symbol"] == "ALP"
    assert report["simultaneousSymbolCollisions"][0]["venueMic"] == "XNAS"


def test_the_audit_surfaces_cross_issuer_reuse_without_failing():
    report = verify_master(payload(), LATE)
    assert report["crossIssuerReuseCount"] == 1
    assert report["ok"] is True


# --------------------------------------------------------------------------------------- #
# Every surface validates the same master the same way
# --------------------------------------------------------------------------------------- #

@pytest.mark.parametrize("call", [
    lambda data: symbol_reuse_scan(data, AUG),
    lambda data: symbol_timeline(data, "SYN-LST-001", AUG),
    lambda data: join_audit(data, [], AUG),
    lambda data: verify_master(data, AUG),
])
def test_every_surface_refuses_a_broken_revision_chain(call):
    with pytest.raises(ValueError, match="revisions must be contiguous from 1"):
        call(with_assignments(G100, G200R2, G400))


@pytest.mark.parametrize("call", [
    lambda data: symbol_reuse_scan(data, AUG),
    lambda data: symbol_timeline(data, "SYN-LST-001", AUG),
    lambda data: join_audit(data, [], AUG),
    lambda data: verify_master(data, AUG),
])
def test_every_surface_refuses_a_dangling_reference(call):
    with pytest.raises(ValueError, match="unknown listing"):
        call(with_assignments(assignment(G100, listingId="SYN-LST-777")))


@pytest.mark.parametrize("call", [
    lambda data: symbol_reuse_scan(data),
    lambda data: symbol_timeline(data, "SYN-LST-001"),
    lambda data: join_audit(data, []),
    lambda data: verify_master(data),
])
def test_every_surface_falls_back_to_the_query_knowledge_instant(call):
    assert call(payload())["asOf"] == AUG


@pytest.mark.parametrize("call", [
    lambda data: symbol_reuse_scan(data),
    lambda data: symbol_timeline(data, "SYN-LST-001"),
    lambda data: join_audit(data, []),
    lambda data: verify_master(data),
])
def test_every_surface_needs_a_knowledge_instant_from_somewhere(call):
    data = payload()
    data.pop("query")
    with pytest.raises(TypeError, match="as_of is required"):
        call(data)
