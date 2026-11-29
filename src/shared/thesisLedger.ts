import { z } from "zod";
import { AgentSourceSchema } from "./agentRecords.js";
import { canonicalCoin } from "./assetClass.js";
import { AssetSchema, HttpsUrlSchema, ThesisCheckSchema, ThesisClaimSchema, ThesisEvidenceSchema, ThesisSchema } from "./intel.js";

// Thesis ledger contract: one living thesis per subject (an asset or a theme), revised by an agent or the operator.
// Revisions and evidence are append-only; claims keep a stable id from the revision that added them to the one that
// retired them. Code evaluates every claim's check against the tape (src/server/thesis/ledger.ts): no LLM call ever
// sets a status. Distinct from `intel_theses` (frozen operator text) and `agent_records` (one-shot agent claims).

const Iso = z.string().datetime({ offset: true });
const Id = z.string().min(1).max(80);
const RunId = z.string().trim().min(1).max(120);

export const THESIS_LIMITS = { summary: 2000, reason: 1000, claimText: 600, note: 500, addClaims: 12, retireClaims: 50, evidence: 30 } as const;

/**
 * Asset key: the coin symbol as elsewhere in the app (AssetSchema), canonicalised to Hyperliquid's spelling
 * (canonicalCoin: "eth" → "ETH", "XYZ:tsla" → "xyz:TSLA") so every entry point names one subject one way.
 * Theme key: a lowercase slug ("eth-etf-flows").
 */
export const ThesisSubjectSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("asset"), key: AssetSchema.min(1).transform(canonicalCoin) }).strict(),
  z.object({ kind: z.literal("theme"), key: z.string().max(64).regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "theme key must be a lowercase slug") }).strict(),
]);
export type ThesisSubject = z.infer<typeof ThesisSubjectSchema>;

export const THESIS_STATUSES = ["open", "invalidated", "closed"] as const;
export const LedgerThesisStatusSchema = z.enum(THESIS_STATUSES);
export type LedgerThesisStatus = z.infer<typeof LedgerThesisStatusSchema>;

export const ThesisStanceSchema = z.enum(["long", "short", "neutral"]);
export type ThesisStance = z.infer<typeof ThesisStanceSchema>;

export const ThesisAuthorSchema = z.enum(["agent", "operator", "system"]);
export type ThesisAuthor = z.infer<typeof ThesisAuthorSchema>;

/** The living view. `stance` and `headRev` mirror the head revision. At most one `open` thesis per subject. */
export const LedgerThesisSchema = z.object({
  id: Id,
  subject: ThesisSubjectSchema,
  status: LedgerThesisStatusSchema,
  stance: ThesisStanceSchema,
  headRev: z.number().int().min(1),
  createdAt: Iso,
  updatedAt: Iso,
});
export type LedgerThesis = z.infer<typeof LedgerThesisSchema>;

/** Append-only: rev 1..n per thesis. `reason` says what changed and why. */
export const ThesisRevisionSchema = z.object({
  thesisId: Id,
  rev: z.number().int().min(1),
  at: Iso,
  author: ThesisAuthorSchema,
  /** The research run that produced this revision; null for operator and system revisions. */
  runId: RunId.nullable(),
  stance: ThesisStanceSchema,
  summary: z.string().trim().min(1).max(THESIS_LIMITS.summary),
  reason: z.string().trim().min(1).max(THESIS_LIMITS.reason),
});
export type ThesisRevision = z.infer<typeof ThesisRevisionSchema>;

/** The existing enums (intel.ts): a claim is supported/contradicted/unknown, an invalidation is triggered/clear/unknown. */
export const ClaimStatusSchema = ThesisClaimSchema.shape.status;
export const InvalidationStatusSchema = ThesisSchema.shape.invalidation.element.shape.status.unwrap();
export type LedgerClaimStatus = z.infer<typeof ClaimStatusSchema> | z.infer<typeof InvalidationStatusSchema>;

const ClaimBase = z.object({
  /** Stable for the claim's whole life, across revisions. */
  id: Id,
  thesisId: Id,
  text: z.string().trim().min(1).max(THESIS_LIMITS.claimText),
  /** For an invalidation the check is TRUE when the thesis is invalidated. */
  check: ThesisCheckSchema,
  addedRev: z.number().int().min(1),
  /** The revision that retired it; null while live. */
  retiredRev: z.number().int().min(1).nullable(),
  checkedAt: Iso.nullable(),
  /** The observation behind the last check (ThesisEvidence.value). */
  lastValue: ThesisEvidenceSchema.shape.value,
});
export const LedgerClaimSchema = z.discriminatedUnion("kind", [
  ClaimBase.extend({ kind: z.literal("claim"), status: ClaimStatusSchema }),
  ClaimBase.extend({ kind: z.literal("invalidation"), status: InvalidationStatusSchema }),
]);
export type LedgerClaim = z.infer<typeof LedgerClaimSchema>;
export type LedgerClaimKind = LedgerClaim["kind"];

export const EvidencePolaritySchema = z.enum(["confirms", "contradicts", "neutral"]);
export type EvidencePolarity = z.infer<typeof EvidencePolaritySchema>;

export const EVIDENCE_RECORD_TABLES = ["agent_records", "extreme_events", "intel_research"] as const;
export const EvidenceRecordRefSchema = z.object({ table: z.enum(EVIDENCE_RECORD_TABLES), id: z.string().min(1).max(200) }).strict();

