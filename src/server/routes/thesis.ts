import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import { hasSession } from "../auth.js";
import { LedgerError, closeThesis, type LedgerErrorCode } from "../thesis/ledger.js";
import { ListArgsSchema, listTheses, parseRevisionBody, parseSubject, readMemory, reviseThesis } from "../thesis/service.js";
import { thesisStore, type ThesisStore } from "../thesis/store.js";
import { body, failure, invalid } from "./intel/http.js";

// The thesis ledger over HTTP (docs/THESIS.md):
//   GET  /api/thesis?status=&limit=         { items: [{ thesis, head, claims }] }, newest first (cookie or the read bearer)
//   GET  /api/thesis/:kind/:key             ThesisMemory (open thesis, else the latest one: check thesis.status); 404 when none
//   POST /api/thesis/:kind/:key/revise      RevisionInput -> { thesis, revision, created, addedClaims } (cookie or the
//                                           LAB_API_TOKEN bearer). author is the credential (bearer: agent, cookie: operator);
//                                           web sources are always stored observed:false. 400 bad body, 404/409/422 ledger refusals
//                                           (409 code conflict: a concurrent write won; re-read and retry).
//   POST /api/thesis/:id/close              { reason } -> { thesis }, operator cookie only (auth.ts)

export interface ThesisRouteDeps {
  store: () => ThesisStore;
  now: () => Date;
  /** Who is calling: the session cookie is the operator, anything else that got past the gate is the agent. */
  isOperator: (c: Context) => boolean;
}

export const defaultThesisRouteDeps = (): ThesisRouteDeps => ({ store: () => thesisStore(), now: () => new Date(), isOperator: hasSession });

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
      const r = await reviseThesis(deps.store(), sub, input.data, { now: deps.now });
      return c.json(r, r.created ? 201 : 200);
    })
    .post("/:id/close", async (c) => {
      const b = CloseSchema.safeParse(await body(c));
      if (!b.success) return invalid(c, b.error, "close");
      const thesis = await closeThesis(deps.store(), c.req.param("id"), b.data.reason, { now: deps.now });
      return c.json({ thesis });
    });
}
