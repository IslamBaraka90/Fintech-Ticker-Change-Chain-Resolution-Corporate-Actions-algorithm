/**
 * What one resolution cannot tell you about a symbol.
 *
 * `resolveTickerChain` answers "which symbol, at this instant, as known then". These four
 * surfaces ask the questions that only exist once you look at the *whole* master, and they are
 * where the money is:
 *
 * - {@link symbolReuseScan} — which symbols have had more than one owner. The single most
 *   expensive assumption in reference data is that a ticker means one company.
 * - {@link symbolTimeline} — a listing's symbols as a series of join keys, gaps included, at
 *   whatever knowledge instant you choose.
 * - {@link joinAudit} — take a naive symbol-keyed file and show exactly which rows a
 *   present-day symbol table would attach to the wrong issuer.
 * - {@link verifyMaster} — the structural faults that make resolution impossible or silently
 *   wrong, including changes that took effect before anybody was told.
 */

import {
  type ChangeKind,
  type Master,
  type PreparedAssignment,
  ResolutionError,
  compareTuple,
  formatInstant,
  parseInstant,
  prepare,
  sortedText,
  visibleAssignments,
} from "./core.ts";

export interface ListingContext {
  listingId: string;
  instrumentId: string;
  issuerId: string;
  shareClassId: string;
  venueMic: string;
  currency: string;
}

export interface ReuseOwner extends ListingContext {
  assignmentId: string;
  revision: number;
  from: string;
  to: string | null;
  changeKind: ChangeKind;
}

export interface SimultaneousWindow {
  from: string;
  to: string | null;
  listingIds: string[];
  assignmentIds: string[];
}

export interface ReusedSymbol {
  symbol: string;
  venueMic: string;
  listingCount: number;
  issuerIds: string[];
  crossesIssuers: boolean;
  owners: ReuseOwner[];
  simultaneous: SimultaneousWindow[];
}

export interface ReuseScan {
  asOf: string;
  symbolsExamined: number;
  reusedSymbolCount: number;
  crossIssuerReuseCount: number;
  simultaneousCollisionCount: number;
  reused: ReusedSymbol[];
  ok: boolean;
}

export interface TimelineSegment {
  symbol: string;
  from: string;
  to: string | null;
  assignmentId: string;
  revision: number;
  changeKind: ChangeKind;
  sourceId: string;
  announcedAt: string;
  availableAt: string;
  gapAfter: boolean;
}

export interface TimelineOverlap {
  assignmentIds: string[];
  from: string;
  to: string | null;
}

export interface SymbolTimeline extends ListingContext {
  asOf: string;
  segments: TimelineSegment[];
  segmentCount: number;
  symbols: string[];
  reusedSymbols: string[];
  gaps: { from: string; to: string }[];
  gapCount: number;
  overlaps: TimelineOverlap[];
  coversFrom: string | null;
  coversTo: string | null;
  openEnded: boolean;
}

export type JoinStatus = "resolved" | "unmapped" | "ambiguous";

export interface AuditedRow {
  index: number;
  symbol: string;
  venueMic: string;
  at: string;
  status: JoinStatus;
  listingId: string | null;
  issuerId: string | null;
  naiveStatus: JoinStatus;
  naiveListingId: string | null;
  naiveIssuerId: string | null;
  agreesWithNaiveJoin: boolean;
}

export interface JoinAudit {
  asOf: string;
  joinAt: string;
  rowCount: number;
  resolvedCount: number;
  unresolvedCount: number;
  ambiguousCount: number;
  misattributedCount: number;
  misattributedRows: number[];
  naiveDroppedCount: number;
  naiveDroppedRows: number[];
  naiveInventedCount: number;
  naiveInventedRows: number[];
  rows: AuditedRow[];
  ok: boolean;
}

export interface MasterReport {
  asOf: string;
  listingsExamined: number;
  assignmentsInForce: number;
  overlaps: {
    listingId: string;
    assignmentIds: string[];
    symbols: string[];
    from: string;
    to: string | null;
  }[];
  gaps: {
    listingId: string;
    from: string;
    to: string;
    afterAssignmentId: string;
    beforeAssignmentId: string;
  }[];
  retroactiveChanges: {
    assignmentId: string;
    revision: number;
    listingId: string;
    symbol: string;
    effectiveAt: string;
    announcedAt: string;
  }[];
  latePublications: {
    assignmentId: string;
    revision: number;
    listingId: string;
    symbol: string;
    effectiveAt: string;
    availableAt: string;
  }[];
  listingsWithoutSymbol: string[];
  simultaneousSymbolCollisions: {
    symbol: string;
    venueMic: string;
    windows: SimultaneousWindow[];
  }[];
  crossIssuerReuseCount: number;
  ok: boolean;
}

