/** The four analysis surfaces — what one resolution cannot tell you about a symbol. */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  AFTER_ALL, AFTER_FIX, AUG, G100, G200R1, G200R2, G300, G400, G900, LATE,
  assignment, payload, withAssignments,
} from "./fixtures.ts";
import {
  ResolutionError,
  joinAudit,
  symbolReuseScan,
  symbolTimeline,
  verifyMaster,
} from "../src/index.ts";

// ---------------------------------------------------------------------------------------- //
describe("symbolReuseScan", () => {
  it("sees no reuse before the symbol is reissued", () => {
    const scan = symbolReuseScan(payload());
    assert.equal(scan.asOf, AUG);
    assert.equal(scan.reusedSymbolCount, 0);
    assert.deepEqual(scan.reused, []);
  });

  it("finds the reissued symbol once it is published", () => {
    // ALP@XNAS belonged to one company until 2024 and another from 2026.
    const scan = symbolReuseScan(payload(), LATE);
    assert.equal(scan.reusedSymbolCount, 1);
    const entry = scan.reused[0]!;
    assert.equal(entry.symbol, "ALP");
    assert.equal(entry.venueMic, "XNAS");
    assert.equal(entry.listingCount, 2);
    assert.deepEqual(entry.issuerIds, ["SYN-ISS-001", "SYN-ISS-002"]);
  });

  it("flags the cross-issuer case", () => {
    const scan = symbolReuseScan(payload(), LATE);
    assert.equal(scan.reused[0]!.crossesIssuers, true);
    assert.equal(scan.crossIssuerReuseCount, 1);
  });

  it("carries each owner's interval and issuer", () => {
    const owners = symbolReuseScan(payload(), LATE).reused[0]!.owners;
    assert.deepEqual(owners.map((owner) => owner.listingId), ["SYN-LST-001", "SYN-LST-099"]);
    assert.equal(owners[0]!.to, "2024-06-10T13:30:00Z");
    assert.equal(owners[1]!.from, "2026-03-02T14:30:00Z");
    assert.equal(owners[1]!.to, null);
  });

  it("does not call sequential reuse a collision", () => {
    // Reuse is normal. Two live holders at once is not.
    const scan = symbolReuseScan(payload(), LATE);
    assert.deepEqual(scan.reused[0]!.simultaneous, []);
    assert.equal(scan.simultaneousCollisionCount, 0);
    assert.equal(scan.ok, true);
  });

  it("calls two live holders of one symbol a collision", () => {
    const clash = assignment(G900, {
      effectiveAt: "2021-01-01T00:00:00Z",
      announcedAt: "2020-12-01T00:00:00Z", availableAt: "2020-12-01T00:00:00Z",
    });
    const scan = symbolReuseScan(withAssignments(G100, G400, clash), LATE);
    assert.equal(scan.simultaneousCollisionCount, 1);
    assert.equal(scan.ok, false);
    const window = scan.reused[0]!.simultaneous[0]!;
    assert.equal(window.from, "2021-01-01T00:00:00Z");
    assert.equal(window.to, "2024-06-10T13:30:00Z");
    assert.deepEqual(window.listingIds, ["SYN-LST-001", "SYN-LST-099"]);
  });

  it("does not call the same symbol at two venues reuse", () => {
    // XNAS and XLON rent their letters out independently; they never collide.
    const alsoLondon = assignment(G900, {
      listingId: "SYN-LST-002", assignmentId: "SYN-ASG-901",
      effectiveAt: "2021-01-01T00:00:00Z",
      announcedAt: "2020-12-01T00:00:00Z", availableAt: "2020-12-01T00:00:00Z",
    });
    assert.equal(symbolReuseScan(withAssignments(G100, alsoLondon), LATE).reusedSymbolCount, 0);
  });

  it("does not flag a move between listings of one issuer", () => {
    // Housekeeping, not a change of meaning — reported without the issuer flag.
    const data = withAssignments(
      G100, assignment(G900, { listingId: "SYN-LST-003", assignmentId: "SYN-ASG-902" }),
    );
    data.listings = [...data.listings, {
      listingId: "SYN-LST-003", instrumentId: "SYN-INS-001",
      venueMic: "XNAS", currency: "USD",
    }];
    const scan = symbolReuseScan(data, LATE);
    assert.equal(scan.reusedSymbolCount, 1);
    assert.equal(scan.reused[0]!.crossesIssuers, false);
    assert.equal(scan.crossIssuerReuseCount, 0);
  });

  it("counts every symbol it looked at", () => {
    assert.equal(symbolReuseScan(payload(), LATE).symbolsExamined, 4);
  });
});

