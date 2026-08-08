/** Core resolution: a symbol is an attribute of a listing over an interval. */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  AFTER_ALL, AFTER_FIX, AUG, BASE, EXPECTED,
  G100, G200R1, G200R2, G300, G400, LATE, TOPIC_ID,
  assignment, payload, query, reverse, run, withAssignments,
} from "./fixtures.ts";
import {
  CHANGE_KINDS,
  DIRECTIONS,
  ResolutionError,
  buildChain,
  calculate,
  formatInstant,
  normalizeEntities,
  parseInstant,
  prepare,
  resolveTickerChain,
  visibleAssignments,
} from "../src/index.ts";

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

// ---------------------------------------------------------------------------------------- //
describe("the published fixture", () => {
  it("matches the catalog topic id", () => {
    assert.equal(TOPIC_ID, "D02-F03-A02");
  });

  it("reproduces exactly", () => {
    assert.deepEqual(run(), EXPECTED);
  });

  it("keeps the published key order", () => {
    assert.deepEqual(Object.keys(run() as object), Object.keys(EXPECTED as object));
  });

  it("exposes calculate as resolveTickerChain", () => {
    assert.equal(calculate, resolveTickerChain);
  });

  it("carries the whole hierarchy", () => {
    // Ticker → listing → instrument → issuer. Three hops, every one load-bearing.
    const result = run();
    assert.equal(result.symbol, "NXT");
    assert.equal(result.listingId, "SYN-LST-001");
    assert.equal(result.instrumentId, "SYN-INS-001");
    assert.equal(result.issuerId, "SYN-ISS-001");
    assert.equal(result.shareClassId, "SYN-CLS-A");
    assert.equal(result.venueMic, "XNAS");
    assert.equal(result.currency, "USD");
  });

  it("cites the record it used", () => {
    const result = run();
    assert.equal(result.assignmentId, "SYN-ASG-200");
    assert.equal(result.revision, 1);
    assert.equal(result.sourceId, "SYN-SRC-XNAS-200-R1");
    assert.equal(result.changeKind, "administrative");
  });
});

// ---------------------------------------------------------------------------------------- //
describe("two clocks", () => {
  it("selects the corrected revision at a later knowledge instant", () => {
    const early = run();
    const late = run(query({ asOf: AFTER_FIX }));
    assert.equal(early.revision, 1);
    assert.equal(early.validTo, "2025-01-10T14:30:00Z");
    assert.equal(late.revision, 2);
    assert.equal(late.validTo, "2025-01-15T14:30:00Z");
    assert.equal(early.symbol, "NXT");
    assert.equal(late.symbol, "NXT");
  });

  it("turns an unanswerable question into an answer", () => {
    // 12 January is outside revision 1's window and inside revision 2's. No market event
    // happened; a record was corrected, and an instant that had no symbol acquired one.
    assert.throws(
      () => run(query({ queryAt: "2025-01-12T00:00:00Z", asOf: AUG })),
      /no visible symbol assignment/,
    );
    assert.equal(
      run(query({ queryAt: "2025-01-12T00:00:00Z", asOf: AFTER_FIX })).symbol, "NXT",
    );
  });

  it("hides an unpublished record however old its content", () => {
    assert.equal(G200R2.announcedAt, "2024-05-15T12:00:00Z");
    assert.equal(G200R2.availableAt, "2024-12-20T16:10:00Z");
    assert.equal(run(query({ asOf: "2024-12-20T16:09:59Z" })).revision, 1);
    assert.equal(run(query({ asOf: "2024-12-20T16:10:00Z" })).revision, 2);
  });

  it("shows the venue fixing the record before the successor went live", () => {
    assert.throws(() => run(query({ queryAt: "2025-02-01T00:00:00Z", asOf: AFTER_FIX })));
    assert.equal(
      run(query({ queryAt: "2025-02-01T00:00:00Z", asOf: AFTER_ALL })).symbol, "NVA",
    );
  });

  it("treats effective intervals as half-open", () => {
    assert.equal(run(query({ queryAt: "2024-06-10T13:29:59Z" })).symbol, "ALP");
    assert.equal(run(query({ queryAt: "2024-06-10T13:30:00Z" })).symbol, "NXT");
  });

  it("treats effective intervals as closed on the left", () => {
    assert.equal(run(query({ queryAt: "2020-01-02T14:30:00Z" })).symbol, "ALP");
    assert.throws(() => run(query({ queryAt: "2020-01-02T14:29:59Z" })), ResolutionError);
  });

  it("never expires an open-ended assignment", () => {
    assert.equal(
      run(query({ queryAt: "2099-01-01T00:00:00Z", asOf: AFTER_ALL })).symbol, "NVA",
    );
  });

  it("resolves nothing before the first publication", () => {
    assert.throws(
      () => run(query({ asOf: "2019-01-01T00:00:00Z" })), /no visible symbol assignment/,
    );
  });
});