/** The knowledge instant: the caller's, or the query's own if they did not say. */
function resolveAsOf(asOf: unknown, data: any): [string, number] {
  let value = asOf;
  if (value === undefined || value === null) {
    const query = data?.query;
    if (typeof query !== "object" || query === null || query.asOf === undefined
      || query.asOf === null) {
      throw new TypeError("as_of is required when the request has no query.asOf");
    }
    value = query.asOf;
  }
  const seconds = parseInstant(value, "as_of");
  return [formatInstant(seconds), seconds];
}

/** Ticker → listing → instrument → issuer. Three hops, every one of them load-bearing. */
function context(master: Master, listingId: string): ListingContext {
  const listing = master.listings[listingId]!;
  const instrument = master.instruments[listing.instrumentId]!;
  return {
    listingId,
    instrumentId: listing.instrumentId,
    issuerId: instrument.issuerId,
    shareClassId: instrument.shareClassId,
    venueMic: listing.venueMic,
    currency: listing.currency,
  };
}

function covers(record: PreparedAssignment, at: number): boolean {
  return record._effective <= at && (record._validTo === null || at < record._validTo);
}

/** The intersection of two half-open windows, or `null` if they merely touch. */
function overlapWindow(
  left: PreparedAssignment, right: PreparedAssignment,
): [number, number | null] | null {
  const start = Math.max(left._effective, right._effective);
  const ends = [left._validTo, right._validTo].filter((v): v is number => v !== null);
  const end = ends.length > 0 ? Math.min(...ends) : null;
  if (end !== null && end <= start) return null;
  return [start, end];
}

/**
 * Which venue-scoped symbols have had more than one owner, and were they different firms.
 *
 * Reuse is *normal*. A venue reclaims a symbol once a line stops using it, and the letters go
 * back into the pool. What makes it dangerous is that the reuse is invisible to anything keyed
 * on symbol text: a five-year price history keyed on `ALP` quietly spans two unrelated
 * companies, and no row in it is individually wrong.
 *
 * `crossesIssuers` is the flag that matters — the same symbol moving between listings of one
 * issuer is a housekeeping detail; moving between issuers changes what the data *means*.
 *
 * Simultaneous holders are a different animal and are reported separately: two live
 * assignments of one symbol at one venue at one instant is not reuse, it is a broken master,
 * and it is the only finding here that fails `ok`.
 */
export function symbolReuseScan(data: any, asOf?: string | null): ReuseScan {
  const master = prepare(data);
  const [asOfText, asOfSeconds] = resolveAsOf(asOf, data);
  const visible = visibleAssignments(master.assignments, asOfSeconds);

  const groups = new Map<string, PreparedAssignment[]>();
  for (const record of visible) {
    const venue = master.listings[record.listingId]!.venueMic;
    const key = JSON.stringify([record.symbol, venue]);
    const bucket = groups.get(key);
    if (bucket === undefined) groups.set(key, [record]);
    else bucket.push(record);
  }

  const reused: ReusedSymbol[] = [];
  let collisions = 0;
  let crossIssuer = 0;

  // Ordered by the (symbol, venue) pair itself, not by its JSON spelling — the two can
  // disagree once a symbol contains a character JSON escapes.
  const orderedKeys = [...groups.keys()].sort((a, b) =>
    compareTuple(JSON.parse(a) as string[], JSON.parse(b) as string[]));
  for (const key of orderedKeys) {
    const [symbol, venue] = JSON.parse(key) as [string, string];
    const records = [...groups.get(key)!].sort((a, b) =>
      compareTuple([a._effective, a.assignmentId], [b._effective, b.assignmentId]));
    const listingIds = new Set(records.map((record) => record.listingId));
    if (listingIds.size < 2) continue;

    const owners: ReuseOwner[] = records.map((record) => ({
      ...context(master, record.listingId),
      assignmentId: record.assignmentId,
      revision: record.revision,
      from: record.effectiveAt,
      to: record.validTo,
      changeKind: record.changeKind,
    }));

    const simultaneous: SimultaneousWindow[] = [];
    for (let index = 0; index < records.length; index += 1) {
      for (let other = index + 1; other < records.length; other += 1) {
        const left = records[index]!;
        const right = records[other]!;
        if (left.listingId === right.listingId) continue;
        const window = overlapWindow(left, right);
        if (window === null) continue;
        simultaneous.push({
          from: formatInstant(window[0]),
          to: window[1] === null ? null : formatInstant(window[1]),
          listingIds: sortedText(new Set([left.listingId, right.listingId])),
          assignmentIds: sortedText(new Set([left.assignmentId, right.assignmentId])),
        });
      }
    }

    const issuerIds = sortedText(new Set(owners.map((owner) => owner.issuerId)));
    const crosses = issuerIds.length > 1;
    if (crosses) crossIssuer += 1;
    collisions += simultaneous.length;
    reused.push({
      symbol,
      venueMic: venue,
      listingCount: listingIds.size,
      issuerIds,
      crossesIssuers: crosses,
      owners,
      simultaneous,
    });
  }

  return {
    asOf: asOfText,
    symbolsExamined: groups.size,
    reusedSymbolCount: reused.length,
    crossIssuerReuseCount: crossIssuer,
    simultaneousCollisionCount: collisions,
    reused,
    ok: collisions === 0,
  };
}

