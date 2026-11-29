import type { LedgerClaim, LedgerEvidence, LedgerThesis, LedgerThesisStatus, ThesisRevision, ThesisSubject } from "../../shared/thesisLedger.js";
import {
  applyCheck,
  byUpdatedNewest,
  checkWrite,
  DEFAULT_LIST_LIMIT,
  parseEvidence,
  parseSubject,
  parseWrite,
  readMemory,
  ThesisStoreError,
  type ClaimCheck,
  type RevisionWrite,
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
    if (this.theses.has(thesis.id)) throw new ThesisStoreError(`thesis ${thesis.id} already exists`);
    if (await this.getOpen(subject)) throw new ThesisStoreError(`${subject.kind} ${subject.key} already has an open thesis`);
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
    this.claims[i] = applyCheck(this.claims[i]!, check);
    return clone(this.claims[i]!);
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
