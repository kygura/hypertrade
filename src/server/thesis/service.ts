import { z } from "zod";
import {
  LedgerThesisStatusSchema,
  RevisionInputSchema,
  THESIS_LIMITS,
  type RevisionInput,
  type ThesisDraft,
  type ThesisDraftRequest,
  ThesisSubjectSchema,
  type LedgerClaim,
  type LedgerThesis,
  type ThesisAuthor,
  type ThesisMemory,
  type ThesisRevision,
  type ThesisSubject,
} from "../../shared/thesisLedger.js";
import type { ExtractResult } from "../intel/thesis.js";
import { revise, validateRevision, type LedgerDeps, type ReviseResult } from "./ledger.js";
import type { ThesisStore } from "./store.js";
import { checkUrls, type UrlSeen } from "./urlCheck.js";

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
 * a web source was actually seen (`observed`, `httpStatus` and `checkedAt` are reset here; reviseThesis stamps them
 * from the server's own fetch).
 */
export function parseRevisionBody(raw: unknown, author: Exclude<ThesisAuthor, "system">) {
  const o: Record<string, unknown> = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...(raw as Record<string, unknown>) } : {};
  if (Array.isArray(o.evidence)) {
    o.evidence = o.evidence.map((e) => {
      const src = e && typeof e === "object" ? (e as { source?: unknown }).source : null;
      if (!src || typeof src !== "object") return e;
      const { httpStatus: _s, checkedAt: _c, ...rest } = src as Record<string, unknown>;
      return { ...(e as object), source: { ...rest, observed: false } };
    });
  }
  return RevisionInputSchema.safeParse({ ...o, author });
}

/** Fetches web evidence URLs server-side (urlCheck.ts); a URL missing from the map was not checked. */
export type UrlChecker = (urls: string[]) => Promise<Map<string, UrlSeen>>;
export const defaultUrlChecker =
  (now: () => Date): UrlChecker =>
  (urls) =>
    checkUrls(urls, { now });

/** Distinct URLs fetched per host per revision; further URLs on that host stay unobserved. */
export const URLS_PER_HOST = 3;

/** Pure: the distinct URLs to fetch, in order, at most URLS_PER_HOST per host. */
export function urlsToCheck(urls: readonly string[]): string[] {
  const perHost = new Map<string, number>();
  return [...new Set(urls)].filter((u) => {
    const host = new URL(u).host;
    const n = perHost.get(host) ?? 0;
    perHost.set(host, n + 1);
    return n < URLS_PER_HOST;
  });
}

/** Stamps each web source from the checker: observed only on the server's own 2xx page, plus the status and time. */
export async function stampSources(input: RevisionInput, check: UrlChecker): Promise<RevisionInput> {
  if (!input.evidence.length) return input;
  const seen = await check(urlsToCheck(input.evidence.map((e) => e.source.url)));
  return {
    ...input,
    evidence: input.evidence.map((e) => {
      const s = seen.get(e.source.url);
      return s ? { ...e, source: { ...e.source, observed: s.observed, httpStatus: s.status, checkedAt: s.at } } : { ...e, source: { ...e.source, observed: false } };
    }),
  };
}

/**
 * The ledger's revise behind the URL stamp. The ledger's checks run first, so a refused revision fetches nothing.
 * Without `checkUrls` every web source stays unobserved.
 */
export async function reviseThesis(store: ThesisStore, subject: ThesisSubject, input: RevisionInput, deps: LedgerDeps & { checkUrls?: UrlChecker }): Promise<ReviseResult> {
  await validateRevision(store, subject, input);
  const stamped = deps.checkUrls ? await stampSources(input, deps.checkUrls) : input;
  return revise(store, subject, stamped, deps);
}

/** Runs the Intel thesis extraction (intel/thesis.ts extractThesis: fail-closed, capped) on the operator's text. */
export type ThesisExtractor = (text: string) => Promise<ExtractResult>;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * Pure: an extraction as a RevisionInput preview. The operator's text replaces the view, so every live claim of the
 * open thesis is retired; invalidations go first (an invalidation without a catalog check gets `unknown`), claims and
 * assumptions fill the rest up to the addClaims cap, and what does not fit is counted in `left`.
 */
export function draftFromExtraction(ex: Extract<ExtractResult, { ok: true }>["extraction"], req: ThesisDraftRequest, liveClaimIds: string[]): ThesisDraft {
  const inval = ex.invalidation.map((i) => ({ kind: "invalidation" as const, text: i.text, check: i.check ?? { kind: "unknown" as const, reason: "no catalog check expresses it" } }));
  const claims = ex.claims.map((c) => ({ kind: "claim" as const, text: c.kind === "assumption" ? clip(`assumes: ${c.text}`, THESIS_LIMITS.claimText) : c.text, check: c.check }));
  const all = [...inval, ...claims];
  const addClaims = all.slice(0, THESIS_LIMITS.addClaims);
  const open = liveClaimIds.length > 0;
  return {
    input: {
      stance: req.stance,
      summary: req.text,
      reason: open ? "operator revised the view from the coin page" : "operator opened the thesis from the coin page",
      addClaims,
      retireClaimIds: liveClaimIds.slice(0, THESIS_LIMITS.retireClaims),
    },
    left: all.length - addClaims.length,
    hasInvalidation: addClaims.some((c) => c.kind === "invalidation"),
  };
}

/** POST /api/thesis/asset/:coin/draft: extraction → preview, nothing written. */
export async function draftRevision(store: ThesisStore, subject: ThesisSubject, req: ThesisDraftRequest, extract: ThesisExtractor): Promise<{ ok: true; draft: ThesisDraft } | { ok: false; error: string }> {
  const open = await store.getOpen(subject);
  const [ex, live] = await Promise.all([extract(`Coin: ${subject.key}\n${req.text}`), open ? store.listClaims(open.id, { live: true }) : Promise.resolve([])]);
  if (!ex.ok) return { ok: false, error: ex.error };
  return { ok: true, draft: draftFromExtraction(ex.extraction, req, live.map((c) => c.id)) };
}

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