/**
 * One listing's symbols in order, as the join keys you would actually use.
 *
 * Unlike the `chain` inside a resolution, this needs no successful resolution: a listing with
 * a hole in its history, or no symbol at all at the instant you care about, still has a
 * timeline, and that is exactly when you need to see it.
 *
 * Move `asOf` and the timeline changes shape. In the fixture, a correction published in
 * December extends a window that an August-vintage reader would have seen ending five days
 * early — so a question about 12 January answers "nothing known" before the correction and
 * `NXT` after it, with no market event in between.
 */
export function symbolTimeline(
  data: any, listingId: unknown, asOf?: string | null,
): SymbolTimeline {
  const master = prepare(data);
  if (typeof listingId !== "string" || listingId.trim() === "") {
    throw new TypeError("listing_id must be a non-empty string");
  }
  if (!Object.hasOwn(master.listings, listingId)) {
    throw new ResolutionError(`unknown listing: ${listingId}`);
  }
  const [asOfText, asOfSeconds] = resolveAsOf(asOf, data);

  const chain = visibleAssignments(master.assignments, asOfSeconds)
    .filter((record) => record.listingId === listingId)
    .sort((a, b) => compareTuple([a._effective, a.assignmentId], [b._effective, b.assignmentId]));

  const segments: TimelineSegment[] = [];
  const gaps: { from: string; to: string }[] = [];
  const overlaps: TimelineOverlap[] = [];
  const seen = new Set<string>();
  const reused = new Set<string>();

  chain.forEach((record, index) => {
    if (seen.has(record.symbol)) reused.add(record.symbol);
    seen.add(record.symbol);

    let gapAfter = false;
    if (index + 1 < chain.length) {
      const following = chain[index + 1]!;
      if (record._validTo === null || record._validTo > following._effective) {
        // Reported, not thrown: verifyMaster exists to find these, and a timeline that
        // refuses to render a broken listing is no help in fixing it.
        overlaps.push({
          assignmentIds: [record.assignmentId, following.assignmentId],
          from: following.effectiveAt,
          to: record.validTo,
        });
      } else if (record._validTo < following._effective) {
        gapAfter = true;
        gaps.push({ from: record.validTo!, to: following.effectiveAt });
      }
    }

    segments.push({
      symbol: record.symbol,
      from: record.effectiveAt,
      to: record.validTo,
      assignmentId: record.assignmentId,
      revision: record.revision,
      changeKind: record.changeKind,
      sourceId: record.sourceId,
      announcedAt: record.announcedAt,
      availableAt: record.availableAt,
      gapAfter,
    });
  });

  return {
    ...context(master, listingId),
    asOf: asOfText,
    segments,
    segmentCount: segments.length,
    symbols: sortedText(seen),
    reusedSymbols: sortedText(reused),
    gaps,
    gapCount: gaps.length,
    overlaps,
    coversFrom: chain.length > 0 ? chain[0]!.effectiveAt : null,
    coversTo: chain.length > 0 ? chain[chain.length - 1]!.validTo : null,
    openEnded: chain.length > 0 && chain[chain.length - 1]!._validTo === null,
  };
}

