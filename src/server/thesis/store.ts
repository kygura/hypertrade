import type { ThesisCheck } from "../../shared/intel.js";
import {
  LedgerClaimSchema,
  LedgerEvidenceSchema,
  ThesisRevisionSchema,
  ThesisSubjectSchema,
  type LedgerClaim,
  type LedgerEvidence,
  type LedgerThesis,
  type LedgerThesisStatus,
  type ThesisMemory,
  type ThesisStance,
  type ThesisRevision,
  type ThesisSubject,
} from "../../shared/thesisLedger.js";
import { databaseUrl } from "../db.js";
import { MemoryThesisStore } from "./store-memory.js";
import { PgThesisStore } from "./store-pg.js";

// Thesis ledger storage (db/migrations/031_thesis_ledger.sql). MemoryThesisStore (store-memory.ts) and PgThesisStore
// (store-pg.ts) sit behind this interface and share the pure rules below; store.test.ts runs one scenario through
// both. The store keeps rows consistent (one open thesis per subject, rev = head + 1, retire only live claims);
// what a revision must contain is ledger.ts's business.

/** One revision's writes, applied together or not at all. */
export interface RevisionWrite {
  revision: ThesisRevision;
  /** Full rows: `addedRev` is this revision, `retiredRev` null. */
  addClaims: LedgerClaim[];
  retireClaimIds: string[];
  /** Skipped (not an error) when its dedupeKey is already on the thesis. */
  evidence: LedgerEvidence[];
  /** The status this revision leaves the thesis in. Default: it stays open. */
  status?: LedgerThesisStatus;
}

export type ClaimCheck = Pick<LedgerClaim, "status" | "checkedAt" | "lastValue">;

/**
 * One thing that happened to a thesis since a time (ThesisStore.recentChanges), for the queue. Derived from ledger rows,
 * nothing stored for it:
 * - `invalidated`: the thesis is invalidated and its row moved at or after `since` (`at` = updatedAt).
 * - `triggered` / `contradicted`: a live invalidation / claim that is in that status now and whose flip into a break
 *   (the tape evidence a recheck appends on a status change, polarity contradicts) is at or after `since`.
 * - `revised`: an agent revision at or after `since` whose stance differs from the previous revision's (rev 1 has none).
 */
export interface ThesisChange {
  kind: "invalidated" | "triggered" | "contradicted" | "revised";
  thesisId: string;
  subject: ThesisSubject;
  at: string;
  /** The thesis's stance now (for `revised`, the new one). */
  stance: ThesisStance;
  /** `revised`: the previous revision's stance. Null otherwise. */
  from: ThesisStance | null;
  /** `triggered` / `contradicted`: the claim, its check and the observation behind the last check. Null otherwise. */
  claimId: string | null;
  check: ThesisCheck | null;
  value: number | string | null;
}

export interface ThesisStore {
  /** The living thesis for a subject, or null. */
  getOpen(subject: ThesisSubject): Promise<LedgerThesis | null>;
  getById(id: string): Promise<LedgerThesis | null>;
  listOpen(): Promise<LedgerThesis[]>;
  /** Newest `updatedAt` first. Default limit 50. */
  list(opts?: { subject?: ThesisSubject; status?: LedgerThesisStatus; limit?: number }): Promise<LedgerThesis[]>;
  /** A new thesis with its revision 1. Throws ThesisStoreError when the subject already has an open thesis. */
  create(thesis: { id: string; subject: ThesisSubject }, write: RevisionWrite): Promise<LedgerThesis>;
  /** Revision head + 1 on an open thesis: bumps headRev/stance/updatedAt, adds and retires claims, inserts evidence. */
  appendRevision(write: RevisionWrite): Promise<LedgerThesis>;
  /** The outcome of a recheck. Null when the claim does not exist. A heal clears the alert mark once its cooldown has passed (clearsAlertMark). */
  setClaimCheck(claimId: string, check: ClaimCheck): Promise<LedgerClaim | null>;
  /** Live claims of the thesis in a break status (contradicted / triggered) not yet alerted for that break, insertion order. */
  pendingAlerts(thesisId: string): Promise<LedgerClaim[]>;
  /** Records that the break was alerted: only while the claim is still in `status` and unmarked. False otherwise. */
  markAlerted(claimId: string, status: LedgerClaim["status"], at: string): Promise<boolean>;
  /** Idempotent on (thesisId, dedupeKey): false when the key was already there. */
  appendEvidence(evidence: LedgerEvidence): Promise<boolean>;
  /** Closes or invalidates without a revision. Null when the thesis does not exist. */
  setStatus(thesisId: string, status: Exclude<LedgerThesisStatus, "open">, at: string): Promise<LedgerThesis | null>;
  /** The subject's open thesis, or else its most recently updated one (check `thesis.status`), with its recent history. */
  memory(subject: ThesisSubject, opts: { revisions: number; evidence: number }): Promise<ThesisMemory | null>;
  /** Insertion order. `live: true` → not retired; `live: false` → retired only. */
  listClaims(thesisId: string, opts?: { live?: boolean }): Promise<LedgerClaim[]>;
  /** Newest first. */
  listEvidence(thesisId: string, opts?: { claimId?: string; limit?: number }): Promise<LedgerEvidence[]>;
  /** Changes at or after `since` (ISO) across every thesis, newest first (ties: thesis id, kind, claim id). */
  recentChanges(since: string): Promise<ThesisChange[]>;
  /** Newest first. */
  listRevisions(thesisId: string, opts?: { limit?: number }): Promise<ThesisRevision[]>;
}

