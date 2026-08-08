/** Shared fixture access. The same JSON backs the Python suite. */

import { createRequire } from "node:module";

import { type Resolution, calculate } from "../src/core.ts";

const require = createRequire(import.meta.url);
const FIXTURE = require("./fixtures/fixtures.json") as {
  topicId: string;
  base: Record<string, any>;
  canonicalQuery: Record<string, any>;
  reverseQuery: Record<string, any>;
  expectedCanonical: Resolution;
};

export const TOPIC_ID = FIXTURE.topicId;
export const BASE = FIXTURE.base;
export const CANONICAL_QUERY = FIXTURE.canonicalQuery;
export const REVERSE_QUERY = FIXTURE.reverseQuery;
export const EXPECTED = FIXTURE.expectedCanonical;

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/**
 * The six fixture assignments, by index.
 * 0 = ASG-100 ALP        1 = ASG-200 r1 NXT      2 = ASG-200 r2 NXT (the correction)
 * 3 = ASG-300 NVA        4 = ASG-400 ALP.L       5 = ASG-900 ALP on another issuer's listing
 */
const ROWS = BASE.assignments as Record<string, any>[];
export const G100 = clone(ROWS[0]!);
export const G200R1 = clone(ROWS[1]!);
export const G200R2 = clone(ROWS[2]!);
export const G300 = clone(ROWS[3]!);
export const G400 = clone(ROWS[4]!);
export const G900 = clone(ROWS[5]!);

/** Knowledge instants worth naming. */
export const AUG = "2024-08-01T12:00:00Z";        // the fixture's own asOf
export const AFTER_FIX = "2024-12-20T16:11:00Z";  // revision 2 published, successor not yet
export const AFTER_ALL = "2024-12-20T16:12:00Z";  // the successor is published too
export const LATE = "2026-03-03T00:00:00Z";       // the symbol now belongs to another company

export const payload = (overrides: Record<string, unknown> = {}): Record<string, any> => ({
  ...clone(BASE),
  query: clone(CANONICAL_QUERY),
  ...overrides,
});

export const query = (overrides: Record<string, unknown> = {}): Record<string, any> =>
  payload({ query: { ...clone(CANONICAL_QUERY), ...overrides } });

export const reverse = (overrides: Record<string, unknown> = {}): Record<string, any> =>
  payload({ query: { ...clone(REVERSE_QUERY), ...overrides } });

export const assignment = (
  base: Record<string, any>, overrides: Record<string, any> = {},
): Record<string, any> => ({ ...clone(base), ...overrides });

export const withAssignments = (...rows: Record<string, any>[]): Record<string, any> =>
  payload({ assignments: rows.map((row) => clone(row)) });

export const run = (data: Record<string, any> | null = null): Resolution =>
  calculate(data === null ? payload() : data);