/**
 * Score a symbol-keyed file against a present-day symbol table, row by row.
 *
 * This is the failure everybody has already shipped at least once. You have historical rows
 * keyed on `(symbol, venue)`, you join them to a security master using *today's* symbol table,
 * and the rows land on whichever company holds those letters now. Nothing errors. The history
 * simply belongs to the wrong issuer, and the further back you go the more of it is wrong.
 *
 * Each row is resolved twice: correctly, at its own instant, and naively, at `joinAt`
 * (default: the knowledge instant). The disagreements come back in three separate counts,
 * because they are three different repairs:
 *
 * - `misattributedCount` — both resolve, different **issuer**. Silently *wrong* data. The
 *   worst of the three, and the only one no downstream check will notice.
 * - `naiveDroppedCount` — the row has a real owner and the naive join finds none. Silently
 *   *lost* data: an inner join quietly shrinks and the row count looks plausible.
 * - `naiveInventedCount` — nothing owned that symbol then, and the naive join attaches an
 *   owner anyway. Silently *invented* data.
 */
export function joinAudit(
  data: any, rows: unknown, asOf?: string | null, joinAt?: string | null,
): JoinAudit {
  const master = prepare(data);
  const [asOfText, asOfSeconds] = resolveAsOf(asOf, data);
  const joinSeconds = joinAt === undefined || joinAt === null
    ? asOfSeconds
    : parseInstant(joinAt, "join_at");
  const joinText = formatInstant(joinSeconds);

  if (!Array.isArray(rows)) throw new TypeError("rows must be a list");
  const visible = visibleAssignments(master.assignments, asOfSeconds);

  const match = (symbol: string, venue: string, at: number) => visible.filter(
    (record) => record.symbol === symbol
      && master.listings[record.listingId]!.venueMic === venue
      && covers(record, at),
  );

  const describe = (matches: PreparedAssignment[]): [JoinStatus, ListingContext | null] => {
    if (matches.length === 0) return ["unmapped", null];
    if (matches.length > 1) return ["ambiguous", null];
    return ["resolved", context(master, matches[0]!.listingId)];
  };

  const audited: AuditedRow[] = [];
  const misattributed: number[] = [];
  const dropped: number[] = [];
  const invented: number[] = [];
  let unresolved = 0;
  let ambiguous = 0;

  rows.forEach((raw, index) => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new TypeError(`rows[${index}] must be an object`);
    }
    const row = raw as Record<string, unknown>;
    const symbol = row.symbol;
    const venue = row.venueMic;
    if (typeof symbol !== "string" || symbol.trim() === "") {
      throw new TypeError(`rows[${index}].symbol must be a non-empty string`);
    }
    if (typeof venue !== "string" || venue.trim() === "") {
      throw new TypeError(`rows[${index}].venueMic must be a non-empty string`);
    }
    const at = parseInstant(row.at, `rows[${index}].at`);

    const [actualStatus, actualContext] = describe(match(symbol, venue, at));
    const [naiveStatus, naiveContext] = describe(match(symbol, venue, joinSeconds));
    if (actualStatus === "unmapped") unresolved += 1;
    if (actualStatus === "ambiguous" || naiveStatus === "ambiguous") ambiguous += 1;

    const agrees = actualContext !== null && naiveContext !== null
      && actualContext.issuerId === naiveContext.issuerId;
    if (actualContext !== null && naiveContext !== null) {
      if (!agrees) misattributed.push(index);
    } else if (actualContext !== null) {
      dropped.push(index);
    } else if (naiveContext !== null) {
      invented.push(index);
    }

    audited.push({
      index,
      symbol,
      venueMic: venue,
      at: formatInstant(at),
      status: actualStatus,
      listingId: actualContext === null ? null : actualContext.listingId,
      issuerId: actualContext === null ? null : actualContext.issuerId,
      naiveStatus,
      naiveListingId: naiveContext === null ? null : naiveContext.listingId,
      naiveIssuerId: naiveContext === null ? null : naiveContext.issuerId,
      agreesWithNaiveJoin: agrees,
    });
  });

  return {
    asOf: asOfText,
    joinAt: joinText,
    rowCount: audited.length,
    resolvedCount: audited.filter((row) => row.status === "resolved").length,
    unresolvedCount: unresolved,
    ambiguousCount: ambiguous,
    misattributedCount: misattributed.length,
    misattributedRows: misattributed,
    naiveDroppedCount: dropped.length,
    naiveDroppedRows: dropped,
    naiveInventedCount: invented.length,
    naiveInventedRows: invented,
    rows: audited,
    // True only when a present-day symbol table would reproduce the correct join exactly.
    ok: misattributed.length === 0 && dropped.length === 0 && invented.length === 0,
  };
}

