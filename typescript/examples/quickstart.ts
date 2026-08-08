/**
 * A ticker is a label a venue rents out. It is never an identity.
 *
 * Run:  npm run example
 */

import { createRequire } from "node:module";

import {
  ResolutionError,
  calculate,
  joinAudit,
  symbolReuseScan,
  symbolTimeline,
  verifyMaster,
} from "../src/index.ts";

const require = createRequire(import.meta.url);
const FIXTURE = require("../test/fixtures/fixtures.json") as Record<string, any>;
const BASE = FIXTURE.base as Record<string, any>;
const CANONICAL = FIXTURE.canonicalQuery as Record<string, any>;
const REVERSE = FIXTURE.reverseQuery as Record<string, any>;

const AUG = "2024-08-01T12:00:00Z";
const AFTER_FIX = "2024-12-20T16:11:00Z";
const LATE = "2026-03-03T00:00:00Z";

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const rule = (title: string) => console.log(`\n${title}\n${"-".repeat(title.length)}`);
const pad = (value: unknown, width: number) => String(value).padEnd(width);
// Python prints True, TypeScript prints true. Neither spelling is the point.
const flag = (value: boolean) => (value ? "yes" : "no");

const forward = (overrides: Record<string, unknown> = {}) =>
  ({ ...clone(BASE), query: { ...clone(CANONICAL), ...overrides } });
const backward = (overrides: Record<string, unknown> = {}) =>
  ({ ...clone(BASE), query: { ...clone(REVERSE), ...overrides } });

// --- 1. the same four letters, two different companies -------------------------------- //
rule("1. ALP on XNAS is two different companies");

for (const at of ["2021-06-01T14:30:00Z", "2025-06-01T00:00:00Z", "2026-06-01T14:30:00Z"]) {
  try {
    const answer = calculate(backward({ symbol: "ALP", venueMic: "XNAS", queryAt: at, asOf: LATE }));
    console.log(`  ${pad(at, 22)}${pad(answer.issuerId, 14)}${answer.listingId}`);
  } catch (error) {
    if (!(error instanceof ResolutionError)) throw error;
    console.log(`  ${pad(at, 22)}${pad("(nobody)", 14)}the symbol was dormant`);
  }
}
console.log("  Between the two owners the letters belong to nobody at all. A price history keyed");
console.log("  on 'ALP' spans two unrelated firms and a hole, and not one row in it looks wrong.");

// --- 2. the knowledge clock moves on its own -------------------------------------------- //
rule("2. A correction changes what a past instant means");

const question = "2025-01-12T00:00:00Z";
for (const asOf of [AUG, AFTER_FIX]) {
  try {
    const answer = calculate(forward({ queryAt: question, asOf }));
    console.log(
      `  asked on ${pad(asOf, 22)}-> ${answer.symbol}`
        + `   (assignment ${answer.assignmentId} r${answer.revision})`,
    );
  } catch (error) {
    if (!(error instanceof ResolutionError)) throw error;
    console.log(`  asked on ${pad(asOf, 22)}-> nothing known covers that instant`);
  }
}
console.log("  Nothing happened in the market on 12 January. A revision published in December");
console.log("  extended a validity window, and an instant that had no symbol acquired one.");

// --- 3. the listing's symbols as join keys ---------------------------------------------- //
rule("3. The timeline you would actually join on");

const timeline = symbolTimeline(forward(), "SYN-LST-001", "2024-12-20T16:12:00Z");
console.log(`  ${pad("symbol", 9)}${pad("from", 22)}${pad("to", 22)}why`);
for (const row of timeline.segments) {
  console.log(
    `  ${pad(row.symbol, 9)}${pad(row.from, 22)}`
      + `${pad(row.to ?? "(open)", 22)}${row.changeKind}`,
  );
}
console.log(
  `  issuer ${timeline.issuerId}   venue ${timeline.venueMic}`
    + `   gaps ${timeline.gapCount}   open-ended ${flag(timeline.openEnded)}`,
);
console.log("  One listing, three symbols, one continuous identity. The join key changes twice");
console.log("  and the thing it identifies never does.");

// --- 4. what a present-day symbol table does to old rows --------------------------------- //
rule("4. Joining history on today's symbol table");

const rows = [
  { symbol: "ALP", venueMic: "XNAS", at: "2021-06-01T14:30:00Z" },
  { symbol: "ALP", venueMic: "XNAS", at: "2026-06-01T14:30:00Z" },
  { symbol: "NXT", venueMic: "XNAS", at: "2024-07-01T15:00:00Z" },
  { symbol: "ALP", venueMic: "XNAS", at: "2025-06-01T14:30:00Z" },
];
const audit = joinAudit(forward(), rows, LATE);
console.log(`  ${pad("row", 34)}${pad("correct", 14)}${pad("naive join", 14)}verdict`);
for (const row of audit.rows) {
  const label = `${row.symbol}@${row.venueMic} ${row.at.slice(0, 10)}`;
  const correct = row.issuerId ?? "(none)";
  const naive = row.naiveIssuerId ?? "(none)";
  let verdict: string;
  if (row.agreesWithNaiveJoin) verdict = "ok";
  else if (audit.misattributedRows.includes(row.index)) verdict = "WRONG ISSUER";
  else if (audit.naiveDroppedRows.includes(row.index)) verdict = "silently dropped";
  else verdict = "silently invented";
  console.log(`  ${pad(label, 34)}${pad(correct, 14)}${pad(naive, 14)}${verdict}`);
}
console.log(
  `  misattributed ${audit.misattributedCount}`
    + `   dropped ${audit.naiveDroppedCount}`
    + `   invented ${audit.naiveInventedCount}   safe: ${flag(audit.ok)}`,
);
console.log("  Three different failures, three different repairs. The first is the dangerous one:");
console.log("  nothing errors, the row count is right, and the data belongs to another company.");

// --- 5. auditing the master itself --------------------------------------------------------- //
rule("5. Faults that no single query can show you");

const report = verifyMaster(forward(), LATE);
console.log(
  `  listings ${report.listingsExamined}`
    + `   assignments in force ${report.assignmentsInForce}`
    + `   structurally sound: ${flag(report.ok)}`,
);
for (const row of report.latePublications) {
  console.log(
    `  late publication: ${row.assignmentId} r${row.revision} took effect`
      + ` ${row.effectiveAt.slice(0, 10)}`,
  );
  console.log(`                    and could not be read until ${row.availableAt.slice(0, 10)}`);
}
const scan = symbolReuseScan(forward(), LATE);
const entry = scan.reused[0]!;
console.log(
  `  reused symbol:    ${entry.symbol}@${entry.venueMic} held by`
    + ` ${entry.listingCount} listings`,
);
console.log(
  `                    across issuers ${entry.issuerIds.join(", ")}`
    + `   crosses issuers: ${flag(entry.crossesIssuers)}`,
);
console.log("  The records are all perfectly well-formed. A change that took effect six months");
console.log("  before it could be read was still correct when published, and useless to anyone");
console.log("  who resolved that window at the time.");