// ---------------------------------------------------------------------------------------- //
describe("symbolTimeline", () => {
  it("reads as a series of join keys", () => {
    const timeline = symbolTimeline(payload(), "SYN-LST-001");
    assert.deepEqual(timeline.segments.map((row) => row.symbol), ["ALP", "NXT"]);
    assert.equal(timeline.segments[0]!.from, "2020-01-02T14:30:00Z");
    assert.equal(timeline.segments[0]!.to, "2024-06-10T13:30:00Z");
  });

  it("carries the listing context", () => {
    const timeline = symbolTimeline(payload(), "SYN-LST-001");
    assert.equal(timeline.issuerId, "SYN-ISS-001");
    assert.equal(timeline.venueMic, "XNAS");
    assert.equal(timeline.currency, "USD");
  });

  it("changes shape with the knowledge clock", () => {
    // The correction extends a window that an August reader saw ending five days early.
    const august = symbolTimeline(payload(), "SYN-LST-001", AUG);
    const december = symbolTimeline(payload(), "SYN-LST-001", AFTER_FIX);
    assert.equal(august.coversTo, "2025-01-10T14:30:00Z");
    assert.equal(december.coversTo, "2025-01-15T14:30:00Z");
    assert.equal(august.segmentCount, 2);
    assert.equal(december.segmentCount, 2);
  });

  it("opens up when the successor appears", () => {
    const timeline = symbolTimeline(payload(), "SYN-LST-001", AFTER_ALL);
    assert.deepEqual(timeline.segments.map((row) => row.symbol), ["ALP", "NXT", "NVA"]);
    assert.equal(timeline.openEnded, true);
    assert.equal(timeline.coversTo, null);
  });

  it("shows no gap, because the record was fixed first", () => {
    // Two minutes apart, in the right order, so no consumer ever saw it.
    assert.equal(symbolTimeline(payload(), "SYN-LST-001", AFTER_FIX).gapCount, 0);
    assert.equal(symbolTimeline(payload(), "SYN-LST-001", AFTER_ALL).gapCount, 0);
  });

  it("reports a gap on the segment that precedes it", () => {
    const timeline = symbolTimeline(withAssignments(
      G100, G200R1, G200R2, assignment(G300, { effectiveAt: "2025-03-01T00:00:00Z" }), G400,
    ), "SYN-LST-001", AFTER_ALL);
    assert.equal(timeline.gapCount, 1);
    assert.equal(timeline.segments[1]!.gapAfter, true);
    assert.equal(timeline.segments[0]!.gapAfter, false);
    assert.deepEqual(timeline.gaps, [
      { from: "2025-01-15T14:30:00Z", to: "2025-03-01T00:00:00Z" },
    ]);
  });

  it("renders a broken listing rather than refusing it", () => {
    // A timeline that will not draw a broken history is no help in repairing one.
    const overlapping = assignment(G300, {
      effectiveAt: "2024-09-01T00:00:00Z",
      announcedAt: "2024-05-15T12:00:00Z", availableAt: "2024-05-15T12:07:00Z",
    });
    const timeline = symbolTimeline(
      withAssignments(G100, G200R1, overlapping, G400), "SYN-LST-001", AUG,
    );
    assert.equal(timeline.segmentCount, 3);
    assert.deepEqual(timeline.overlaps, [{
      assignmentIds: ["SYN-ASG-200", "SYN-ASG-300"],
      from: "2024-09-01T00:00:00Z",
      to: "2025-01-10T14:30:00Z",
    }]);
  });

  it("still returns a timeline for a listing with nothing visible yet", () => {
    const timeline = symbolTimeline(payload(), "SYN-LST-099", AUG);
    assert.deepEqual(timeline.segments, []);
    assert.equal(timeline.coversFrom, null);
    assert.equal(timeline.openEnded, false);
  });

  it("reports an unknown listing as a resolution error", () => {
    assert.throws(() => symbolTimeline(payload(), "SYN-LST-777"), ResolutionError);
  });

  it("refuses an empty listing id", () => {
    assert.throws(
      () => symbolTimeline(payload(), "  "), /listing_id must be a non-empty string/,
    );
  });

  it("flags a symbol the listing reuses", () => {
    const backAgain = assignment(G300, {
      symbol: "ALP", assignmentId: "SYN-ASG-350",
      effectiveAt: "2025-01-10T14:30:00Z",
      announcedAt: "2024-05-15T12:00:00Z", availableAt: "2024-05-15T12:07:00Z",
    });
    const timeline = symbolTimeline(
      withAssignments(G100, G200R1, backAgain, G400), "SYN-LST-001", AUG,
    );
    assert.deepEqual(timeline.reusedSymbols, ["ALP"]);
    assert.deepEqual(timeline.symbols, ["ALP", "NXT"]);
  });
});