const EvidenceBase = z.object({
  id: Id,
  thesisId: Id,
  /** Null: evidence about the thesis as a whole. */
  claimId: Id.nullable(),
  polarity: EvidencePolaritySchema,
  at: Iso,
  runId: RunId.nullable(),
  note: z.string().trim().max(THESIS_LIMITS.note),
  /** Unique per thesis: appending the same key again is a no-op. */
  dedupeKey: z.string().min(1).max(300),
});
/**
 * The server's own fetch of a web source at revise time (src/server/thesis/urlCheck.ts): the final HTTP status (null
 * when refused, timed out or unreachable) and when. Optional: rows written before the check, or past its budget, have neither.
 */
const UrlCheckFields = { httpStatus: z.number().int().min(100).max(599).nullable().optional(), checkedAt: Iso.optional() };
/** A web evidence source; `observed` is true only when the server itself got a 2xx page for the URL. */
export const LedgerWebSourceSchema = AgentSourceSchema.extend(UrlCheckFields);
export type LedgerWebSource = z.infer<typeof LedgerWebSourceSchema>;

/** Append-only. `kind` picks the `source` shape: a web source, a tape observation, or a pointer to a stored record. */
export const LedgerEvidenceSchema = z.discriminatedUnion("kind", [
  EvidenceBase.extend({ kind: z.literal("web"), source: LedgerWebSourceSchema }),
  EvidenceBase.extend({ kind: z.literal("tape"), source: ThesisEvidenceSchema }),
  EvidenceBase.extend({ kind: z.literal("record"), source: EvidenceRecordRefSchema }),
]);
export type LedgerEvidence = z.infer<typeof LedgerEvidenceSchema>;
export type LedgerEvidenceKind = LedgerEvidence["kind"];

const NewClaimSchema = z.object({ kind: z.enum(["claim", "invalidation"]), text: ClaimBase.shape.text, check: ThesisCheckSchema }).strict();
const RevisionEvidenceSchema = z
  .object({
    /** An existing live claim's id (string), an index into `addClaims` (number), or null for the thesis as a whole. */
    claimRef: z.union([Id, z.number().int().min(0).max(THESIS_LIMITS.addClaims - 1)]).nullable().default(null),
    polarity: EvidencePolaritySchema,
    source: z
      .object({
        url: HttpsUrlSchema,
        title: z.string().trim().max(300),
        ts: Iso.nullable().default(null),
        /** Set by the server (service.ts stamps it from its own fetch), never by the submitter: parseRevisionBody overwrites it. */
        observed: z.boolean().default(false),
        ...UrlCheckFields,
      })
      .strict(),
    note: EvidenceBase.shape.note.default(""),
  })
  .strict();

/** What an agent (or the operator) submits to revise a subject's thesis. Trust boundary: strict and bounded. */
export const RevisionInputSchema = z
  .object({
    stance: ThesisStanceSchema,
    summary: ThesisRevisionSchema.shape.summary,
    reason: ThesisRevisionSchema.shape.reason,
    runId: RunId.nullable().default(null),
    author: ThesisAuthorSchema.exclude(["system"]),
    addClaims: z.array(NewClaimSchema).max(THESIS_LIMITS.addClaims).default([]),
    retireClaimIds: z.array(Id).max(THESIS_LIMITS.retireClaims).default([]),
    evidence: z.array(RevisionEvidenceSchema).max(THESIS_LIMITS.evidence).default([]),
  })
  .strict();
/** Parsed (defaults applied). */
export type RevisionInput = z.infer<typeof RevisionInputSchema>;
/** As submitted (defaults optional). */
export type RevisionInputRaw = z.input<typeof RevisionInputSchema>;

/** The operator's view for POST /api/thesis/asset/:coin/draft: free text the Intel extraction turns into claims. */
export const ThesisDraftRequestSchema = z.object({ text: z.string().trim().min(1).max(THESIS_LIMITS.summary), stance: ThesisStanceSchema }).strict();
export type ThesisDraftRequest = z.infer<typeof ThesisDraftRequestSchema>;

/** A revision preview, not written: `input` goes back unchanged to /revise when the operator confirms. */
export const ThesisDraftSchema = z.object({
  input: RevisionInputSchema.pick({ stance: true, summary: true, reason: true }).extend({
    addClaims: z.array(NewClaimSchema).max(THESIS_LIMITS.addClaims),
    retireClaimIds: z.array(Id).max(THESIS_LIMITS.retireClaims),
  }),
  /** Extracted claims left out past the addClaims cap. */
  left: z.number().int().min(0),
  /** False: the ledger would refuse it (no_invalidation), so there is nothing to confirm. */
  hasInvalidation: z.boolean(),
});
export type ThesisDraft = z.infer<typeof ThesisDraftSchema>;

/** What an agent reads back before its next run. `revisions` and `evidence` are newest first, capped by the caller. */
export const ThesisMemorySchema = z.object({
  thesis: LedgerThesisSchema,
  head: ThesisRevisionSchema,
  /** Live (not retired) claims, oldest first. */
  claims: z.array(LedgerClaimSchema),
  revisions: z.array(ThesisRevisionSchema),
  evidence: z.array(LedgerEvidenceSchema),
});
export type ThesisMemory = z.infer<typeof ThesisMemorySchema>;
