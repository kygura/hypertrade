import { createHash, randomUUID } from "node:crypto";
import {
  RevisionInputSchema,
  THESIS_LIMITS,
  ThesisSubjectSchema,
  type LedgerClaim,
  type LedgerClaimStatus,
  type LedgerEvidence,
  type LedgerThesis,
  type RevisionInput,
  type RevisionInputRaw,
  type ThesisAuthor,
  type ThesisRevision,
  type ThesisSubject,
} from "../../shared/thesisLedger.js";
import { evaluateCheck, invalidationStatus, loadCheckData, type CheckDataDeps } from "../intel/thesis.js";
import { ThesisConflictError, type ThesisStore } from "./store.js";

// Thesis ledger rules. revise() is how a thesis is born and changed; recheck() evaluates every live claim against
// the tape with the Intel thesis checker (evaluateCheck) and writes what flipped; closeThesis() retires it. No LLM
// call anywhere: the clock, the id generator and the data loaders are injected.

export interface LedgerDeps {
  now(): Date;
  /** Ids for theses, claims and evidence. Default: crypto.randomUUID. */
  id?(): string;
}

/** What recheck needs to read the tape: loadCheckData's deps minus the clock (an Intel ThesisDeps satisfies it). */
export type RecheckEvalDeps = Omit<CheckDataDeps, "now">;

export type LedgerErrorCode = "retire_not_live" | "bad_claim_ref" | "no_invalidation" | "not_found" | "not_open" | "conflict";
/** A request the ledger refuses; nothing was written. `conflict`: another write got there first; re-read and retry. */
export class LedgerError extends Error {
  override readonly name = "LedgerError";
  constructor(readonly code: LedgerErrorCode, message: string) {
    super(message);
  }
}

/** A store write that lost a race (either twin's ThesisConflictError) becomes LedgerError conflict. */
async function orConflict<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if (e instanceof ThesisConflictError) throw new LedgerError("conflict", `${e.message}; the thesis changed since it was read: re-read it and retry`);
    throw e;
  }
}

/** Host lowercased (by URL), fragment and utm_* dropped, no trailing slash: the same page cited twice is one row. */
export function normalizeUrl(url: string): string {
  const u = new URL(url);
  u.hash = "";
  for (const k of [...u.searchParams.keys()]) if (k.toLowerCase().startsWith("utm_")) u.searchParams.delete(k);
  u.pathname = u.pathname.replace(/\/+$/, "") || "/";
  return u.toString();
}

/** One web source per (page, claim) per thesis. */
export const webDedupeKey = (url: string, claimId: string | null) => `web:${claimId ?? "-"}:${createHash("sha256").update(normalizeUrl(url)).digest("hex").slice(0, 32)}`;
/** One tape row per (claim, new status, observation time): re-running a pass over the same reading writes nothing. */
export const tapeDedupeKey = (claimId: string, status: LedgerClaimStatus, ts: string) => `tape:${claimId}:${status}:${ts}`;

export interface ReviseResult {
  thesis: LedgerThesis;
  revision: ThesisRevision;
  /** True when this call opened a new thesis (rev 1). */
  created: boolean;
  /** The claims this revision added, in `addClaims` order, with their new stable ids. */
  addedClaims: LedgerClaim[];
}

export interface ValidRevision {
  subject: ThesisSubject;
  input: RevisionInput;
  /** The subject's open thesis as read, and its live claims. */
  open: LedgerThesis | null;
  live: LedgerClaim[];
}

/**
 * The ledger's checks on a revision, read-only: throws a ZodError for a malformed input and a LedgerError when a
 * retired claim is not live on the thesis, the revision would leave no live invalidation claim, or an evidence claimRef
 * does not resolve. revise() runs exactly this; reviseThesis runs it before fetching any URL.
 */
