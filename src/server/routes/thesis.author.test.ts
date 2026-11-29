import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { ThesisDraftSchema } from "../../shared/thesisLedger.js";
import type { ExtractResult } from "../intel/thesis.js";
import { draftFromExtraction, type ThesisExtractor, type UrlChecker } from "../thesis/service.js";
import { MemoryThesisStore } from "../thesis/store-memory.js";
import { thesisRoutes } from "./thesis.js";

// The URL stamp on the revise route, and the operator's draft (extraction → preview, nothing written).

const T = Date.UTC(2026, 10, 29);
const post = (body: unknown) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const priceCheck = (op: "<" | ">", level: number) => ({ kind: "price_vs_level" as const, asset: "ETH", op, level });
type Extraction = Extract<ExtractResult, { ok: true }>["extraction"];
const extraction = (over: Partial<Extraction> = {}): Extraction => ({
  assets: ["ETH"],
  claims: [
    { kind: "claim", text: "ETH holds above 2500", check: priceCheck(">", 2500) },
    { kind: "assumption", text: "funding stays calm", check: { kind: "unknown", reason: "vague" } },
  ],
  invalidation: [{ text: "ETH closes under 2000", check: priceCheck("<", 2000) }, { text: "the ETF story dies" }],
  wrongIf: [],
  ...over,
});
const okExtract = (ex: Extraction = extraction()): ThesisExtractor & { calls: string[] } => {
  const calls: string[] = [];
  return Object.assign(async (text: string) => {
    calls.push(text);
    return { ok: true, extraction: ex, trace: {} } as unknown as ExtractResult;
  }, { calls });
};

function setup(over: { operator?: boolean; checkUrls?: UrlChecker; extract?: ThesisExtractor } = {}) {
  const store = new MemoryThesisStore();
  const routes = thesisRoutes({ store: () => store, now: () => new Date(T), isOperator: () => over.operator ?? true, checkUrls: over.checkUrls, extract: over.extract });
  return { store, app: new Hono().route("/thesis", routes) };
}

describe("revise route: URL stamp", () => {
  test("web sources are stamped from the server's fetch: 2xx observed, the rest not, and the revision always lands", async () => {
    const at = new Date(T).toISOString();
    const check: UrlChecker = async () => new Map([["https://example.com/a", { status: 200, observed: true, at }], ["https://example.com/b", { status: null, observed: false, at, reason: "timed out" }]]);
    const { app } = setup({ operator: false, checkUrls: check });
    const src = (url: string) => ({ claimRef: 0, polarity: "confirms", source: { url, title: "t", observed: true } });
    const res = await app.request(
      "/thesis/asset/ETH/revise",
      post({ stance: "long", summary: "s", reason: "r", addClaims: [{ kind: "invalidation", text: "under 2000", check: priceCheck("<", 2000) }], evidence: [src("https://example.com/a"), src("https://example.com/b")] }),
    );
    expect(res.status).toBe(201);
    const mem = await (await app.request("/thesis/asset/ETH")).json();
    const by = Object.fromEntries(mem.evidence.map((e: { source: { url: string } }) => [e.source.url, e.source]));
    expect(by["https://example.com/a"]).toMatchObject({ observed: true, httpStatus: 200, checkedAt: at });
    expect(by["https://example.com/b"]).toMatchObject({ observed: false, httpStatus: null, checkedAt: at });
  });
  test("a refused revision fetches nothing: the ledger's checks run before the URL stamp", async () => {
    const fetched: string[] = [];
    const check: UrlChecker = async (u) => (fetched.push(...u), new Map());
    const { app, store } = setup({ operator: false, checkUrls: check });
    const src = (url: string, claimRef: unknown = 0) => ({ claimRef, polarity: "confirms", source: { url, title: "t" } });
    const claim = { kind: "claim", text: "above 2500", check: priceCheck(">", 2500) };
    const inval = { kind: "invalidation", text: "under 2000", check: priceCheck("<", 2000) };
    for (const body of [
      { addClaims: [claim], evidence: [src("https://example.com/a")] }, // no_invalidation
      { addClaims: [inval], evidence: [src("https://example.com/a", 5)] }, // bad_claim_ref
      { addClaims: [inval], retireClaimIds: ["ghost"], evidence: [src("https://example.com/a")] }, // retire_not_live
    ]) {
      expect((await app.request("/thesis/asset/ETH/revise", post({ stance: "long", summary: "s", reason: "r", ...body }))).status).toBe(422);
    }
    expect(fetched).toEqual([]);
    expect(await store.list()).toEqual([]);
  });

  test("at most 3 URLs per host are fetched per revision; the rest stay unobserved", async () => {
    const at = new Date(T).toISOString();
    const fetched: string[] = [];
    const check: UrlChecker = async (u) => (fetched.push(...u), new Map(u.map((x) => [x, { status: 200, observed: true, at }])));
    const { app } = setup({ operator: false, checkUrls: check });
    const urls = ["https://example.com/1", "https://example.com/2", "https://EXAMPLE.com/3", "https://example.com/4", "https://example.com/5", "https://other.org/a", "https://example.com/1"];
    const evidence = urls.map((url) => ({ claimRef: null, polarity: "confirms", source: { url, title: "t" } }));
    const res = await app.request("/thesis/asset/ETH/revise", post({ stance: "long", summary: "s", reason: "r", addClaims: [{ kind: "invalidation", text: "under 2000", check: priceCheck("<", 2000) }], evidence }));
    expect(res.status).toBe(201);
    expect(fetched).toEqual(["https://example.com/1", "https://example.com/2", "https://EXAMPLE.com/3", "https://other.org/a"]);
    const mem = await (await app.request("/thesis/asset/ETH")).json();
    const observed = Object.fromEntries(mem.evidence.map((e: { source: { url: string; observed: boolean } }) => [e.source.url, e.source.observed]));
    expect(observed).toMatchObject({ "https://example.com/1": true, "https://other.org/a": true, "https://example.com/4": false, "https://example.com/5": false });
  });
});