// ---------------------------------------------------------------------------------------- //
describe("the symbol is not the identity", () => {
  it("names a different company five years later", () => {
    // ALP on XNAS is issuer 001 in 2021 and issuer 002 in 2026. This is the whole topic.
    const early = calculate(reverse({
      symbol: "ALP", venueMic: "XNAS", queryAt: "2021-06-01T14:30:00Z", asOf: LATE,
    }));
    const later = calculate(reverse({
      symbol: "ALP", venueMic: "XNAS", queryAt: "2026-06-01T14:30:00Z", asOf: LATE,
    }));
    assert.equal(early.issuerId, "SYN-ISS-001");
    assert.equal(later.issuerId, "SYN-ISS-002");
    assert.equal(early.symbol, later.symbol);
  });

  it("belongs to nobody between the two owners", () => {
    assert.throws(() => calculate(reverse({
      symbol: "ALP", venueMic: "XNAS", queryAt: "2025-06-01T00:00:00Z", asOf: LATE,
    })), /no visible symbol assignment/);
  });

  it("means something else at another venue", () => {
    const london = calculate(reverse({
      symbol: "ALP.L", venueMic: "XLON", queryAt: "2021-06-01T00:00:00Z", asOf: AUG,
    }));
    assert.equal(london.listingId, "SYN-LST-002");
    assert.equal(london.currency, "GBP");
    assert.throws(() => calculate(reverse({
      symbol: "ALP", venueMic: "XLON", queryAt: "2021-06-01T00:00:00Z", asOf: AUG,
    })), ResolutionError);
  });

  it("lets one instrument wear two symbols on the same day", () => {
    const us = run(query({ queryAt: "2024-07-01T15:00:00Z" }));
    const uk = calculate(reverse({
      symbol: "ALP.L", venueMic: "XLON", queryAt: "2024-07-01T15:00:00Z", asOf: AUG,
    }));
    assert.equal(us.instrumentId, "SYN-INS-001");
    assert.equal(uk.instrumentId, "SYN-INS-001");
    assert.notEqual(us.symbol, uk.symbol);
  });

  it("requires a venue for a reverse lookup", () => {
    assert.throws(() => calculate(reverse({ venueMic: null })), /query.venueMic/);
  });

  it("refuses a malformed MIC", () => {
    assert.throws(() => calculate(reverse({ venueMic: "NAS" })), /four-character MIC/);
  });

  it("agrees in both directions", () => {
    const forward = run();
    const backward = calculate(reverse());
    for (const field of ["symbol", "listingId", "instrumentId", "issuerId", "assignmentId"] as const) {
      assert.equal(forward[field], backward[field]);
    }
    assert.notEqual(forward.direction, backward.direction);
  });

  it("refuses an unsupported direction", () => {
    assert.throws(
      () => run(query({ direction: "listing_to_issuer" })), /query.direction is unsupported/,
    );
  });

  it("supports the two useful directions", () => {
    assert.deepEqual([...DIRECTIONS].sort(), ["listing_to_symbol", "symbol_to_listing"]);
  });

  it("reports an unknown listing as a resolution error", () => {
    assert.throws(() => run(query({ listingId: "SYN-LST-777" })), /unknown listing/);
  });
});