export async function validateRevision(store: ThesisStore, subject: ThesisSubject, input: RevisionInputRaw): Promise<ValidRevision> {
  const sub = ThesisSubjectSchema.parse(subject);
  const inp = RevisionInputSchema.parse(input);
  const open = await store.getOpen(sub);
  const live = open ? await store.listClaims(open.id, { live: true }) : [];
  const liveIds = new Set(live.map((c) => c.id));
  const retire = new Set(inp.retireClaimIds);
  for (const r of retire) if (!liveIds.has(r)) throw new LedgerError("retire_not_live", `claim ${r} is not a live claim of this thesis`);
  const stays = [...live.filter((c) => !retire.has(c.id)), ...inp.addClaims];
  if (!stays.some((c) => c.kind === "invalidation")) throw new LedgerError("no_invalidation", "a living thesis needs at least one invalidation claim: what would prove it wrong");
  inp.evidence.forEach((e, i) => {
    // A retired claim can still be cited by the revision that retires it (the source is why it goes).
    const ok = e.claimRef === null || (typeof e.claimRef === "number" ? e.claimRef < inp.addClaims.length : liveIds.has(e.claimRef));
    if (!ok) throw new LedgerError("bad_claim_ref", `evidence[${i}].claimRef ${JSON.stringify(e.claimRef)} is neither a live claim id nor an index into addClaims`);
  });
  return { subject: sub, input: inp, open, live };
}

/**
 * Opens the subject's thesis at rev 1, or appends rev n + 1 to its open one. Throws a ZodError for a malformed
 * input and a LedgerError (nothing written) when a retired claim is not live on the thesis, an evidence claimRef
 * does not resolve, the revision would leave no live invalidation claim, or (conflict) another write changed the
 * subject's thesis between this call's read and its write.
 */
export async function revise(store: ThesisStore, subject: ThesisSubject, input: RevisionInputRaw, deps: LedgerDeps): Promise<ReviseResult> {
  const { subject: sub, input: inp, open, live } = await validateRevision(store, subject, input);
  const id = deps.id ?? randomUUID;
  const at = deps.now().toISOString();
  const liveIds = new Set(live.map((c) => c.id));
  const retire = new Set(inp.retireClaimIds);

  const thesisId = open?.id ?? id();
  const rev = (open?.headRev ?? 0) + 1;
  const addedClaims = inp.addClaims.map((c): LedgerClaim => ({ ...c, id: id(), thesisId, status: "unknown", addedRev: rev, retiredRev: null, checkedAt: null, lastValue: null }));

  const evidence = inp.evidence.map((e): LedgerEvidence => {
    // validateRevision resolved every claimRef: null, an index into addClaims, or a live claim id.
    const claimId = e.claimRef === null ? null : typeof e.claimRef === "number" ? addedClaims[e.claimRef]!.id : e.claimRef;
    return { id: id(), thesisId, claimId, kind: "web", polarity: e.polarity, at, runId: inp.runId, note: e.note, source: e.source, dedupeKey: webDedupeKey(e.source.url, claimId) };
  });

  const revision: ThesisRevision = { thesisId, rev, at, author: inp.author, runId: inp.runId, stance: inp.stance, summary: inp.summary, reason: inp.reason };
  const write = { revision, addClaims: addedClaims, retireClaimIds: [...retire], evidence };
  const thesis = await orConflict(open ? store.appendRevision(write) : store.create({ id: thesisId, subject: sub }, write));
  return { thesis, revision, created: !open, addedClaims };
}

export interface ClaimFlip {
  claimId: string;
  kind: LedgerClaim["kind"];
  text: string;
  from: LedgerClaimStatus;
  to: LedgerClaimStatus;
  /** The observation behind the new status; null when there was no reading. */
  value: number | string | null;
  /** When that observation was taken; null with no reading. */
  ts: string | null;
  /** The tape evidence row written for this flip; null for a flip to unknown, or when the row already existed. */
  evidenceId: string | null;
}

export interface RecheckResult {
  thesis: LedgerThesis;
  checkedAt: string;
  /** Claims whose status changed in this pass. Empty on a pass that changed nothing: alert from this, once. */
  flips: ClaimFlip[];
  /** True when this pass invalidated the thesis. */
  invalidated: boolean;
  /** Ids of the triggered invalidation claims behind it. */
  invalidatedBy: string[];
}

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/**
 * Re-evaluates every live claim of an open thesis from its saved check. Each status is stored; a status that
 * changed also gets one tape evidence row (confirms for → supported/clear, contradicts for → contradicted/triggered;
 * a flip to unknown has no observation to cite and writes none). A triggered invalidation claim invalidates the
 * thesis with a `system` revision naming the claim and the observed value. A thesis that is not open is returned
 * untouched. Throws LedgerError not_found.
 */
