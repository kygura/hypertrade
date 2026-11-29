import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import { ThesisDraftRequestSchema } from "../../shared/thesisLedger.js";
import { hasSession } from "../auth.js";
import { extractThesis } from "../intel/thesis.js";
import { LedgerError, closeThesis, type LedgerErrorCode } from "../thesis/ledger.js";
import {
  ListArgsSchema, defaultUrlChecker, draftRevision, listTheses, parseRevisionBody, parseSubject, readMemory, reviseThesis, type ThesisExtractor, type UrlChecker,
} from "../thesis/service.js";
import { thesisStore, type ThesisStore } from "../thesis/store.js";
import { body, failure, invalid } from "./intel/http.js";
import { defaultIntelDeps } from "./intel/index.js";
import { llmErrorStatus } from "./intel/theses.js";

// The thesis ledger over HTTP (docs/THESIS.md):
//   GET  /api/thesis?status=&limit=         { items: [{ thesis, head, claims }] }, newest first (cookie or the read bearer)
//   GET  /api/thesis/:kind/:key             ThesisMemory (open thesis, else the latest one: check thesis.status); 404 when none
//   POST /api/thesis/:kind/:key/revise      RevisionInput -> { thesis, revision, created, addedClaims } (cookie or the
//                                           LAB_API_TOKEN bearer). author is the credential (bearer: agent, cookie: operator);
//                                           a web source is observed only when the server's own fetch of it got a 2xx page
//                                           (thesis/urlCheck.ts). 400 bad body, 404/409/422 ledger refusals
//                                           (409 code conflict: a concurrent write won; re-read and retry).
//   POST /api/thesis/asset/:coin/draft      { text, stance } -> ThesisDraft (the Intel extraction as a revision preview;
//                                           nothing written), operator cookie only. 429/502/503 when the LLM fails closed.
//   POST /api/thesis/:id/close              { reason } -> { thesis }, operator cookie only (auth.ts)

export interface ThesisRouteDeps {
  store: () => ThesisStore;
  now: () => Date;
  /** Who is calling: the session cookie is the operator, anything else that got past the gate is the agent. */
  isOperator: (c: Context) => boolean;
  /** Server-side fetch of web evidence URLs; absent, every web source stays unobserved. */
  checkUrls?: UrlChecker;
  /** The Intel thesis extraction for the operator's draft; absent, draft answers 503. */
  extract?: ThesisExtractor;
}

export const defaultThesisRouteDeps = (): ThesisRouteDeps => {
  const now = () => new Date();
  return { store: () => thesisStore(), now, isOperator: hasSession, checkUrls: defaultUrlChecker(now), extract: (text) => extractThesis(defaultIntelDeps().thesis, text) };
};

const STATUS: Record<LedgerErrorCode, 404 | 409 | 422> = { not_found: 404, not_open: 409, conflict: 409, retire_not_live: 422, bad_claim_ref: 422, no_invalidation: 422 };
const CloseSchema = z.object({ reason: z.string().trim().min(1).max(1000) }).strict();

export function thesisRoutes(deps: ThesisRouteDeps = defaultThesisRouteDeps()) {
  return new Hono()
    .onError((err, c) => {
      if (err instanceof z.ZodError) return invalid(c, err, "request");
      if (err instanceof LedgerError) return c.json({ error: err.message, code: err.code }, STATUS[err.code]);
      return failure(c, err, "thesis", "thesis error");
    })
    .get("/", async (c) => {
      const q = ListArgsSchema.safeParse(c.req.query());
      if (!q.success) return invalid(c, q.error, "query");
      return c.json(await listTheses(deps.store(), q.data));
    })
    .get("/:kind/:key", async (c) => {
      const sub = parseSubject(c.req.param("kind"), c.req.param("key"));
      const memory = await readMemory(deps.store(), sub);
      return memory ? c.json(memory) : c.json({ error: "no thesis for this subject" }, 404);
    })
    .post("/:kind/:key/revise", async (c) => {
      const sub = parseSubject(c.req.param("kind"), c.req.param("key"));
      const input = parseRevisionBody(await body(c), deps.isOperator(c) ? "operator" : "agent");
      if (!input.success) return invalid(c, input.error, "revision");
      const r = await reviseThesis(deps.store(), sub, input.data, { now: deps.now, checkUrls: deps.checkUrls });
      return c.json(r, r.created ? 201 : 200);
    })
    .post("/asset/:coin/draft", async (c) => {
      if (!deps.isOperator(c)) return c.json({ error: "operator only" }, 403);
      const sub = parseSubject("asset", c.req.param("coin"));
      const b = ThesisDraftRequestSchema.safeParse(await body(c));
      if (!b.success) return invalid(c, b.error, "draft");
      if (!deps.extract) return c.json({ error: "llm not configured" }, 503);
      const r = await draftRevision(deps.store(), sub, b.data, deps.extract);
      return r.ok ? c.json(r.draft) : c.json({ error: r.error }, llmErrorStatus(r.error));
    })
    .post("/:id/close", async (c) => {
      const b = CloseSchema.safeParse(await body(c));
      if (!b.success) return invalid(c, b.error, "close");
      const thesis = await closeThesis(deps.store(), c.req.param("id"), b.data.reason, { now: deps.now });
      return c.json({ thesis });
    });
}
