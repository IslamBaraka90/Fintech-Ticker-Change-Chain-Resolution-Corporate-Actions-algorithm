/**
 * A ticker is a label a venue rents out. It is never an identity.
 *
 * The same four letters can name one company today, a different company in three years, and
 * nothing at all in between. So this module never treats symbol text as an entity key. It
 * resolves through a normalized master — issuer → instrument → listing → assignment — and the
 * symbol is only ever an *attribute of a listing over an interval*.
 *
 * Two clocks, as everywhere in this family:
 *
 * - `queryAt` — the effective instant. Which symbol the listing was actually trading under.
 * - `asOf` — the knowledge instant. Which revisions of the assignment records had been
 *   published by the time you asked.
 *
 * They are independent, and the fixture proves it: revision 2 of `SYN-ASG-200` extends a
 * validity window, but it is not available until December. Ask in August and the chain has a
 * five-day hole in it; ask in January and the hole was never there.
 *
 * One deliberate difference from `fintech-identifier-mapping`, its sibling in this family.
 * There, ambiguity is a returned *state*, because a crosswalk is expected to carry unresolved
 * overlap. Here it **throws** {@link ResolutionError}. A venue does not knowingly run two live
 * symbol assignments on one listing; if the evidence says otherwise, the master is broken and
 * proceeding would fabricate an answer.
 *
 * Article: https://thefintechbuilder.com/corporate-actions-and-security-master-data/identity-continuity/ticker-change-chain-resolution/
 */

export type ChangeKind = "initial_listing" | "administrative" | "corporate_action";
export type AssignmentStatus = "active" | "cancelled";
export type Direction = "listing_to_symbol" | "symbol_to_listing";

export interface Issuer { issuerId: string }
export interface Instrument {
  instrumentId: string;
  issuerId: string;
  shareClassId: string;
}
export interface Listing {
  listingId: string;
  instrumentId: string;
  venueMic: string;
  currency: string;
}

export interface PreparedAssignment {
  assignmentId: string;
  revision: number;
  status: AssignmentStatus;
  listingId: string;
  symbol: string;
  changeKind: ChangeKind;
  sourceId: string;
  announcedAt: string;
  availableAt: string;
  effectiveAt: string;
  validTo: string | null;
  _announced: number;
  _available: number;
  _effective: number;
  _validTo: number | null;
}

export interface ChainSegment {
  assignmentId: string;
  revision: number;
  symbol: string;
  effectiveAt: string;
  validTo: string | null;
  changeKind: ChangeKind;
  sourceId: string;
  announcedAt: string;
  availableAt: string;
}

export interface Gap { from: string; to: string }

export interface Resolution {
  status: "resolved";
  direction: Direction;
  queryAt: string;
  asOf: string;
  symbol: string;
  listingId: string;
  instrumentId: string;
  issuerId: string;
  shareClassId: string;
  venueMic: string;
  currency: string;
  assignmentId: string;
  revision: number;
  changeKind: ChangeKind;
  sourceId: string;
  announcedAt: string;
  availableAt: string;
  effectiveAt: string;
  validTo: string | null;
  chain: ChainSegment[];
  diagnostics: {
    visibleAssignmentCount: number;
    chainSegmentCount: number;
    gapCount: number;
    gaps: Gap[];
    reusedSymbolsWithinListing: string[];
  };
}

export interface Master {
  issuers: Record<string, Issuer>;
  instruments: Record<string, Instrument>;
  listings: Record<string, Listing>;
  assignments: PreparedAssignment[];
}

/** What caused a symbol to change. An initial listing has nothing before it. */
export const CHANGE_KINDS: readonly string[] = [
  "initial_listing", "administrative", "corporate_action",
];
export const STATUSES: readonly string[] = ["active", "cancelled"];
export const DIRECTIONS: readonly string[] = ["listing_to_symbol", "symbol_to_listing"];

const INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/;
const MIC = /^[A-Z0-9]{4}$/;
const CURRENCY = /^[A-Z]{3}$/;
const MONTH_LENGTHS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/**
 * The supplied evidence cannot produce exactly one point-in-time answer.
 *
 * Distinct from a plain validation failure: the records are well-formed, they simply do not
 * identify a single symbol assignment. Callers usually want to handle the two differently —
 * one is a bad request, the other is a gap in the master.
 */
export class ResolutionError extends RangeError {
  constructor(message: string) {
    super(message);
    this.name = "ResolutionError";
  }
}

