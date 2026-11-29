import { z } from "zod";
import { THESIS_LIMITS } from "../../shared/thesisLedger.js";
import { LedgerError } from "../thesis/ledger.js";
import { ListArgsSchema, defaultUrlChecker, listTheses, parseRevisionBody, parseSubject, readMemory, reviseThesis, type UrlChecker } from "../thesis/service.js";
import { thesisStore, type ThesisStore } from "../thesis/store.js";
import { ToolInputError, type ToolDef, type ToolInputSchema } from "./types.js";

// Thesis ledger tools (docs/THESIS.md): the same functions as routes/thesis.ts. Callers here are agents: author is
// always `agent`, and a web source is observed only when the server's own fetch of it got a 2xx page (thesis/urlCheck.ts).

const obj = (properties: Record<string, unknown>, required: string[] = []): ToolInputSchema => ({ type: "object", properties, ...(required.length && { required }), additionalProperties: false });
const kindSchema = { type: "string", enum: ["asset", "theme"], description: "asset: a coin symbol key (ETH). theme: a lowercase slug key (eth-etf-flows)." };
const keySchema = { type: "string", description: "Asset symbol or theme slug." };
const check = {
  type: "object",
  description:
    'A checkable tape condition, one of: {kind:"metric_threshold",series,op,value}, {kind:"price_vs_level",asset,op,level}, {kind:"funding_sign",asset,sign:"positive"|"negative"}, {kind:"oi_change",asset,window_h,op,pct,price_dir?:"up"|"down"}, {kind:"price_held",asset,op,level,window_h}, {kind:"vs_btc",asset,window_h,op,pct}, {kind:"funding_z",asset,lookback_h,op,z}, {kind:"liquidations",asset,side:"long"|"short",window_h,op,usd}, {kind:"event_exists",query,since_h}, {kind:"unknown",reason?}. op is one of > >= < <=. For an invalidation the check is TRUE when the thesis is wrong.',
};

function subjectOf(args: unknown) {
  const a = (args && typeof args === "object" ? args : {}) as { kind?: unknown; key?: unknown };
  try {
    return { sub: parseSubject(a.kind, a.key) };
  } catch (err) {
    if (err instanceof z.ZodError) throw new ToolInputError(`${err.issues[0]!.path.join(".")}: ${err.issues[0]!.message}`, err.issues[0]!.path.join("."));
    throw err;
  }
}

export function thesisTools(store: () => ThesisStore = () => thesisStore(), now: () => Date = () => new Date(), checkUrls: UrlChecker = defaultUrlChecker(now)): ToolDef[] {
  return [
    {
      name: "thesis_read",
      title: "Read a thesis",
      description:
        "Returns the ledger's memory for one subject: { thesis, head, claims (live), revisions (newest first, 10), evidence (newest first, 40) }. Read it before researching a subject. thesis.status says whether it is still open: an invalidated or closed thesis is returned as it ended, and a revision then starts a new one. Errors with 'no thesis' when the subject has none.",
      inputSchema: obj({ kind: kindSchema, key: keySchema }, ["kind", "key"]),
      annotations: { readOnlyHint: true, openWorldHint: false },
      async run(args) {
        const { sub } = subjectOf(args);
        const memory = await readMemory(store(), sub);
        if (!memory) throw new ToolInputError(`no thesis for ${sub.kind} ${sub.key}; thesis_revise opens one`, "key");
        return memory;
      },
    },
    {
      name: "thesis_list",
      title: "List theses",
      description: "Returns { items: [{ thesis, head, claims }] } newest first, claims being the live ones. Filter by status (open, invalidated, closed).",
      inputSchema: obj({ status: { type: "string", enum: ["open", "invalidated", "closed"] }, limit: { type: "integer", minimum: 1, maximum: 200 } }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      async run(args) {
        const a = ListArgsSchema.safeParse(args ?? {});
        if (!a.success) throw new ToolInputError(a.error.issues[0]!.message, a.error.issues[0]!.path.join(".") || undefined);
        return listTheses(store(), a.data);
      },
    },
    {
      name: "thesis_revise",
      title: "Revise a thesis",
      description: `Opens the subject's thesis (revision 1) or appends the next revision to its open one. Returns { thesis, revision, created, addedClaims } with the new claims' stable ids. Every revision must leave at least one live invalidation claim (what would prove the thesis wrong, as a checkable check); a refusal says which rule failed and writes nothing. Retire a claim with retireClaimIds (its id from thesis_read); cite a source against a claim with evidence[].claimRef (a live claim id, an index into addClaims, or null). The server fetches each evidence URL itself: a source is stored observed only when that fetch got a page (2xx); a dead link still lands, unobserved. Submit one revision or none: if nothing changed, do not call this.`,
      inputSchema: obj(
        {
          kind: kindSchema,
          key: keySchema,
          stance: { type: "string", enum: ["long", "short", "neutral"] },
          summary: { type: "string", maxLength: THESIS_LIMITS.summary, description: "The view as it stands after this revision." },
          reason: { type: "string", maxLength: THESIS_LIMITS.reason, description: "What changed since the head revision, and why." },
          runId: { type: ["string", "null"], description: "Your run's id, if you have one." },
          addClaims: {
            type: "array",
            maxItems: THESIS_LIMITS.addClaims,
            items: obj({ kind: { type: "string", enum: ["claim", "invalidation"] }, text: { type: "string", maxLength: THESIS_LIMITS.claimText }, check }, ["kind", "text", "check"]),
          },
          retireClaimIds: { type: "array", maxItems: THESIS_LIMITS.retireClaims, items: { type: "string" } },
          evidence: {
            type: "array",
            maxItems: THESIS_LIMITS.evidence,
            items: obj(
              {
                claimRef: { type: ["string", "integer", "null"], description: "A live claim id, an index into addClaims, or null for the thesis as a whole." },
                polarity: { type: "string", enum: ["confirms", "contradicts", "neutral"] },
                source: obj({ url: { type: "string", description: "https URL." }, title: { type: "string" }, ts: { type: ["string", "null"], description: "ISO time of the source." } }, ["url", "title"]),
                note: { type: "string", maxLength: THESIS_LIMITS.note },
              },
              ["polarity", "source"],
            ),
          },
        },
        ["kind", "key", "stance", "summary", "reason"],
      ),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      async run(args) {
        const { sub } = subjectOf(args);
        const { kind: _kind, key: _key, ...body } = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
        const input = parseRevisionBody(body, "agent");
        if (!input.success) {
          const i = input.error.issues[0]!;
          throw new ToolInputError(`${i.path.join(".") || "revision"}: ${i.code === "unrecognized_keys" ? "unknown argument" : i.message}`, i.path.join(".") || undefined);
        }
        try {
          return await reviseThesis(store(), sub, input.data, { now, checkUrls });
        } catch (err) {
          if (err instanceof LedgerError) throw new ToolInputError(`${err.code}: ${err.message}`);
          throw err;
        }
      },
    },
  ];
}
