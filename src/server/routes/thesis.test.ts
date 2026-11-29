import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import type { RevisionInputRaw } from "../../shared/thesisLedger.js";
import { MemoryThesisStore } from "../thesis/store-memory.js";
import { thesisRoutes } from "./thesis.js";

const T = Date.UTC(2026, 10, 20);
function setup(operator = false) {
  const store = new MemoryThesisStore();
  const routes = thesisRoutes({ store: () => store, now: () => new Date(T), isOperator: () => operator });
  return { store, app: new Hono().route("/thesis", routes) };
}
const post = (body: unknown) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const inval = { kind: "invalidation", text: "ETH closes under 2000", check: { kind: "price_vs_level", asset: "ETH", op: "<", level: 2000 } };
const first = (over: Record<string, unknown> = {}): RevisionInputRaw & Record<string, unknown> => ({
  stance: "long", summary: "ETH holds", reason: "first view",
  addClaims: [{ kind: "claim", text: "ETH above 2500", check: { kind: "price_vs_level", asset: "ETH", op: ">", level: 2500 } }, inval],
  evidence: [{ claimRef: 0, polarity: "confirms", source: { url: "https://example.com/a", title: "A", observed: true } }],
  ...over,
} as never);

describe("/thesis routes", () => {
  test("revise opens a thesis (201), stamps the bearer as agent and forces observed false; the read-back shows it", async () => {
    const { app } = setup(false);
    const res = await app.request("/thesis/asset/ETH/revise", post(first({ author: "operator" })));
    expect(res.status).toBe(201);
    const r = await res.json();
    expect(r.created).toBe(true);
    expect(r.revision.author).toBe("agent");
    expect(r.addedClaims).toHaveLength(2);

    const mem = await (await app.request("/thesis/asset/ETH")).json();
    expect(mem.thesis.status).toBe("open");
    expect(mem.head.rev).toBe(1);
    expect(mem.claims).toHaveLength(2);
    expect(mem.evidence).toHaveLength(1);
    expect(mem.evidence[0].source.observed).toBe(false);
  });

  test("the operator's cookie revises as operator; a second revise is 200 and bumps the rev", async () => {
    const { app } = setup(true);
    await app.request("/thesis/theme/eth-etf-flows/revise", post(first()));
    const id = (await (await app.request("/thesis/theme/eth-etf-flows")).json()).claims[1].id;
    const res = await app.request("/thesis/theme/eth-etf-flows/revise", post({ stance: "neutral", summary: "s", reason: "r", addClaims: [inval], retireClaimIds: [id] }));
    expect(res.status).toBe(200);
    const r = await res.json();
    expect(r.revision).toMatchObject({ rev: 2, author: "operator" });
  });

  test("fails closed: bad body 400 with field, bad subject 400, ledger refusals carry their code", async () => {
    const { app, store } = setup();
    const bad = await app.request("/thesis/asset/ETH/revise", post({ stance: "up", summary: "s", reason: "r" }));
    expect(bad.status).toBe(400);
    expect((await bad.json()).field).toBe("stance");
    expect((await app.request("/thesis/asset/ETH/revise", post({ ...first(), extra: 1 }))).status).toBe(400);
    expect((await app.request("/thesis/theme/Not A Slug")).status).toBe(400);
    expect((await app.request("/thesis/pair/ETH")).status).toBe(400);

    const noInv = await app.request("/thesis/asset/ETH/revise", post({ stance: "long", summary: "s", reason: "r", addClaims: [first().addClaims![0]] }));
    expect(noInv.status).toBe(422);
    expect((await noInv.json()).code).toBe("no_invalidation");
    const ref = await app.request("/thesis/asset/ETH/revise", post(first({ evidence: [{ claimRef: "nope", polarity: "neutral", source: { url: "https://example.com", title: "x" } }] })));
    expect(((await ref.json()) as { code: string }).code).toBe("bad_claim_ref");
    const retire = await app.request("/thesis/asset/ETH/revise", post(first({ retireClaimIds: ["nope"] })));
    expect(((await retire.json()) as { code: string }).code).toBe("retire_not_live");
    expect(await store.list()).toEqual([]);
  });

  test("a revise that lost a race is 409 conflict (both twins' store conflict), not 500", async () => {
    const { app, store } = setup();
    const [a, b] = await Promise.all([app.request("/thesis/asset/ETH/revise", post(first())), app.request("/thesis/asset/eth/revise", post(first()))]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    const lost = (a.status === 409 ? a : b).json();
    expect(await lost).toMatchObject({ code: "conflict", error: expect.stringContaining("re-read") });
    expect(await store.listOpen()).toHaveLength(1);
  });

  test("GET /thesis lists with head and live claims; filters by status; bad query is 400", async () => {
    const { app } = setup();
    expect(await (await app.request("/thesis")).json()).toEqual({ items: [] });
    await app.request("/thesis/asset/ETH/revise", post(first()));
    const { items } = await (await app.request("/thesis?status=open&limit=5")).json();
    expect(items).toHaveLength(1);
    expect(Object.keys(items[0]).sort()).toEqual(["claims", "head", "thesis"]);
    expect((await (await app.request("/thesis?status=closed")).json()).items).toEqual([]);
    expect((await app.request("/thesis?status=nope")).status).toBe(400);
  });

  test("memory is 404 with no thesis; close ends it (409 twice, 404 unknown) and the read-back shows closed", async () => {
    const { app } = setup(true);
    expect((await app.request("/thesis/asset/ETH")).status).toBe(404);
    const { thesis } = await (await app.request("/thesis/asset/ETH/revise", post(first()))).json();
    expect((await app.request(`/thesis/${thesis.id}/close`, post({}))).status).toBe(400);
    const closed = await app.request(`/thesis/${thesis.id}/close`, post({ reason: "thesis played out" }));
    expect((await closed.json()).thesis.status).toBe("closed");
    const again = await app.request(`/thesis/${thesis.id}/close`, post({ reason: "x" }));
    expect(again.status).toBe(409);
    expect((await again.json()).code).toBe("not_open");
    expect((await app.request("/thesis/nope/close", post({ reason: "x" }))).status).toBe(404);
    const mem = await (await app.request("/thesis/asset/ETH")).json();
    expect(mem.thesis.status).toBe("closed");
    expect(mem.head.reason).toBe("thesis played out");
  });
});
