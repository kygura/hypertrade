import type { LedgerClaim, LedgerEvidence, LedgerThesis, LedgerThesisStatus, ThesisRevision, ThesisSubject } from "../../shared/thesisLedger.js";
import {
  applyCheck,
  breakStart,
  clearsAlertMark,
  isAlertStatus,
  byChangeNewest,
  byUpdatedNewest,
  checkWrite,
  DEFAULT_LIST_LIMIT,
  parseEvidence,
  parseSubject,
  parseWrite,
  readMemory,
  ThesisConflictError,
  ThesisStoreError,
  type ClaimCheck,
  type RevisionWrite,
  type ThesisChange,
  type ThesisStore,
} from "./store.js";

const clone = <T>(v: T): T => structuredClone(v);
const iso = (s: string) => new Date(s).toISOString();
const same = (a: ThesisSubject, b: ThesisSubject) => a.kind === b.kind && a.key === b.key;

/** In-memory twin of PgThesisStore (dev without a database, tests). Arrays keep insertion order. */
export class MemoryThesisStore implements ThesisStore {
  private theses = new Map<string, LedgerThesis>();
  private revisions: ThesisRevision[] = [];
  private claims: LedgerClaim[] = [];
  private evidence: LedgerEvidence[] = [];
  /** Claim id → when its current break was alerted (thesis_claims.alerted_at). */
  private alerted = new Map<string, string>();

  async getOpen(subject: ThesisSubject) {
    const s = parseSubject(subject);
    const t = [...this.theses.values()].find((x) => x.status === "open" && same(x.subject, s));
    return t ? clone(t) : null;
  }

  async getById(id: string) {
    const t = this.theses.get(id);
    return t ? clone(t) : null;
  }

  listOpen() {
    return this.list({ status: "open", limit: Number.MAX_SAFE_INTEGER });
  }

  async list({ subject, status, limit = DEFAULT_LIST_LIMIT }: Parameters<ThesisStore["list"]>[0] = {}) {
    const s = subject && parseSubject(subject);
    return [...this.theses.values()]
      .filter((t) => (!status || t.status === status) && (!s || same(t.subject, s)))
      .sort(byUpdatedNewest)
      .slice(0, Math.max(0, limit))
      .map(clone);
  }

  async create(thesis: { id: string; subject: ThesisSubject }, write: RevisionWrite) {
    const subject = parseSubject(thesis.subject);
    const w = parseWrite(write);
    if (w.revision.thesisId !== thesis.id) throw new ThesisStoreError("revision belongs to another thesis");
    // Check and apply with no await between them, so two interleaved creates cannot both pass (the pg twin's unique index).
    if (this.theses.has(thesis.id)) throw new ThesisConflictError(`thesis ${thesis.id} already exists`);
    if ([...this.theses.values()].some((x) => x.status === "open" && same(x.subject, subject))) throw new ThesisConflictError(`${subject.kind} ${subject.key} already has an open thesis`);
    checkWrite(null, [], w);
    return this.apply({ id: thesis.id, subject, status: "open", stance: w.revision.stance, headRev: 0, createdAt: w.revision.at, updatedAt: w.revision.at }, w);
  }

  async appendRevision(write: RevisionWrite) {
    const w = parseWrite(write);
    const t = this.theses.get(w.revision.thesisId);
    if (!t) throw new ThesisStoreError(`thesis ${w.revision.thesisId} does not exist`);
    checkWrite(t, this.claims.filter((c) => c.thesisId === t.id), w);
    return this.apply(t, w);
  }

  /** Every check has passed: nothing below can fail halfway. */
  private apply(t: LedgerThesis, w: ReturnType<typeof parseWrite>): LedgerThesis {
    const { revision: r } = w;
    const next: LedgerThesis = { ...t, headRev: r.rev, stance: r.stance, status: w.status, updatedAt: r.at };
    this.theses.set(t.id, next);
    this.revisions.push(r);
    this.claims.push(...w.addClaims);
    for (const c of this.claims) if (c.thesisId === t.id && w.retireClaimIds.includes(c.id)) c.retiredRev = r.rev;
    for (const e of w.evidence) this.insertEvidence(e);
    return clone(next);
  }

  private insertEvidence(e: LedgerEvidence): boolean {
    if (this.evidence.some((x) => x.id === e.id || (x.thesisId === e.thesisId && x.dedupeKey === e.dedupeKey))) return false;
    this.evidence.push(e);
    return true;
  }