/** Ordinary string ordering, stated rather than inherited from a default. */
export function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Lexicographic ordering over equal-length tuples of strings or numbers. */
export function compareTuple(
  left: readonly (string | number)[],
  right: readonly (string | number)[],
): number {
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (a === b) continue;
    return a < b ? -1 : 1;
  }
  return 0;
}

export function sortedText(values: Iterable<string>): string[] {
  return [...values].sort(compareText);
}

function isObject(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function object(value: unknown, name: string): Record<string, any> {
  if (!isObject(value)) throw new TypeError(`${name} must be an object`);
  return value;
}

function objects(value: unknown, name: string): Record<string, any>[] {
  if (!Array.isArray(value)) throw new TypeError(`${name} must be a list`);
  return value.map((item, index) => object(item, `${name}[${index}]`));
}

/**
 * A non-empty string with no surrounding whitespace.
 *
 * Not trimmed for you: a symbol that arrives as `"ALP "` is a data problem upstream, and
 * silently repairing it here would hide a feed that is about to produce `"ALP"` and `"ALP "`
 * as two different keys.
 */
function text(value: unknown, name: string): string {
  if (typeof value !== "string" || value === "" || value !== value.trim()) {
    throw new TypeError(`${name} must be a non-empty, trimmed string`);
  }
  return value;
}

function isLeap(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

/**
 * An RFC 3339 UTC instant ending in `Z`, to the second, as epoch seconds.
 *
 * A malformed *spelling* is a `TypeError` — the field is the wrong shape. An impossible
 * *date* is a `RangeError` — the shape is right and the content is not. Both clocks are
 * ordering boundaries, so offsets and sub-second precision are refused rather than normalised.
 */
export function parseInstant(value: unknown, name: string): number {
  const raw = text(value, name);
  const match = INSTANT.exec(raw);
  if (match === null) {
    throw new TypeError(`${name} must be an ISO 8601 UTC instant ending in Z`);
  }
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number);

  if (month < 1 || month > 12) throw new RangeError(`${name} is not a valid calendar instant`);
  const length = MONTH_LENGTHS[month - 1] + (month === 2 && isLeap(year) ? 1 : 0);
  if (day < 1 || day > length) throw new RangeError(`${name} is not a valid calendar instant`);
  if (hour > 23 || minute > 59 || second > 59) {
    throw new RangeError(`${name} is not a valid calendar instant`);
  }

  // Floor division throughout. The published form of this algorithm branches on sign because
  // C truncates toward zero; here that branch would be the bug, not the fix.
  const shifted = year - (month <= 2 ? 1 : 0);
  const era = Math.floor(shifted / 400);
  const yearOfEra = shifted - era * 400;
  const dayOfYear = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const dayOfEra = yearOfEra * 365 + Math.floor(yearOfEra / 4)
    - Math.floor(yearOfEra / 100) + dayOfYear;
  const days = era * 146097 + dayOfEra - 719468;
  return days * 86400 + hour * 3600 + minute * 60 + second;
}

const pad = (value: number, width: number) => String(value).padStart(width, "0");

/** Render epoch seconds back to the canonical `...Z` spelling. */
export function formatInstant(seconds: number): string {
  const days = Math.floor(seconds / 86400);
  const withinDay = seconds - days * 86400;
  const hour = Math.floor(withinDay / 3600);
  const minute = Math.floor((withinDay - hour * 3600) / 60);
  const second = withinDay - hour * 3600 - minute * 60;

  const shifted = days + 719468;
  const era = Math.floor(shifted / 146097);
  const dayOfEra = shifted - era * 146097;
  const yearOfEra = Math.floor(
    (dayOfEra - Math.floor(dayOfEra / 1460) + Math.floor(dayOfEra / 36524)
      - Math.floor(dayOfEra / 146096)) / 365,
  );
  let year = yearOfEra + era * 400;
  const dayOfYear = dayOfEra
    - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  const shiftedMonth = Math.floor((5 * dayOfYear + 2) / 153);
  const day = dayOfYear - Math.floor((153 * shiftedMonth + 2) / 5) + 1;
  const month = shiftedMonth + (shiftedMonth < 10 ? 3 : -9);
  if (month <= 2) year += 1;
  return `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}T`
    + `${pad(hour, 2)}:${pad(minute, 2)}:${pad(second, 2)}Z`;
}

function unique<T extends Record<string, any>>(
  records: Record<string, any>[], key: string, name: string,
): Record<string, T> {
  const indexed: Record<string, T> = {};
  records.forEach((record, index) => {
    const identifier = text(record[key], `${name}[${index}].${key}`);
    if (Object.hasOwn(indexed, identifier)) {
      throw new RangeError(`duplicate ${key}: ${identifier}`);
    }
    indexed[identifier] = record as T;
  });
  return indexed;
}

/**
 * Issuer → instrument → listing, with every reference checked to exist.
 *
 * The hierarchy is the point. A symbol belongs to a *listing*, a listing belongs to an
 * instrument, and only at the top is there an issuer — so "which company is this?" is three
 * hops from the ticker, and every hop is somewhere the naive answer can go wrong.
 */
export function normalizeEntities(data: unknown): {
  issuers: Record<string, Issuer>;
  instruments: Record<string, Instrument>;
  listings: Record<string, Listing>;
} {
  const source = object(data, "data");
  const issuers = unique<Issuer>(objects(source.issuers, "issuers"), "issuerId", "issuers");
  const instruments = unique<Instrument>(
    objects(source.instruments, "instruments"), "instrumentId", "instruments",
  );
  const listings = unique<Listing>(
    objects(source.listings, "listings"), "listingId", "listings",
  );

  for (const [instrumentId, instrument] of Object.entries(instruments)) {
    const issuerId = text(instrument.issuerId, `instrument ${instrumentId}.issuerId`);
    text(instrument.shareClassId, `instrument ${instrumentId}.shareClassId`);
    if (!Object.hasOwn(issuers, issuerId)) {
      throw new RangeError(`instrument ${instrumentId} references unknown issuer ${issuerId}`);
    }
  }

  for (const [listingId, listing] of Object.entries(listings)) {
    const instrumentId = text(listing.instrumentId, `listing ${listingId}.instrumentId`);
    const venueMic = text(listing.venueMic, `listing ${listingId}.venueMic`);
    const currency = text(listing.currency, `listing ${listingId}.currency`);
    if (!Object.hasOwn(instruments, instrumentId)) {
      throw new RangeError(
        `listing ${listingId} references unknown instrument ${instrumentId}`,
      );
    }
    if (!MIC.test(venueMic)) {
      throw new RangeError(`listing ${listingId}.venueMic must be a four-character MIC`);
    }
    if (!CURRENCY.test(currency)) {
      throw new RangeError(`listing ${listingId}.currency must be a three-letter code`);
    }
  }

  return { issuers, instruments, listings };
}

/**
 * Validate every assignment revision and stamp its instants as epoch seconds.
 *
 * Three rules on a revision chain, each of which exists because breaking it makes
 * point-in-time selection undefined rather than merely wrong:
 *
 * - revisions run contiguously from 1 — a missing revision 2 means a record you cannot see;
 * - the identity fields (listing, symbol, effective instant) never change — a revision that
 *   moves them is a *different* assignment reusing an id;
 * - availability strictly increases with the revision number — equal instants give no order.
 */
export function normalizeAssignments(
  data: unknown, listings: Record<string, Listing>,
): PreparedAssignment[] {
  const rows = objects(object(data, "data").assignments, "assignments");
  const versions = new Map<string, PreparedAssignment[]>();
  const seen = new Set<string>();
  const normalized: PreparedAssignment[] = [];

  rows.forEach((raw, index) => {
    const assignmentId = text(raw.assignmentId, `assignments[${index}].assignmentId`);
    const revision = raw.revision;
    if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 1) {
      throw new TypeError(`assignments[${index}].revision must be a positive integer`);
    }
    const versionKey = JSON.stringify([assignmentId, revision]);
    if (seen.has(versionKey)) {
      throw new RangeError(`duplicate assignment revision: ${assignmentId} r${revision}`);
    }
    seen.add(versionKey);

    const status = text(raw.status, `assignments[${index}].status`);
    const changeKind = text(raw.changeKind, `assignments[${index}].changeKind`);
    const listingId = text(raw.listingId, `assignments[${index}].listingId`);
    const symbol = text(raw.symbol, `assignments[${index}].symbol`);
    const sourceId = text(raw.sourceId, `assignments[${index}].sourceId`);
    if (!STATUSES.includes(status)) {
      throw new RangeError(`assignments[${index}].status is unsupported`);
    }
    if (!CHANGE_KINDS.includes(changeKind)) {
      throw new RangeError(`assignments[${index}].changeKind is unsupported`);
    }
    if (!Object.hasOwn(listings, listingId)) {
      throw new RangeError(
        `assignment ${assignmentId} references unknown listing ${listingId}`,
      );
    }

    const announced = parseInstant(raw.announcedAt, `assignments[${index}].announcedAt`);
    const available = parseInstant(raw.availableAt, `assignments[${index}].availableAt`);
    const effective = parseInstant(raw.effectiveAt, `assignments[${index}].effectiveAt`);
    if (available < announced) {
      throw new RangeError(`assignment ${assignmentId} is available before it was announced`);
    }

    let validTo: number | null = null;
    if (raw.validTo !== null && raw.validTo !== undefined) {
      validTo = parseInstant(raw.validTo, `assignments[${index}].validTo`);
      if (validTo <= effective) {
        throw new RangeError(`assignment ${assignmentId}.validTo must be after effectiveAt`);
      }
    }

    const record: PreparedAssignment = {
      assignmentId,
      revision,
      status: status as AssignmentStatus,
      listingId,
      symbol,
      changeKind: changeKind as ChangeKind,
      sourceId,
      announcedAt: formatInstant(announced),
      availableAt: formatInstant(available),
      effectiveAt: formatInstant(effective),
      validTo: validTo === null ? null : formatInstant(validTo),
      _announced: announced,
      _available: available,
      _effective: effective,
      _validTo: validTo,
    };
    normalized.push(record);
    const bucket = versions.get(assignmentId);
    if (bucket === undefined) versions.set(assignmentId, [record]);
    else bucket.push(record);
  });

  for (const assignmentId of sortedText(versions.keys())) {
    const records = [...versions.get(assignmentId)!].sort((a, b) => a.revision - b.revision);
    if (records.some((record, index) => record.revision !== index + 1)) {
      throw new RangeError(`assignment ${assignmentId} revisions must be contiguous from 1`);
    }
    const anchor = JSON.stringify([
      records[0]!.listingId, records[0]!.symbol, records[0]!.effectiveAt,
    ]);
    let previous: number | null = null;
    for (const record of records) {
      if (JSON.stringify([record.listingId, record.symbol, record.effectiveAt]) !== anchor) {
        throw new RangeError(
          `assignment ${assignmentId} revision changes immutable identity fields`,
        );
      }
      if (previous !== null && record._available <= previous) {
        throw new RangeError(`assignment ${assignmentId} revision availability must increase`);
      }
      previous = record._available;
    }
  }

  return normalized;
}