describe("draftFromExtraction", () => {
  test("invalidations first (unknown check when the catalog has none), assumptions marked, live claims retired", () => {
    const d = draftFromExtraction(extraction(), { text: "ETH holds", stance: "long" }, ["c1", "c2"]);
    expect(d.hasInvalidation).toBe(true);
    expect(d.left).toBe(0);
    expect(d.input.addClaims.map((c) => c.kind)).toEqual(["invalidation", "invalidation", "claim", "claim"]);
    expect(d.input.addClaims[1]!.check).toEqual({ kind: "unknown", reason: "no catalog check expresses it" });
    expect(d.input.addClaims[3]!.text).toBe("assumes: funding stays calm");
    expect(d.input.retireClaimIds).toEqual(["c1", "c2"]);
    expect(d.input).toMatchObject({ stance: "long", summary: "ETH holds", reason: "operator revised the view from the coin page" });
    expect(ThesisDraftSchema.safeParse(d).success).toBe(true);
  });
  test("caps addClaims at 12 and counts what is left; no invalidation is flagged", () => {
    const many = Array.from({ length: 15 }, (_, i) => ({ kind: "claim" as const, text: `c${i}`, check: priceCheck(">", i + 1) }));
    const d = draftFromExtraction(extraction({ claims: many, invalidation: [] }), { text: "x", stance: "neutral" }, []);
    expect(d.input.addClaims).toHaveLength(12);
    expect(d.left).toBe(3);
    expect(d.hasInvalidation).toBe(false);
    expect(d.input.reason).toBe("operator opened the thesis from the coin page");
  });
});

describe("POST /thesis/asset/:coin/draft", () => {
  test("returns the preview and writes nothing; the coin goes to the extraction", async () => {
    const extract = okExtract();
    const { app, store } = setup({ extract });
    const res = await app.request("/thesis/asset/eth/draft", post({ text: "ETH holds the 2000 floor", stance: "long" }));
    expect(res.status).toBe(200);
    const d = ThesisDraftSchema.parse(await res.json());
    expect(d.input.addClaims).toHaveLength(4);
    expect(extract.calls).toEqual(["Coin: ETH\nETH holds the 2000 floor"]);
    expect(await store.getOpen({ kind: "asset", key: "ETH" })).toBeNull();
  });
  test("confirming the preview through /revise opens the thesis as operator; a second draft retires its claims", async () => {
    const { app } = setup({ extract: okExtract() });
    const d1 = await (await app.request("/thesis/asset/ETH/draft", post({ text: "view one", stance: "long" }))).json();
    const r1 = await app.request("/thesis/asset/ETH/revise", post(d1.input));
    expect(r1.status).toBe(201);
    expect((await r1.json()).revision.author).toBe("operator");
    const d2 = await (await app.request("/thesis/asset/ETH/draft", post({ text: "view two", stance: "short" }))).json();
    expect(d2.input.retireClaimIds).toHaveLength(4);
    const r2 = await app.request("/thesis/asset/ETH/revise", post(d2.input));
    expect(r2.status).toBe(200);
    const mem = await (await app.request("/thesis/asset/ETH")).json();
    expect(mem.claims).toHaveLength(4);
    expect(mem.head).toMatchObject({ rev: 2, stance: "short", summary: "view two" });
  });
  test("operator only; bad body 400; LLM failures map to 503/429/502", async () => {
    expect((await setup({ operator: false, extract: okExtract() }).app.request("/thesis/asset/ETH/draft", post({ text: "x", stance: "long" }))).status).toBe(403);
    const { app } = setup({ extract: okExtract() });
    const bad = await app.request("/thesis/asset/ETH/draft", post({ text: "", stance: "long" }));
    expect(bad.status).toBe(400);
    expect((await app.request("/thesis/asset/ETH/draft", post({ text: "x", stance: "up" }))).status).toBe(400);
    expect((await app.request("/thesis/asset/ETH/draft", post({ text: "x", stance: "long", extra: 1 }))).status).toBe(400);
    for (const [error, status] of [["llm not configured", 503], ["LLM cap reached (50/day)", 429], ["schema mismatch", 502]] as const) {
      const fail: ThesisExtractor = async () => ({ ok: false, error, trace: {} }) as unknown as ExtractResult;
      const r = await setup({ extract: fail }).app.request("/thesis/asset/ETH/draft", post({ text: "x", stance: "long" }));
      expect(r.status).toBe(status);
    }
    expect((await setup({}).app.request("/thesis/asset/ETH/draft", post({ text: "x", stance: "long" }))).status).toBe(503);
  });
});
