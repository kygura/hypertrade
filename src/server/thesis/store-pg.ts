import type { LedgerClaim, LedgerEvidence, LedgerThesis, LedgerThesisStatus, ThesisRevision, ThesisSubject } from "../../shared/thesisLedger.js";
import { pgDb, type Db } from "../platform/store-pg.js";
import {
  applyCheck,
  breakStart,
  clearsAlertMark,
  byChangeNewest,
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

// Postgres twin (db/migrations/031_thesis_ledger.sql, 032_thesis_claim_alerted.sql). Params stay scalars: jsonb goes
// in as `$N::text::jsonb` (postgres.js with fetch_types off would encode a jsonb-typed param twice), and there are no
// array params.

const J = (v: unknown) => JSON.stringify(v);
const iso = (d: unknown) => new Date(d as string).toISOString();
const isoOrNull = (d: unknown) => (d == null ? null : iso(d));
/** A bigint-safe row cap for `limit $N::int`. */
const cap = (n: number) => Math.min(Math.max(0, Math.floor(n)), 2_147_483_647);

const THESIS_COLS = "id, subject_kind, subject_key, status, stance, head_rev, created_at, updated_at";
const toThesis = (r: any): LedgerThesis => ({
  id: r.id, subject: { kind: r.subject_kind, key: r.subject_key }, status: r.status, stance: r.stance, headRev: r.head_rev, createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
});
const REVISION_COLS = "thesis_id, rev, at, author, run_id, stance, summary, reason";
const toRevision = (r: any): ThesisRevision => ({ thesisId: r.thesis_id, rev: r.rev, at: iso(r.at), author: r.author, runId: r.run_id, stance: r.stance, summary: r.summary, reason: r.reason });
const CLAIM_COLS = "id, thesis_id, kind, text, check_def, status, added_rev, retired_rev, checked_at, last_value";
const toClaim = (r: any): LedgerClaim => ({
  id: r.id, thesisId: r.thesis_id, text: r.text, check: r.check_def, addedRev: r.added_rev, retiredRev: r.retired_rev, checkedAt: isoOrNull(r.checked_at), lastValue: r.last_value ?? null,
  kind: r.kind, status: r.status,
});
const EVIDENCE_COLS = "id, thesis_id, claim_id, kind, polarity, at, run_id, note, source, dedupe_key";
const toEvidence = (r: any): LedgerEvidence => ({
  id: r.id, thesisId: r.thesis_id, claimId: r.claim_id, polarity: r.polarity, at: iso(r.at), runId: r.run_id, note: r.note, dedupeKey: r.dedupe_key, kind: r.kind, source: r.source,
});

async function insertEvidence(db: Db, e: LedgerEvidence): Promise<boolean> {
  const rows = await db.query(
    `insert into thesis_evidence (${EVIDENCE_COLS}) values ($1, $2, $3, $4, $5, $6::timestamptz, $7, $8, $9::text::jsonb, $10)
     on conflict do nothing returning id`,
    [e.id, e.thesisId, e.claimId, e.kind, e.polarity, e.at, e.runId, e.note, J(e.source), e.dedupeKey],
  );
  return rows.length > 0;
}

export class PgThesisStore implements ThesisStore {
  constructor(private readonly db: Db = pgDb()) {}

  async getOpen(subject: ThesisSubject) {
    const s = parseSubject(subject);
    const [r] = await this.db.query<any>(`select ${THESIS_COLS} from thesis_views where subject_kind = $1 and subject_key = $2 and status = 'open'`, [s.kind, s.key]);
    return r ? toThesis(r) : null;
  }

  async getById(id: string) {
    const [r] = await this.db.query<any>(`select ${THESIS_COLS} from thesis_views where id = $1`, [id]);
    return r ? toThesis(r) : null;
  }

  listOpen() {
    return this.list({ status: "open", limit: Number.MAX_SAFE_INTEGER });
  }

  async list({ subject, status, limit = DEFAULT_LIST_LIMIT }: Parameters<ThesisStore["list"]>[0] = {}) {
    const s = subject && parseSubject(subject);
    const rows = await this.db.query<any>(
      `select ${THESIS_COLS} from thesis_views
       where ($1::text is null or status = $1) and ($2::text is null or (subject_kind = $2 and subject_key = $3))
       order by updated_at desc, id collate "C" limit $4::int`,
      [status ?? null, s?.kind ?? null, s?.key ?? null, cap(limit)],
    );
    return rows.map(toThesis);
  }

  async create(thesis: { id: string; subject: ThesisSubject }, write: RevisionWrite) {
    const subject = parseSubject(thesis.subject);
    const w = parseWrite(write);
    if (w.revision.thesisId !== thesis.id) throw new ThesisStoreError("revision belongs to another thesis");
    checkWrite(null, [], w);
    const taken = () => new ThesisConflictError(`${subject.kind} ${subject.key} already has an open thesis, or thesis ${thesis.id} exists`);
    return this.db.tx(async (db) => {
      // The partial unique index is the backstop for two creates racing past this read (23505 → the same conflict).
      if ((await db.query(`select 1 from thesis_views where id = $1 or (subject_kind = $2 and subject_key = $3 and status = 'open')`, [thesis.id, subject.kind, subject.key])).length) throw taken();
      await db.query(
        `insert into thesis_views (${THESIS_COLS}) values ($1, $2, $3, 'open', $4, 1, $5::timestamptz, $5::timestamptz)`,
        [thesis.id, subject.kind, subject.key, w.revision.stance, w.revision.at],
      );
      return this.apply(db, w);
    }).catch((e) => {
      throw (e as { code?: unknown })?.code === "23505" ? taken() : e;
    });
  }

  async appendRevision(write: RevisionWrite) {
    const w = parseWrite(write);
    const id = w.revision.thesisId;
    return this.db.tx(async (db) => {
      const [t] = await db.query<any>(`select ${THESIS_COLS} from thesis_views where id = $1 for update`, [id]);
      if (!t) throw new ThesisStoreError(`thesis ${id} does not exist`);
      const claims = await db.query<any>(`select id, retired_rev from thesis_claims where thesis_id = $1`, [id]);
      checkWrite(toThesis(t), claims.map((c) => ({ id: c.id, retiredRev: c.retired_rev })), w);
      return this.apply(db, w);
    });
  }

  /** Inside the transaction, after checkWrite: the head row, the revision, its claims and its evidence. */
  private async apply(db: Db, w: ReturnType<typeof parseWrite>): Promise<LedgerThesis> {
    const { revision: r } = w;
    const [t] = await db.query<any>(
      `update thesis_views set head_rev = $2::int, stance = $3, status = $4, updated_at = $5::timestamptz where id = $1 returning ${THESIS_COLS}`,
      [r.thesisId, r.rev, r.stance, w.status, r.at],
    );
    await db.query(`insert into thesis_revisions (${REVISION_COLS}) values ($1, $2::int, $3::timestamptz, $4, $5, $6, $7, $8)`, [
      r.thesisId, r.rev, r.at, r.author, r.runId, r.stance, r.summary, r.reason,
    ]);
    for (const c of w.addClaims) {
      await db.query(
        `insert into thesis_claims (${CLAIM_COLS}) values ($1, $2, $3, $4, $5::text::jsonb, $6, $7::int, null, $8::timestamptz, $9::text::jsonb)`,
        [c.id, c.thesisId, c.kind, c.text, J(c.check), c.status, c.addedRev, c.checkedAt, c.lastValue === null ? null : J(c.lastValue)],
      );
    }
    for (const id of w.retireClaimIds) await db.query(`update thesis_claims set retired_rev = $3::int where id = $1 and thesis_id = $2 and retired_rev is null`, [id, r.thesisId, r.rev]);
    for (const e of w.evidence) await insertEvidence(db, e);
    return toThesis(t);
  }

  setClaimCheck(claimId: string, check: ClaimCheck) {
    return this.db.tx(async (db) => {
      const [r] = await db.query<any>(`select ${CLAIM_COLS}, alerted_at from thesis_claims where id = $1 for update`, [claimId]);
      if (!r) return null;
      const next = applyCheck(toClaim(r), check);
      const clear = clearsAlertMark(r.status, next.status, isoOrNull(r.alerted_at), next.checkedAt!);
      await db.query(
        `update thesis_claims set status = $2, checked_at = $3::timestamptz, last_value = $4::text::jsonb,
           alerted_at = case when $5::boolean then null else alerted_at end where id = $1`,
        [claimId, next.status, next.checkedAt, next.lastValue === null ? null : J(next.lastValue), clear],
      );
      return next;
    });
  }

  async pendingAlerts(thesisId: string) {
    const rows = await this.db.query<any>(
      `select ${CLAIM_COLS} from thesis_claims
       where thesis_id = $1 and retired_rev is null and status in ('contradicted', 'triggered') and alerted_at is null order by seq`,
      [thesisId],
    );
    return rows.map(toClaim);
  }

  async markAlerted(claimId: string, status: LedgerClaim["status"], at: string) {
    const rows = await this.db.query(`update thesis_claims set alerted_at = $3::timestamptz where id = $1 and status = $2 and alerted_at is null returning id`, [claimId, status, iso(at)]);
    return rows.length > 0;
  }

  async appendEvidence(evidence: LedgerEvidence) {
    const e = parseEvidence(evidence);
    const [ok] = await this.db.query<{ thesis: boolean; claim: boolean }>(
      `select exists(select 1 from thesis_views where id = $1) as thesis,
              ($2::text is null or exists(select 1 from thesis_claims where id = $2 and thesis_id = $1)) as claim`,
      [e.thesisId, e.claimId],
    );
    if (!ok!.thesis) throw new ThesisStoreError(`thesis ${e.thesisId} does not exist`);
    if (!ok!.claim) throw new ThesisStoreError(`evidence ${e.id} names an unknown claim`);
    return insertEvidence(this.db, e);
  }

  async setStatus(thesisId: string, status: Exclude<LedgerThesisStatus, "open">, at: string) {
    const [r] = await this.db.query<any>(`update thesis_views set status = $2, updated_at = $3::timestamptz where id = $1 returning ${THESIS_COLS}`, [thesisId, status, iso(at)]);
    return r ? toThesis(r) : null;
  }

  memory(subject: ThesisSubject, opts: { revisions: number; evidence: number }) {
    return readMemory(this, subject, opts);
  }

  async recentChanges(since: string) {
    const from = iso(since);
    const subject = (r: any): ThesisSubject => ({ kind: r.subject_kind, key: r.subject_key });
    const invalidated = await this.db.query<any>(
      `select ${THESIS_COLS} from thesis_views where status = 'invalidated' and updated_at >= $1::timestamptz`, [from],
    );
    // Per live claim still in a break, its tape rows in order; breakStart dates the break (a gap through unknown or a
    // heal inside the cooldown is the same break), then the window applies.
    const tape = await this.db.query<any>(
      `select c.id as claim_id, c.kind, c.check_def, c.status, c.last_value, e.at, e.polarity, t.id as thesis_id, t.subject_kind, t.subject_key, t.stance
       from thesis_evidence e join thesis_claims c on c.id = e.claim_id join thesis_views t on t.id = c.thesis_id
       where e.kind = 'tape' and c.retired_rev is null and c.status in ('contradicted', 'triggered')
       order by c.id, e.at, e.seq`,
      [],
    );
    const byClaim = new Map<string, any[]>();
    for (const r of tape) byClaim.set(r.claim_id, [...(byClaim.get(r.claim_id) ?? []), r]);
    const broken = [...byClaim.values()].flatMap((rows) => {
      const at = breakStart(rows.map((r) => ({ at: iso(r.at), polarity: r.polarity })));
      return at !== null && at >= from ? [{ ...rows[0], flip_at: at }] : [];
    });
    const revised = await this.db.query<any>(
      `select r.thesis_id, r.at, r.stance, p.stance as from_stance, t.subject_kind, t.subject_key
       from thesis_revisions r join thesis_revisions p on p.thesis_id = r.thesis_id and p.rev = r.rev - 1 join thesis_views t on t.id = r.thesis_id
       where r.author = 'agent' and r.at >= $1::timestamptz and r.stance <> p.stance`,
      [from],
    );
    const out: ThesisChange[] = [
      ...invalidated.map((r): ThesisChange => ({ kind: "invalidated", thesisId: r.id, subject: subject(r), at: iso(r.updated_at), stance: r.stance, from: null, claimId: null, check: null, value: null })),
      ...broken.map((r): ThesisChange => ({
        kind: r.status === "triggered" ? "triggered" : "contradicted", thesisId: r.thesis_id, subject: subject(r), at: iso(r.flip_at), stance: r.stance, from: null, claimId: r.claim_id, check: r.check_def, value: r.last_value ?? null,
      })),
      ...revised.map((r): ThesisChange => ({ kind: "revised", thesisId: r.thesis_id, subject: subject(r), at: iso(r.at), stance: r.stance, from: r.from_stance, claimId: null, check: null, value: null })),
    ];
    return out.sort(byChangeNewest);
  }

  async listClaims(thesisId: string, { live }: { live?: boolean } = {}) {
    const rows = await this.db.query<any>(
      `select ${CLAIM_COLS} from thesis_claims where thesis_id = $1 and ($2::boolean is null or (retired_rev is null) = $2::boolean) order by seq`,
      [thesisId, live ?? null],
    );
    return rows.map(toClaim);
  }

  async listEvidence(thesisId: string, { claimId, limit = DEFAULT_LIST_LIMIT }: { claimId?: string; limit?: number } = {}) {
    const rows = await this.db.query<any>(
      `select ${EVIDENCE_COLS} from thesis_evidence where thesis_id = $1 and ($2::text is null or claim_id = $2) order by at desc, seq desc limit $3::int`,
      [thesisId, claimId ?? null, cap(limit)],
    );
    return rows.map(toEvidence);
  }

  async listRevisions(thesisId: string, { limit = DEFAULT_LIST_LIMIT }: { limit?: number } = {}) {
    const rows = await this.db.query<any>(`select ${REVISION_COLS} from thesis_revisions where thesis_id = $1 order by rev desc limit $2::int`, [thesisId, cap(limit)]);
    return rows.map(toRevision);
  }
}