// ---------------------------------------------------------------------------------------- //
describe("the chain", () => {
  it("reports history, not just the answer", () => {
    const chain = run().chain;
    assert.deepEqual(chain.map((row) => row.symbol), ["ALP", "NXT"]);
    assert.equal(chain[0]!.validTo, chain[1]!.effectiveAt);
  });

  it("grows as records become available", () => {
    assert.equal(run().chain.length, 2);
    assert.equal(run(query({ asOf: AFTER_ALL })).chain.length, 3);
  });

  it("only covers the resolved listing", () => {
    assert.ok(run().chain.every((row) => row.assignmentId !== "SYN-ASG-400"));
  });

  it("counts what was visible", () => {
    const diagnostics = run().diagnostics;
    assert.equal(diagnostics.visibleAssignmentCount, 3);
    assert.equal(diagnostics.chainSegmentCount, 2);
    assert.equal(diagnostics.gapCount, 0);
    assert.deepEqual(diagnostics.reusedSymbolsWithinListing, []);
  });

  it("reports a gap rather than throwing", () => {
    // A suspended line has no symbol. That is a fact, not a fault.
    const data = withAssignments(
      G100, G200R1, G200R2, assignment(G300, { effectiveAt: "2025-03-01T00:00:00Z" }), G400,
    );
    data.query = { ...data.query, asOf: AFTER_ALL };
    const diagnostics = calculate(data).diagnostics;
    assert.equal(diagnostics.gapCount, 1);
    assert.deepEqual(diagnostics.gaps, [
      { from: "2025-01-15T14:30:00Z", to: "2025-03-01T00:00:00Z" },
    ]);
  });

  it("throws on overlapping intervals rather than picking", () => {
    // The overlap starts after the queried instant, so the resolution itself succeeds and
    // the chain is what catches it: a query can land in a clean stretch of a broken listing.
    const overlapping = assignment(G300, {
      effectiveAt: "2024-09-01T00:00:00Z",
      announcedAt: "2024-05-15T12:00:00Z",
      availableAt: "2024-05-15T12:07:00Z",
    });
    assert.throws(
      () => calculate(withAssignments(G100, G200R1, overlapping, G400)),
      /effective intervals overlap/,
    );
  });

  it("reports a different failure when two assignments cover the queried instant", () => {
    const overlapping = assignment(G300, {
      effectiveAt: "2024-07-01T00:00:00Z",
      announcedAt: "2024-05-15T12:00:00Z",
      availableAt: "2024-05-15T12:07:00Z",
    });
    assert.throws(
      () => calculate(withAssignments(G100, G200R1, overlapping, G400)),
      /do not resolve uniquely/,
    );
  });

  it("flags a symbol the listing has reused", () => {
    const backAgain = assignment(G300, {
      symbol: "ALP", assignmentId: "SYN-ASG-350",
      effectiveAt: "2025-01-10T14:30:00Z",
      announcedAt: "2024-05-15T12:00:00Z", availableAt: "2024-05-15T12:07:00Z",
    });
    const result = calculate(withAssignments(G100, G200R1, backAgain, G400));
    assert.deepEqual(result.diagnostics.reusedSymbolsWithinListing, ["ALP"]);
  });

  it("is usable on its own", () => {
    const master = prepare(payload());
    const visible = visibleAssignments(master.assignments, parseInstant(AUG, "t"));
    const { chain, gaps, reusedSymbols } = buildChain(visible, "SYN-LST-001");
    assert.deepEqual(chain.map((row) => row.symbol), ["ALP", "NXT"]);
    assert.deepEqual(gaps, []);
    assert.deepEqual(reusedSymbols, []);
  });
});