/** A write the store refuses; nothing was written. */
export class ThesisStoreError extends Error {
  override readonly name: string = "ThesisStoreError";
}

/**
 * The write was built from a stale read: another writer got there first (the subject already has an open thesis,
 * the head moved, the thesis is no longer open, a claim is no longer live). Nothing was written; re-read and retry.
 * Both twins throw it for the same cases; the pg twin also maps a unique violation (23505) from racing creates.
 */
export class ThesisConflictError extends ThesisStoreError {
  override readonly name = "ThesisConflictError";
}

export const DEFAULT_LIST_LIMIT = 50;
const iso = (s: string) => new Date(s).toISOString();
const isoOrNull = (s: string | null) => (s === null ? null : iso(s));

export const parseSubject = (s: ThesisSubject): ThesisSubject => ThesisSubjectSchema.parse(s);
export const parseRevision = (r: ThesisRevision): ThesisRevision => ({ ...ThesisRevisionSchema.parse(r), at: iso(r.at) });
export const parseClaim = (c: LedgerClaim): LedgerClaim => ({ ...LedgerClaimSchema.parse(c), checkedAt: isoOrNull(c.checkedAt) });
export const parseEvidence = (e: LedgerEvidence): LedgerEvidence => ({ ...LedgerEvidenceSchema.parse(e), at: iso(e.at) });

/** Parses every row of a write and checks it hangs together (one thesis, claims added at this revision). */
export function parseWrite(w: RevisionWrite): Required<Omit<RevisionWrite, "status">> & { status: LedgerThesisStatus } {
  const revision = parseRevision(w.revision);
  const addClaims = w.addClaims.map(parseClaim);
  const evidence = w.evidence.map(parseEvidence);
  const bad = (msg: string) => new ThesisStoreError(msg);
  for (const c of addClaims) {
    if (c.thesisId !== revision.thesisId) throw bad(`claim ${c.id} belongs to another thesis`);
    if (c.addedRev !== revision.rev || c.retiredRev !== null) throw bad(`claim ${c.id} must be added live at rev ${revision.rev}`);
  }
  for (const e of evidence) if (e.thesisId !== revision.thesisId) throw bad(`evidence ${e.id} belongs to another thesis`);
  if (new Set(addClaims.map((c) => c.id)).size !== addClaims.length) throw bad("duplicate claim id");
  return { revision, addClaims, retireClaimIds: [...new Set(w.retireClaimIds)], evidence, status: w.status ?? "open" };
}

/**
 * The consistency rules both twins apply before writing. `thesis` is the current row (null for create) and
 * `claims` every claim already on it.
 */
export function checkWrite(thesis: LedgerThesis | null, claims: Pick<LedgerClaim, "id" | "retiredRev">[], w: ReturnType<typeof parseWrite>): void {
  const bad = (msg: string) => new ThesisStoreError(msg);
  const stale = (msg: string) => new ThesisConflictError(msg);
  if (thesis && thesis.status !== "open") throw stale(`thesis ${thesis.id} is ${thesis.status}`);
  const want = (thesis?.headRev ?? 0) + 1;
  if (w.revision.rev !== want) throw stale(`revision ${w.revision.rev} is not head + 1 (${want})`);
  const known = new Map(claims.map((c) => [c.id, c]));
  for (const c of w.addClaims) if (known.has(c.id)) throw bad(`claim ${c.id} already exists`);
  for (const id of w.retireClaimIds) if (known.get(id)?.retiredRev !== null) throw stale(`claim ${id} is not live on this thesis`);
  const added = new Set(w.addClaims.map((c) => c.id));
  for (const e of w.evidence) if (e.claimId !== null && !known.has(e.claimId) && !added.has(e.claimId)) throw bad(`evidence ${e.id} names an unknown claim`);
}

