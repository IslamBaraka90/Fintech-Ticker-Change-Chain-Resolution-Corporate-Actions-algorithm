/**
 * Ticker-change chain resolution — a symbol is an attribute of a listing over an interval.
 *
 * ```ts
 * import { calculate } from "fintech-ticker-chain";
 * calculate(request).symbol; // "NXT"
 * ```
 *
 * Article: https://thefintechbuilder.com/corporate-actions-and-security-master-data/identity-continuity/ticker-change-chain-resolution/
 */

export {
  CHANGE_KINDS,
  DIRECTIONS,
  ResolutionError,
  STATUSES,
  buildChain,
  calculate,
  compareText,
  compareTuple,
  formatInstant,
  normalizeAssignments,
  normalizeEntities,
  parseInstant,
  prepare,
  resolveTickerChain,
  sortedText,
  visibleAssignments,
} from "./core.ts";

export type {
  AssignmentStatus,
  ChainSegment,
  ChangeKind,
  Direction,
  Gap,
  Instrument,
  Issuer,
  Listing,
  Master,
  PreparedAssignment,
  Resolution,
} from "./core.ts";

export {
  joinAudit,
  symbolReuseScan,
  symbolTimeline,
  verifyMaster,
} from "./views.ts";

export type {
  AuditedRow,
  JoinAudit,
  JoinStatus,
  ListingContext,
  MasterReport,
  ReuseOwner,
  ReuseScan,
  ReusedSymbol,
  SimultaneousWindow,
  SymbolTimeline,
  TimelineOverlap,
  TimelineSegment,
} from "./views.ts";