  async setClaimCheck(claimId: string, check: ClaimCheck) {
    const i = this.claims.findIndex((c) => c.id === claimId);
    if (i < 0) return null;
    const prev = this.claims[i]!.status;
    this.claims[i] = applyCheck(this.claims[i]!, check);
    if (clearsAlertMark(prev, this.claims[i]!.status, this.alerted.get(claimId) ?? null, this.claims[i]!.checkedAt!)) this.alerted.delete(claimId);
    return clone(this.claims[i]!);
  }

  async pendingAlerts(thesisId: string) {
    return this.claims.filter((c) => c.thesisId === thesisId && c.retiredRev === null && isAlertStatus(c.status) && !this.alerted.has(c.id)).map(clone);
  }

  async markAlerted(claimId: string, status: LedgerClaim["status"], at: string) {
    const c = this.claims.find((x) => x.id === claimId);
    if (!c || c.status !== status || this.alerted.has(claimId)) return false;
    this.alerted.set(claimId, iso(at));
    return true;
  }

  async appendEvidence(evidence: LedgerEvidence) {
    const e = parseEvidence(evidence);
    if (!this.theses.has(e.thesisId)) throw new ThesisStoreError(`thesis ${e.thesisId} does not exist`);
    if (e.claimId !== null && !this.claims.some((c) => c.id === e.claimId && c.thesisId === e.thesisId)) throw new ThesisStoreError(`evidence ${e.id} names an unknown claim`);
    return this.insertEvidence(e);
  }

  async setStatus(thesisId: string, status: Exclude<LedgerThesisStatus, "open">, at: string) {
    const t = this.theses.get(thesisId);
    if (!t) return null;
    const next = { ...t, status, updatedAt: iso(at) };
    this.theses.set(thesisId, next);
    return clone(next);
  }

  memory(subject: ThesisSubject, opts: { revisions: number; evidence: number }) {
    return readMemory(this, subject, opts);
  }

  async recentChanges(since: string) {
    const from = Date.parse(iso(since));
    const out: ThesisChange[] = [];
    for (const t of this.theses.values()) {
      if (t.status !== "invalidated" || Date.parse(t.updatedAt) < from) continue;
      out.push({ kind: "invalidated", thesisId: t.id, subject: t.subject, at: t.updatedAt, stance: t.stance, from: null, claimId: null, check: null, value: null });
    }
    for (const c of this.claims) {
      if (c.retiredRev !== null || (c.status !== "contradicted" && c.status !== "triggered")) continue;
      // When the current break started (breakStart): a gap through unknown or a heal inside the cooldown is the same break.
      const at = breakStart(
        this.evidence
          .map((e, seq) => ({ e, seq }))
          .filter(({ e }) => e.claimId === c.id && e.kind === "tape")
          .sort((a, b) => Date.parse(a.e.at) - Date.parse(b.e.at) || a.seq - b.seq)
          .map(({ e }) => e),
      );
      const t = this.theses.get(c.thesisId);
      if (at !== null && Date.parse(at) >= from && t) out.push({ kind: c.status === "triggered" ? "triggered" : "contradicted", thesisId: t.id, subject: t.subject, at, stance: t.stance, from: null, claimId: c.id, check: c.check, value: c.lastValue });
    }
    for (const r of this.revisions) {
      if (r.author !== "agent" || r.rev < 2 || Date.parse(r.at) < from) continue;
      const prev = this.revisions.find((x) => x.thesisId === r.thesisId && x.rev === r.rev - 1);
      const t = this.theses.get(r.thesisId);
      if (prev && t && prev.stance !== r.stance) out.push({ kind: "revised", thesisId: t.id, subject: t.subject, at: r.at, stance: r.stance, from: prev.stance, claimId: null, check: null, value: null });
    }
    return clone(out.sort(byChangeNewest));
  }

  async listClaims(thesisId: string, { live }: { live?: boolean } = {}) {
    return this.claims.filter((c) => c.thesisId === thesisId && (live === undefined || (c.retiredRev === null) === live)).map(clone);
  }

  async listEvidence(thesisId: string, { claimId, limit = DEFAULT_LIST_LIMIT }: { claimId?: string; limit?: number } = {}) {
    return this.evidence
      .map((e, seq) => ({ e, seq }))
      .filter(({ e }) => e.thesisId === thesisId && (claimId === undefined || e.claimId === claimId))
      .sort((a, b) => Date.parse(b.e.at) - Date.parse(a.e.at) || b.seq - a.seq)
      .slice(0, Math.max(0, limit))
      .map(({ e }) => clone(e));
  }

  async listRevisions(thesisId: string, { limit = DEFAULT_LIST_LIMIT }: { limit?: number } = {}) {
    return this.revisions
      .filter((r) => r.thesisId === thesisId)
      .sort((a, b) => b.rev - a.rev)
      .slice(0, Math.max(0, limit))
      .map(clone);
  }
}