/**
 * The structural faults that make resolution impossible, or quietly wrong at the time.
 *
 * Two of these are not validation errors at all — the records are perfectly well-formed, and
 * that is what makes them worth a surface of their own:
 *
 * - **Retroactive changes** (`effectiveAt` before `announcedAt`). The symbol changed before
 *   anyone was told. Everything published in that window was correct when published and is
 *   wrong now, and no amount of care at read time can fix it.
 * - **Late publications** (`availableAt` after `effectiveAt`). The change was already in force
 *   before the record describing it could be read. Anything that resolved in that window got
 *   the *previous* symbol, correctly and uselessly.
 *
 * Overlaps fail the audit because resolution genuinely cannot proceed through them. Gaps do
 * not: a suspended line has no symbol, and that is a fact rather than a fault.
 */
export function verifyMaster(data: any, asOf?: string | null): MasterReport {
  const master = prepare(data);
  const [asOfText, asOfSeconds] = resolveAsOf(asOf, data);
  const visible = visibleAssignments(master.assignments, asOfSeconds);

  const byListing = new Map<string, PreparedAssignment[]>();
  for (const record of visible) {
    const bucket = byListing.get(record.listingId);
    if (bucket === undefined) byListing.set(record.listingId, [record]);
    else bucket.push(record);
  }

  const overlaps: MasterReport["overlaps"] = [];
  const gaps: MasterReport["gaps"] = [];
  for (const listingId of sortedText(byListing.keys())) {
    const chain = [...byListing.get(listingId)!].sort((a, b) =>
      compareTuple([a._effective, a.assignmentId], [b._effective, b.assignmentId]));
    for (let index = 1; index < chain.length; index += 1) {
      const previous = chain[index - 1]!;
      const current = chain[index]!;
      if (previous._validTo === null || previous._validTo > current._effective) {
        overlaps.push({
          listingId,
          assignmentIds: [previous.assignmentId, current.assignmentId],
          symbols: [previous.symbol, current.symbol],
          from: current.effectiveAt,
          to: previous.validTo,
        });
      } else if (previous._validTo < current._effective) {
        gaps.push({
          listingId,
          from: previous.validTo!,
          to: current.effectiveAt,
          afterAssignmentId: previous.assignmentId,
          beforeAssignmentId: current.assignmentId,
        });
      }
    }
  }

  const retroactive: MasterReport["retroactiveChanges"] = [];
  const late: MasterReport["latePublications"] = [];
  const ordered = [...visible].sort((a, b) =>
    compareTuple([a.assignmentId, a.revision], [b.assignmentId, b.revision]));
  for (const record of ordered) {
    if (record._effective < record._announced) {
      retroactive.push({
        assignmentId: record.assignmentId,
        revision: record.revision,
        listingId: record.listingId,
        symbol: record.symbol,
        effectiveAt: record.effectiveAt,
        announcedAt: record.announcedAt,
      });
    }
    if (record._available > record._effective) {
      late.push({
        assignmentId: record.assignmentId,
        revision: record.revision,
        listingId: record.listingId,
        symbol: record.symbol,
        effectiveAt: record.effectiveAt,
        availableAt: record.availableAt,
      });
    }
  }

  const silent = sortedText(
    Object.keys(master.listings).filter((listingId) => !byListing.has(listingId)),
  );
  const reuse = symbolReuseScan(data, asOfText);

  return {
    asOf: asOfText,
    listingsExamined: Object.keys(master.listings).length,
    assignmentsInForce: visible.length,
    overlaps,
    gaps,
    retroactiveChanges: retroactive,
    latePublications: late,
    listingsWithoutSymbol: silent,
    simultaneousSymbolCollisions: reuse.reused
      .filter((row) => row.simultaneous.length > 0)
      .map((row) => ({
        symbol: row.symbol, venueMic: row.venueMic, windows: row.simultaneous,
      })),
    crossIssuerReuseCount: reuse.crossIssuerReuseCount,
    ok: overlaps.length === 0 && reuse.simultaneousCollisionCount === 0,
  };
}