// ---------------------------------------------------------------------------------------- //
const ROWS = [
  { symbol: "ALP", venueMic: "XNAS", at: "2021-06-01T14:30:00Z" },
  { symbol: "ALP", venueMic: "XNAS", at: "2026-06-01T14:30:00Z" },
  { symbol: "NXT", venueMic: "XNAS", at: "2024-07-01T15:00:00Z" },
  { symbol: "ALP", venueMic: "XNAS", at: "2025-06-01T14:30:00Z" },
];

describe("joinAudit", () => {
  it("misattributes the old rows to today's owner", () => {
    // The 2021 rows belong to issuer 001. Joined on today's table they land on issuer 002.
    const audit = joinAudit(payload(), ROWS, LATE);
    assert.deepEqual(audit.misattributedRows, [0]);
    const row = audit.rows[0]!;
    assert.equal(row.issuerId, "SYN-ISS-001");
    assert.equal(row.naiveIssuerId, "SYN-ISS-002");
    assert.equal(row.agreesWithNaiveJoin, false);
  });

  it("joins rows from the current owner correctly", () => {
    const row = joinAudit(payload(), ROWS, LATE).rows[1]!;
    assert.equal(row.issuerId, "SYN-ISS-002");
    assert.equal(row.naiveIssuerId, "SYN-ISS-002");
    assert.equal(row.agreesWithNaiveJoin, true);
  });

  it("silently drops a symbol that no longer exists", () => {
    // NXT had a real owner in 2024 and none today. An inner join just loses the row.
    const audit = joinAudit(payload(), ROWS, LATE);
    assert.deepEqual(audit.naiveDroppedRows, [2]);
    assert.equal(audit.rows[2]!.status, "resolved");
    assert.equal(audit.rows[2]!.naiveStatus, "unmapped");
  });

  it("silently invents an owner for the dormant window", () => {
    // Nobody held ALP in mid-2025, and the naive join hands it an owner anyway.
    const audit = joinAudit(payload(), ROWS, LATE);
    assert.deepEqual(audit.naiveInventedRows, [3]);
    assert.equal(audit.rows[3]!.status, "unmapped");
    assert.equal(audit.rows[3]!.naiveIssuerId, "SYN-ISS-002");
  });

  it("counts the three failure modes separately", () => {
    // Wrong, lost and invented are three different repairs, so they are three counts.
    const audit = joinAudit(payload(), ROWS, LATE);
    assert.equal(audit.misattributedCount, 1);
    assert.equal(audit.naiveDroppedCount, 1);
    assert.equal(audit.naiveInventedCount, 1);
    assert.equal(audit.ok, false);
  });

  it("is clean when the join is aimed at the right instant", () => {
    const audit = joinAudit(payload(), [ROWS[0]!], LATE, "2021-06-01T14:30:00Z");
    assert.equal(audit.ok, true);
    assert.equal(audit.misattributedCount, 0);
    assert.equal(audit.joinAt, "2021-06-01T14:30:00Z");
  });

  it("defaults joinAt to the knowledge instant", () => {
    const audit = joinAudit(payload(), [ROWS[0]!], LATE);
    assert.equal(audit.joinAt, LATE);
    assert.equal(audit.asOf, LATE);
  });

  it("treats an empty file as clean", () => {
    const audit = joinAudit(payload(), [], LATE);
    assert.equal(audit.rowCount, 0);
    assert.equal(audit.ok, true);
  });

  it("requires a list of rows", () => {
    assert.throws(() => joinAudit(payload(), {}, LATE), /rows must be a list/);
  });

  it("requires each row to be an object", () => {
    assert.throws(() => joinAudit(payload(), ["ALP"], LATE), /rows\[0\] must be an object/);
  });

  it("requires a symbol and a venue on each row", () => {
    assert.throws(
      () => joinAudit(payload(), [{ venueMic: "XNAS", at: AUG }], LATE), /rows\[0\].symbol/,
    );
    assert.throws(
      () => joinAudit(payload(), [{ symbol: "ALP", at: AUG }], LATE), /rows\[0\].venueMic/,
    );
  });

  it("requires a well-formed instant on each row", () => {
    assert.throws(
      () => joinAudit(payload(), [{ symbol: "ALP", venueMic: "XNAS", at: "2021-06-01" }], LATE),
      /rows\[0\].at/,
    );
  });

  it("reports which rows resolved", () => {
    const audit = joinAudit(payload(), ROWS, LATE);
    assert.equal(audit.rowCount, 4);
    assert.equal(audit.resolvedCount, 3);
    assert.equal(audit.unresolvedCount, 1);
  });
});