// ---------------------------------------------------------------------------------------- //
describe("revision chains", () => {
  it("uses only the latest available revision", () => {
    const master = prepare(payload());
    const visible = visibleAssignments(master.assignments, parseInstant(AFTER_ALL, "t"));
    const row = visible.find((record) => record.assignmentId === "SYN-ASG-200")!;
    assert.equal(row.revision, 2);
  });

  it("hides the whole assignment when the latest revision is cancelled", () => {
    // It does not fall back to revision 1: the venue withdrew the assignment.
    const master = prepare(withAssignments(
      G100, G200R1, assignment(G200R2, { status: "cancelled" }), G400,
    ));
    const visible = visibleAssignments(master.assignments, parseInstant(AFTER_FIX, "t"));
    assert.ok(visible.every((row) => row.assignmentId !== "SYN-ASG-200"));
  });

  it("requires revisions contiguous from one", () => {
    assert.throws(
      () => calculate(withAssignments(G100, G200R2, G400)),
      /revisions must be contiguous from 1/,
    );
  });

  it("refuses a revision that moves the identity fields", () => {
    assert.throws(
      () => calculate(withAssignments(G100, G200R1, assignment(G200R2, { symbol: "OTHER" }), G400)),
      /changes immutable identity fields/,
    );
  });

  it("refuses a revision that moves its listing", () => {
    assert.throws(
      () => calculate(withAssignments(
        G100, G200R1, assignment(G200R2, { listingId: "SYN-LST-002" }), G400,
      )),
      /changes immutable identity fields/,
    );
  });

  it("requires availability to increase", () => {
    assert.throws(
      () => calculate(withAssignments(
        G100, G200R1, assignment(G200R2, { availableAt: G200R1.availableAt }), G400,
      )),
      /availability must increase/,
    );
  });

  it("refuses duplicate revisions", () => {
    assert.throws(
      () => calculate(withAssignments(G100, G200R1, assignment(G200R1), G400)),
      /duplicate assignment revision/,
    );
  });

  it("requires a positive integer revision", () => {
    assert.throws(
      () => calculate(withAssignments(assignment(G100, { revision: 0 }), G400)),
      /revision must be a positive integer/,
    );
    assert.throws(
      () => calculate(withAssignments(assignment(G100, { revision: 1.5 }), G400)),
      /revision must be a positive integer/,
    );
  });
});

// ---------------------------------------------------------------------------------------- //
describe("the master", () => {
  it("refuses a dangling instrument reference", () => {
    assert.throws(() => calculate(payload({
      instruments: [{ instrumentId: "SYN-INS-001", issuerId: "SYN-ISS-XXX",
                      shareClassId: "SYN-CLS-A" }],
    })), /unknown issuer/);
  });

  it("refuses a dangling listing reference", () => {
    assert.throws(() => calculate(payload({
      listings: [{ listingId: "SYN-LST-001", instrumentId: "SYN-INS-XXX",
                   venueMic: "XNAS", currency: "USD" }],
    })), /unknown instrument/);
  });

  it("refuses a dangling assignment reference", () => {
    assert.throws(
      () => calculate(withAssignments(assignment(G100, { listingId: "SYN-LST-777" }))),
      /unknown listing/,
    );
  });

  it("refuses duplicate entity ids", () => {
    assert.throws(
      () => calculate(payload({ issuers: [{ issuerId: "SYN-ISS-001" }, { issuerId: "SYN-ISS-001" }] })),
      /duplicate issuerId/,
    );
  });

  it("requires a four-character MIC", () => {
    assert.throws(() => calculate(payload({
      listings: [{ listingId: "SYN-LST-001", instrumentId: "SYN-INS-001",
                   venueMic: "NASDAQ", currency: "USD" }],
    })), /four-character MIC/);
  });

  it("requires a three-letter currency", () => {
    assert.throws(() => calculate(payload({
      listings: [{ listingId: "SYN-LST-001", instrumentId: "SYN-INS-001",
                   venueMic: "XNAS", currency: "USDX" }],
    })), /three-letter code/);
  });

  it("refuses an unsupported change kind", () => {
    assert.throws(
      () => calculate(withAssignments(assignment(G100, { changeKind: "rebrand" }), G400)),
      /changeKind is unsupported/,
    );
  });

  it("knows the three change kinds that matter", () => {
    assert.deepEqual([...CHANGE_KINDS].sort(),
      ["administrative", "corporate_action", "initial_listing"]);
  });

  it("refuses an unsupported status", () => {
    assert.throws(
      () => calculate(withAssignments(assignment(G100, { status: "pending" }), G400)),
      /status is unsupported/,
    );
  });

  it("refuses availability before the announcement", () => {
    assert.throws(
      () => calculate(withAssignments(
        assignment(G100, { availableAt: "2019-12-18T14:59:59Z" }), G400,
      )),
      /available before it was announced/,
    );
  });

  it("requires validTo to follow effectiveAt", () => {
    assert.throws(
      () => calculate(withAssignments(assignment(G100, { validTo: G100.effectiveAt }), G400)),
      /validTo must be after effectiveAt/,
    );
  });

  it("refuses a symbol with stray whitespace", () => {
    // Repairing it here would hide a feed about to emit two keys for one symbol.
    assert.throws(
      () => calculate(withAssignments(assignment(G100, { symbol: "ALP " }), G400)),
      /must be a non-empty, trimmed string/,
    );
  });

  it("normalises entities on its own", () => {
    const { issuers, instruments, listings } = normalizeEntities(clone(BASE));
    assert.deepEqual(Object.keys(issuers).sort(), ["SYN-ISS-001", "SYN-ISS-002"]);
    assert.deepEqual(Object.keys(listings).sort(),
      ["SYN-LST-001", "SYN-LST-002", "SYN-LST-099"]);
    assert.equal(instruments["SYN-INS-001"]!.issuerId, "SYN-ISS-001");
  });

  it("prepares without resolving", () => {
    const master = prepare(payload());
    assert.deepEqual(Object.keys(master).sort(),
      ["assignments", "instruments", "issuers", "listings"]);
    assert.equal(master.assignments.length, 6);
  });

  it("never mutates the input", () => {
    const data = payload();
    const before = clone(data);
    calculate(data);
    assert.deepEqual(data, before);
  });

  it("requires an object", () => {
    assert.throws(() => calculate([]), /data must be an object/);
  });

  it("requires an assignments list", () => {
    assert.throws(() => calculate(payload({ assignments: {} })), /assignments must be a list/);
  });

  it("requires each assignment to be an object", () => {
    assert.throws(
      () => calculate(payload({ assignments: ["SYN-ASG-100"] })),
      /assignments\[0\] must be an object/,
    );
  });

  it("resolves nothing from an empty master", () => {
    assert.throws(
      () => calculate(payload({ assignments: [] })), /no visible symbol assignment/,
    );
  });
});

