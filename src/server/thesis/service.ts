import { z } from "zod";
import {
  LedgerThesisStatusSchema,
  RevisionInputSchema,
  ThesisSubjectSchema,
  type LedgerClaim,
  type LedgerThesis,
  type ThesisAuthor,
  type ThesisMemory,
  type ThesisRevision,
  type ThesisSubject,
} from "../../shared/thesisLedger.js";
import { revise, type LedgerDeps, type ReviseResult } from "./ledger.js";
import type { ThesisStore } from "./store.js";

// What the HTTP routes (routes/thesis.ts) and the MCP tools (mcp/thesis.ts) share, so both parse, stamp and read the same way.

/** The agent's read-back window (docs/THESIS.md): recent revisions and evidence, newest first. */
export const MEMORY_WINDOW = { revisions: 10, evidence: 40 } as const;
export const MAX_LIST = 200;

export const ListArgsSchema = z.object({ status: LedgerThesisStatusSchema.optional(), limit: z.coerce.number().int().min(1).max(MAX_LIST).optional() }).strict();
export type ListArgs = z.infer<typeof ListArgsSchema>;

export interface ThesisListItem {
  thesis: LedgerThesis;
  head: ThesisRevision;
  /** Live claims, oldest first. */
  claims: LedgerClaim[];
}

/** Subject from path or tool arguments; a ZodError names the bad part. */
export const parseSubject = (kind: unknown, key: unknown): ThesisSubject => ThesisSubjectSchema.parse({ kind, key });

/**
 * Parses a submitted revision. The caller never decides who wrote it (`author` is stamped from the credential) or whether
 * a web source was actually seen (`observed` is forced false: nothing here sees the URL).
 */
export function parseRevisionBody(raw: unknown, author: Exclude<ThesisAuthor, "system">) {
  const o: Record<string, unknown> = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...(raw as Record<string, unknown>) } : {};
  if (Array.isArray(o.evidence)) {
    o.evidence = o.evidence.map((e) => {
      const src = e && typeof e === "object" ? (e as { source?: unknown }).source : null;
      return src && typeof src === "object" ? { ...(e as object), source: { ...(src as object), observed: false } } : e;
    });
  }
  return RevisionInputSchema.safeParse({ ...o, author });
}

export const reviseThesis = (store: ThesisStore, subject: ThesisSubject, input: z.infer<typeof RevisionInputSchema>, deps: LedgerDeps): Promise<ReviseResult> => revise(store, subject, input, deps);

export const readMemory = (store: ThesisStore, subject: ThesisSubject): Promise<ThesisMemory | null> => store.memory(subject, MEMORY_WINDOW);

/** Theses newest first with head revision and live claims. A thesis without a head row (cannot happen) is skipped. */
export async function listTheses(store: ThesisStore, args: ListArgs): Promise<{ items: ThesisListItem[] }> {
  const theses = await store.list({ ...(args.status ? { status: args.status } : {}), ...(args.limit ? { limit: args.limit } : {}) });
  const items = await Promise.all(
    theses.map(async (thesis) => {
      const [[head], claims] = await Promise.all([store.listRevisions(thesis.id, { limit: 1 }), store.listClaims(thesis.id, { live: true })]);
      return head ? { thesis, head, claims } : null;
    }),
  );
  return { items: items.filter((i): i is ThesisListItem => i !== null) };
}