/**
 * The latest revision of each assignment published by `asOf`, if still active.
 *
 * Cancellation is applied *after* selection, not before. A cancelled revision 2 hides
 * revision 1 rather than falling back to it — the venue withdrew the assignment, and the
 * superseded record is not a replacement for it.
 */
export function visibleAssignments(
  assignments: readonly PreparedAssignment[], asOf: number,
): PreparedAssignment[] {
  const versions = new Map<string, PreparedAssignment[]>();
  for (const record of assignments) {
    if (record._available > asOf) continue;
    const bucket = versions.get(record.assignmentId);
    if (bucket === undefined) versions.set(record.assignmentId, [record]);
    else bucket.push(record);
  }

  const selected: PreparedAssignment[] = [];
  for (const assignmentId of sortedText(versions.keys())) {
    const records = versions.get(assignmentId)!;
    let latest = records[0]!;
    for (const record of records) {
      if (record.revision > latest.revision) latest = record;
    }
    if (latest.status === "active") selected.push(latest);
  }
  return selected;
}

/** Half-open: `validTo` is the first instant the symbol no longer applies. */
function covers(record: PreparedAssignment, queryAt: number): boolean {
  return record._effective <= queryAt
    && (record._validTo === null || queryAt < record._validTo);
}

function publicSegment(record: PreparedAssignment): ChainSegment {
  return {
    assignmentId: record.assignmentId,
    revision: record.revision,
    symbol: record.symbol,
    effectiveAt: record.effectiveAt,
    validTo: record.validTo,
    changeKind: record.changeKind,
    sourceId: record.sourceId,
    announcedAt: record.announcedAt,
    availableAt: record.availableAt,
  };
}