// ---------------------------------------------------------------------------------------- //
describe("instants", () => {
  it("round-trips", () => {
    for (const text of [
      "2024-07-01T15:00:00Z", "1970-01-01T00:00:00Z", "2099-12-31T23:59:59Z",
      "2024-02-29T12:00:00Z", "2000-02-29T00:00:00Z",
    ]) {
      assert.equal(formatInstant(parseInstant(text, "t")), text);
    }
  });

  for (const text of [
    "0000-01-01T00:00:00Z", "0000-02-29T00:00:00Z", "0001-01-01T00:00:00Z",
    "1969-12-31T23:59:59Z", "9999-12-31T23:59:59Z",
  ]) {
    it(`round-trips ${text}, before the epoch too`, () => {
      // The published form of this calendar branches on sign for C's truncating division.
      // Transliterated into a language whose integer division floors, that branch is the bug.
      assert.equal(formatInstant(parseInstant(text, "t")), text);
    });
  }

  for (const text of [
    "2024-07-01T15:00:00", "2024-07-01T15:00:00+00:00", "2024-07-01T15:00:00.500Z",
    "2024-07-01 15:00:00Z", "2024-07-01",
  ]) {
    it(`treats the malformed spelling ${text} as a type error`, () => {
      // Wrong shape, not wrong content — and the two deserve different exceptions.
      assert.throws(() => parseInstant(text, "t"), TypeError);
    });
  }

  for (const text of [
    "2024-02-30T00:00:00Z", "2023-02-29T00:00:00Z", "1900-02-29T00:00:00Z",
    "2024-04-31T00:00:00Z", "2024-13-01T00:00:00Z", "2024-07-01T24:00:00Z",
  ]) {
    it(`treats the impossible date ${text} as a range error`, () => {
      assert.throws(() => parseInstant(text, "t"), /not a valid calendar instant/);
    });
  }

  it("accepts leap days that do exist", () => {
    assert.equal(formatInstant(parseInstant("2024-02-29T00:00:00Z", "t")), "2024-02-29T00:00:00Z");
    assert.equal(formatInstant(parseInstant("2000-02-29T00:00:00Z", "t")), "2000-02-29T00:00:00Z");
  });

  it("advances one second at a time across a leap day", () => {
    const start = parseInstant("2024-02-28T23:59:59Z", "t");
    assert.deepEqual([0, 1, 2].map((offset) => formatInstant(start + offset)), [
      "2024-02-28T23:59:59Z", "2024-02-29T00:00:00Z", "2024-02-29T00:00:01Z",
    ]);
  });

  it("puts the epoch at zero", () => {
    assert.equal(parseInstant("1970-01-01T00:00:00Z", "t"), 0);
  });
});