export async function recheck(store: ThesisStore, thesisId: string, evalDeps: RecheckEvalDeps, deps: LedgerDeps): Promise<RecheckResult> {
  const thesis = await store.getById(thesisId);
  if (!thesis) throw new LedgerError("not_found", `thesis ${thesisId} does not exist`);
  const now = deps.now();
  const checkedAt = now.toISOString();
  if (thesis.status !== "open") return { thesis, checkedAt, flips: [], invalidated: false, invalidatedBy: [] };
  const id = deps.id ?? randomUUID;

  const claims = await store.listClaims(thesisId, { live: true });
  const data = await loadCheckData({ ...evalDeps, now: () => now }, claims.map((c) => c.check));
  const flips: ClaimFlip[] = [];
  const triggered: Array<{ claim: LedgerClaim; value: number | string | null; ts: string | null }> = [];
  for (const c of claims) {
    const r = evaluateCheck(c.check, data);
    const to: LedgerClaimStatus = c.kind === "invalidation" ? invalidationStatus(r.status) : r.status;
    const value = r.evidence?.value ?? null;
    const ts = r.evidence?.ts ?? null;
    if (to !== c.status) {
      let evidenceId: string | null = null;
      if (to !== "unknown" && r.evidence) {
        const row: LedgerEvidence = {
          id: id(), thesisId, claimId: c.id, kind: "tape", polarity: to === "supported" || to === "clear" ? "confirms" : "contradicts",
          at: checkedAt, runId: null, note: clip(`${c.status} → ${to}`, THESIS_LIMITS.note), source: r.evidence, dedupeKey: tapeDedupeKey(c.id, to, r.evidence.ts),
        };
        // Evidence before the status: a crash between the two repeats the flip next pass, and the dedupe key keeps
        // the tape row single (evidenceId is then null). Alerting does not read flips: it reads the claim's durable
        // alert mark (ThesisStore.pendingAlerts), so the repeated flip is still alerted exactly once.
        if (await store.appendEvidence(row)) evidenceId = row.id;
      }
      flips.push({ claimId: c.id, kind: c.kind, text: c.text, from: c.status, to, value, ts, evidenceId });
    }
    await store.setClaimCheck(c.id, { status: to, checkedAt, lastValue: value } as Pick<LedgerClaim, "status" | "checkedAt" | "lastValue">);
    if (to === "triggered") triggered.push({ claim: c, value, ts });
  }

  if (!triggered.length) return { thesis, checkedAt, flips, invalidated: false, invalidatedBy: [] };
  const [head] = await store.listRevisions(thesisId, { limit: 1 });
  const reason = triggered.map((t) => `"${t.claim.text}" triggered (observed ${t.value ?? "n/a"}${t.ts ? ` at ${t.ts}` : ""})`).join("; ");
  const invalidated = await store.appendRevision({
    revision: { thesisId, rev: thesis.headRev + 1, at: checkedAt, author: "system", runId: null, stance: thesis.stance, summary: head!.summary, reason: clip(`Invalidated: ${reason}`, THESIS_LIMITS.reason) },
    addClaims: [],
    retireClaimIds: [],
    evidence: [],
    status: "invalidated",
  });
  return { thesis: invalidated, checkedAt, flips, invalidated: true, invalidatedBy: triggered.map((t) => t.claim.id) };
}

/** Closes an open thesis with a final revision that records why. Throws LedgerError not_found / not_open / conflict. */
export async function closeThesis(store: ThesisStore, thesisId: string, reason: string, deps: LedgerDeps & { author?: ThesisAuthor }): Promise<LedgerThesis> {
  const thesis = await store.getById(thesisId);
  if (!thesis) throw new LedgerError("not_found", `thesis ${thesisId} does not exist`);
  if (thesis.status !== "open") throw new LedgerError("not_open", `thesis ${thesisId} is ${thesis.status}`);
  const [head] = await store.listRevisions(thesisId, { limit: 1 });
  return orConflict(
    store.appendRevision({
      revision: { thesisId, rev: thesis.headRev + 1, at: deps.now().toISOString(), author: deps.author ?? "operator", runId: null, stance: thesis.stance, summary: head!.summary, reason },
      addClaims: [],
      retireClaimIds: [],
      evidence: [],
      status: "closed",
    }),
  );
}