/**
 * One listing's symbols in effective order, with gaps and any symbol it has reused.
 *
 * Overlap throws: a listing cannot be trading under two symbols at once, so overlapping
 * windows mean the master is wrong rather than interesting. A *gap* does not throw — it is a
 * real and common state (a suspension, or a restatement not yet published) and callers need
 * to see it, which is why it comes back as data.
 */
export function buildChain(
  records: readonly PreparedAssignment[], listingId: string,
): { chain: ChainSegment[]; gaps: Gap[]; reusedSymbols: string[] } {
  const chain = records
    .filter((record) => record.listingId === listingId)
    .sort((a, b) => compareTuple([a._effective, a.assignmentId], [b._effective, b.assignmentId]));

  const gaps: Gap[] = [];
  const seen = new Set<string>();
  const reused = new Set<string>();

  chain.forEach((record, index) => {
    if (seen.has(record.symbol)) reused.add(record.symbol);
    seen.add(record.symbol);
    if (index === 0) return;
    const previous = chain[index - 1]!;
    if (previous._validTo === null || previous._validTo > record._effective) {
      throw new ResolutionError(`ambiguous chain for ${listingId}: effective intervals overlap`);
    }
    if (previous._validTo < record._effective) {
      gaps.push({ from: previous.validTo!, to: record.effectiveAt });
    }
  });

  return {
    chain: chain.map(publicSegment),
    gaps,
    reusedSymbols: sortedText(reused),
  };
}