// ---------------------------------------------------------------------------------------- //
describe("verifyMaster", () => {
  it("finds the fixture master structurally sound", () => {
    const report = verifyMaster(payload(), LATE);
    assert.equal(report.ok, true);
    assert.deepEqual(report.overlaps, []);
    assert.deepEqual(report.gaps, []);
  });

  it("counts listings and assignments in force", () => {
    const report = verifyMaster(payload(), LATE);
    assert.equal(report.listingsExamined, 3);
    assert.equal(report.assignmentsInForce, 5);
  });

  it("finds a late publication even though nothing is malformed", () => {
    // The correction took effect in June and could not be read until December.
    assert.deepEqual(verifyMaster(payload(), LATE).latePublications, [{
      assignmentId: "SYN-ASG-200",
      revision: 2,
      listingId: "SYN-LST-001",
      symbol: "NXT",
      effectiveAt: "2024-06-10T13:30:00Z",
      availableAt: "2024-12-20T16:10:00Z",
    }]);
  });

  it("finds a retroactive change", () => {
    // The symbol changed before anybody was told, and no care at read time repairs that.
    const report = verifyMaster(withAssignments(
      G100, G200R1, G200R2, assignment(G300, { effectiveAt: "2024-12-01T00:00:00Z" }), G400,
    ), AFTER_ALL);
    assert.deepEqual(report.retroactiveChanges.map((row) => row.assignmentId), ["SYN-ASG-300"]);
    assert.equal(report.retroactiveChanges[0]!.effectiveAt, "2024-12-01T00:00:00Z");
    assert.equal(report.retroactiveChanges[0]!.announcedAt, "2024-12-18T13:00:00Z");
  });

  it("fails the audit on an overlap", () => {
    const overlapping = assignment(G300, {
      effectiveAt: "2024-09-01T00:00:00Z",
      announcedAt: "2024-05-15T12:00:00Z", availableAt: "2024-05-15T12:07:00Z",
    });
    const report = verifyMaster(withAssignments(G100, G200R1, overlapping, G400), AUG);
    assert.equal(report.ok, false);
    assert.deepEqual(report.overlaps, [{
      listingId: "SYN-LST-001",
      assignmentIds: ["SYN-ASG-200", "SYN-ASG-300"],
      symbols: ["NXT", "NVA"],
      from: "2024-09-01T00:00:00Z",
      to: "2025-01-10T14:30:00Z",
    }]);
  });

  it("reports a gap without failing the audit", () => {
    // A suspended line has no symbol. That is a fact, not a fault.
    const report = verifyMaster(withAssignments(
      G100, G200R1, G200R2, assignment(G300, { effectiveAt: "2025-03-01T00:00:00Z" }), G400,
    ), AFTER_ALL);
    assert.equal(report.ok, true);
    assert.deepEqual(report.gaps, [{
      listingId: "SYN-LST-001",
      from: "2025-01-15T14:30:00Z",
      to: "2025-03-01T00:00:00Z",
      afterAssignmentId: "SYN-ASG-200",
      beforeAssignmentId: "SYN-ASG-300",
    }]);
  });

  it("names a listing with no symbol at all", () => {
    assert.deepEqual(verifyMaster(payload(), AUG).listingsWithoutSymbol, ["SYN-LST-099"]);
  });

  it("fails the audit on a simultaneous collision", () => {
    const clash = assignment(G900, {
      effectiveAt: "2021-01-01T00:00:00Z",
      announcedAt: "2020-12-01T00:00:00Z", availableAt: "2020-12-01T00:00:00Z",
    });
    const report = verifyMaster(withAssignments(G100, G400, clash), LATE);
    assert.equal(report.ok, false);
    assert.equal(report.simultaneousSymbolCollisions[0]!.symbol, "ALP");
    assert.equal(report.simultaneousSymbolCollisions[0]!.venueMic, "XNAS");
  });

  it("surfaces cross-issuer reuse without failing", () => {
    const report = verifyMaster(payload(), LATE);
    assert.equal(report.crossIssuerReuseCount, 1);
    assert.equal(report.ok, true);
  });
});