/** A claim breaks when contradicted (claim) or triggered (invalidation); each break is alerted once. */
export const ALERT_STATUSES = ["contradicted", "triggered"] as const;
export const isAlertStatus = (s: string) => (ALERT_STATUSES as readonly string[]).includes(s);
/**
 * A check to supported / clear ends the break, so the next break alerts again. Unknown (no reading) keeps the mark:
 * a data gap between two readings of the same break is not a new break.
 */
export const alertHealed = (s: string) => s === "supported" || s === "clear";

/**
 * Pure: when a claim's current break started, from its tape rows in (at, insertion) order. The first contradicts row
 * starts it; a gap through unknown writes no row, so it does not end it; a heal (a confirms row) ends it only for a
 * contradicts row ALERT_COOLDOWN_MS or more after the break's start, the alert mark's rule, so a claim flapping at its
 * level is one break until then. Null with no contradicts row.
 */
export function breakStart(rows: readonly Pick<LedgerEvidence, "at" | "polarity">[]): string | null {
  let start: string | null = null;
  let healed = false;
  for (const r of rows) {
    if (r.polarity === "confirms") healed = true;
    else if (r.polarity === "contradicts") {
      if (start === null || (healed && Date.parse(r.at) - Date.parse(start) >= ALERT_COOLDOWN_MS)) start = r.at;
      healed = false;
    }
  }
  return start;
}

/** How long an alerted break's mark outlives a heal, so a claim flapping at its level is not pushed every other pass. */
export const ALERT_COOLDOWN_MS = 6 * 3_600_000;

/**
 * Pure: does this check clear the claim's alert mark? Only once the cooldown since the alert has passed, on a heal
 * (alertHealed) or on a break straight out of a healed status; within the cooldown a heal and a new break are the
 * same alerted break. Unknown never clears it.
 */
export const clearsAlertMark = (prev: string, next: string, alertedAt: string | null, at: string): boolean =>
  alertedAt !== null && Date.parse(at) - Date.parse(alertedAt) >= ALERT_COOLDOWN_MS && (alertHealed(next) || (isAlertStatus(next) && alertHealed(prev)));

/** Merges a recheck outcome into a claim; throws when the status does not fit the claim's kind. */
export const applyCheck = (c: LedgerClaim, check: ClaimCheck): LedgerClaim => parseClaim({ ...c, ...check } as LedgerClaim);

const codeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
export const byUpdatedNewest = (a: LedgerThesis, b: LedgerThesis) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || codeUnit(a.id, b.id);

const KIND_ORDER = { invalidated: 0, triggered: 1, contradicted: 2, revised: 3 } as const;
/** recentChanges() order for both twins: newest first, then thesis id, kind, claim id. */
export const byChangeNewest = (a: ThesisChange, b: ThesisChange) =>
  Date.parse(b.at) - Date.parse(a.at) || codeUnit(a.thesisId, b.thesisId) || KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || codeUnit(a.claimId ?? "", b.claimId ?? "");

/** memory() for both twins, over the interface's own reads. */
export async function readMemory(s: ThesisStore, subject: ThesisSubject, opts: { revisions: number; evidence: number }): Promise<ThesisMemory | null> {
  const thesis = (await s.getOpen(subject)) ?? (await s.list({ subject, limit: 1 }))[0];
  if (!thesis) return null;
  const [claims, revisions, evidence] = await Promise.all([
    s.listClaims(thesis.id, { live: true }),
    s.listRevisions(thesis.id, { limit: Math.max(1, opts.revisions) }),
    opts.evidence > 0 ? s.listEvidence(thesis.id, { limit: opts.evidence }) : [],
  ]);
  return { thesis, head: revisions[0]!, claims, revisions: revisions.slice(0, Math.max(0, opts.revisions)), evidence };
}

let memory: MemoryThesisStore | null = null;
let pg: PgThesisStore | null = null;
/** The process-wide store: Postgres when a database is configured, else one in-memory store (dev, tests). */
export function thesisStore(hasDb: boolean = Boolean(databaseUrl())): ThesisStore {
  return hasDb ? (pg ??= new PgThesisStore()) : (memory ??= new MemoryThesisStore());
}