/**
 * Validate the whole master without resolving anything.
 *
 * Split out so the analysis surfaces re-ask the same records at other clocks without
 * re-implementing — or quietly loosening — a single validation rule.
 */
export function prepare(data: unknown): Master {
  const { issuers, instruments, listings } = normalizeEntities(data);
  return { issuers, instruments, listings, assignments: normalizeAssignments(data, listings) };
}

/**
 * Resolve one venue-scoped symbol assignment under both clocks.
 *
 * Either direction is supported, and neither is a shortcut for the other.
 * `symbol_to_listing` **requires** a venue: a symbol without one is not a key, because the
 * same letters are rented out by every exchange independently.
 */
export function resolveTickerChain(data: unknown): Resolution {
  const master = prepare(data);
  const { listings, instruments } = master;

  const query = object(object(data, "data").query, "query");
  const direction = text(query.direction, "query.direction");
  if (!DIRECTIONS.includes(direction)) {
    throw new RangeError("query.direction is unsupported");
  }
  const queryAt = parseInstant(query.queryAt, "query.queryAt");
  const asOf = parseInstant(query.asOf, "query.asOf");
  const visible = visibleAssignments(master.assignments, asOf);

  let matches: PreparedAssignment[];
  if (direction === "listing_to_symbol") {
    const listingId = text(query.listingId, "query.listingId");
    if (!Object.hasOwn(listings, listingId)) {
      throw new ResolutionError(`unknown listing: ${listingId}`);
    }
    matches = visible.filter(
      (record) => record.listingId === listingId && covers(record, queryAt),
    );
  } else {
    const symbol = text(query.symbol, "query.symbol");
    const venueMic = text(query.venueMic, "query.venueMic");
    if (!MIC.test(venueMic)) throw new RangeError("query.venueMic must be a four-character MIC");
    matches = visible.filter(
      (record) => record.symbol === symbol
        && listings[record.listingId]!.venueMic === venueMic
        && covers(record, queryAt),
    );
  }

  if (matches.length === 0) {
    throw new ResolutionError(
      "no visible symbol assignment covers queryAt; the result is a gap, cancellation, "
      + "or unavailable revision",
    );
  }
  if (matches.length !== 1) {
    throw new ResolutionError(
      "ambiguous point-in-time symbol assignment; venue, listing, and interval evidence "
      + "do not resolve uniquely",
    );
  }

  const selected = matches[0]!;
  const listing = listings[selected.listingId]!;
  const instrument = instruments[listing.instrumentId]!;
  const { chain, gaps, reusedSymbols } = buildChain(visible, selected.listingId);

  return {
    status: "resolved",
    direction: direction as Direction,
    queryAt: formatInstant(queryAt),
    asOf: formatInstant(asOf),
    symbol: selected.symbol,
    listingId: selected.listingId,
    instrumentId: listing.instrumentId,
    issuerId: instrument.issuerId,
    shareClassId: instrument.shareClassId,
    venueMic: listing.venueMic,
    currency: listing.currency,
    assignmentId: selected.assignmentId,
    revision: selected.revision,
    changeKind: selected.changeKind,
    sourceId: selected.sourceId,
    announcedAt: selected.announcedAt,
    availableAt: selected.availableAt,
    effectiveAt: selected.effectiveAt,
    validTo: selected.validTo,
    chain,
    diagnostics: {
      visibleAssignmentCount: visible.length,
      chainSegmentCount: chain.length,
      gapCount: gaps.length,
      gaps,
      reusedSymbolsWithinListing: reusedSymbols,
    },
  };
}

/** Package entry point, matching the rest of the library's naming. */
export const calculate = resolveTickerChain;