// ---------------------------------------------------------------------------------------- //
describe("every surface validates the same master the same way", () => {
  const surfaces: [string, (data: any) => unknown][] = [
    ["symbolReuseScan", (data) => symbolReuseScan(data, AUG)],
    ["symbolTimeline", (data) => symbolTimeline(data, "SYN-LST-001", AUG)],
    ["joinAudit", (data) => joinAudit(data, [], AUG)],
    ["verifyMaster", (data) => verifyMaster(data, AUG)],
  ];
  const defaults: [string, (data: any) => { asOf: string }][] = [
    ["symbolReuseScan", (data) => symbolReuseScan(data)],
    ["symbolTimeline", (data) => symbolTimeline(data, "SYN-LST-001")],
    ["joinAudit", (data) => joinAudit(data, [])],
    ["verifyMaster", (data) => verifyMaster(data)],
  ];

  for (const [name, call] of surfaces) {
    it(`${name} refuses a broken revision chain`, () => {
      assert.throws(
        () => call(withAssignments(G100, G200R2, G400)),
        /revisions must be contiguous from 1/,
      );
    });

    it(`${name} refuses a dangling reference`, () => {
      assert.throws(
        () => call(withAssignments(assignment(G100, { listingId: "SYN-LST-777" }))),
        /unknown listing/,
      );
    });
  }

  for (const [name, call] of defaults) {
    it(`${name} falls back to the query's knowledge instant`, () => {
      assert.equal(call(payload()).asOf, AUG);
    });

    it(`${name} needs a knowledge instant from somewhere`, () => {
      const data = payload();
      delete data.query;
      assert.throws(() => call(data), /as_of is required/);
    });
  }
});
