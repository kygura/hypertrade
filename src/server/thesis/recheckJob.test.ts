import { describe, expect, test } from "bun:test";
import type { Alert } from "../desk/notify.js";
import type { AssetCtx } from "../../shared/types.js";
import type { RevisionInputRaw } from "../../shared/thesisLedger.js";
import { runThesisCron } from "../routes/cronThesis.js";
import { revise, type RecheckEvalDeps } from "./ledger.js";
import { recheckOpenTheses, type RecheckOpenDeps } from "./recheckJob.js";
import { MemoryThesisStore } from "./store-memory.js";
import type { ThesisStore } from "./store.js";

const T0 = Date.UTC(2026, 10, 1);

/** A ledger with one BTC thesis (claim: above 60k; invalidation: below 55k), a tape the test moves, a recording notifier. */
async function harness() {
  let now = T0;
  let n = 0;
  const store: ThesisStore = new MemoryThesisStore();
  const tape = { mark: 61000 };
  const evalDeps: RecheckEvalDeps = {
    store: { nearestSnapshot: async () => null, listEvents: async () => [] },
    ctxs: async () => [{ name: "BTC", markPx: tape.mark, funding: 0.0001, openInterest: 1000 } as AssetCtx],
  };
  const sent: Alert[] = [];
  const deps: RecheckOpenDeps = {
    store, evalDeps, now: () => new Date(now), id: () => `id${++n}`, log: () => {},
    notifier: { channels: ["test"], send: async (a) => (sent.push(a), ["test"]) },
  };
  const input: RevisionInputRaw = {
    stance: "long", summary: "BTC holds the range high", reason: "first view", author: "agent",
    addClaims: [
      { kind: "claim", text: "price is above 60k", check: { kind: "price_vs_level", asset: "BTC", op: ">", level: 60000 } },
      { kind: "invalidation", text: "price loses 55k", check: { kind: "price_vs_level", asset: "BTC", op: "<", level: 55000 } },
    ],
  };
  const { thesis } = await revise(store, { kind: "asset", key: "BTC" }, input, deps);
  return { store, deps, tape, sent, thesis, tick: () => (now += 15 * 60_000) };
}

/** The same store, except reading one thesis throws. */
const failingGet = (store: ThesisStore, id: string, msg: string): ThesisStore =>
  Object.assign(Object.create(store) as ThesisStore, { getById: async (x: string) => { if (x === id) throw new Error(msg); return store.getById(x); } });

describe("recheckOpenTheses", () => {
  test("a pass where claims only firm up sends nothing", async () => {
    const h = await harness();
    const r = await recheckOpenTheses(h.deps);
    expect(r).toMatchObject({ checked: 1, flips: 2, invalidated: 0, alerts: 0, errors: [] });
    expect(h.sent).toEqual([]);
  });

  test("a contradiction alerts once with facts only; a second identical pass sends nothing", async () => {
    const h = await harness();
    await recheckOpenTheses(h.deps);
    h.tape.mark = 58000;
    h.tick();
    expect(await recheckOpenTheses(h.deps)).toMatchObject({ flips: 1, alerts: 1 });
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.title).toBe("Thesis claim broke: BTC");
    expect(h.sent[0]!.body).toContain("Claim contradicted: price is above 60k. Observed 58000 (");
    expect(h.sent[0]!.body).not.toMatch(/\b(buy|sell|exit|close)\b/i);
    h.tick();
    expect(await recheckOpenTheses(h.deps)).toMatchObject({ flips: 0, alerts: 0 });
    expect(h.sent).toHaveLength(1);
  });

  test("an invalidation alerts once and the thesis leaves the open list", async () => {
    const h = await harness();
    await recheckOpenTheses(h.deps);
    h.tape.mark = 54000;
    h.tick();
    expect(await recheckOpenTheses(h.deps)).toMatchObject({ checked: 1, invalidated: 1, alerts: 1 });
    expect(h.sent[0]!.title).toBe("Thesis invalidated: BTC");
    expect(h.sent[0]!.body).toContain("Invalidation triggered: price loses 55k. Observed 54000");
    expect(h.sent[0]!.body).toContain("Claim contradicted: price is above 60k");
    h.tick();
    expect(await recheckOpenTheses(h.deps)).toMatchObject({ checked: 0, alerts: 0 });
    expect(h.sent).toHaveLength(1);
  });

  test("one thesis failing does not stop the others", async () => {
    const h = await harness();
    await revise(h.store, { kind: "asset", key: "ETH" }, {
      stance: "short", summary: "ETH lags", reason: "first", author: "operator",
      addClaims: [{ kind: "invalidation", text: "ETH reclaims", check: { kind: "unknown" } }],
    }, h.deps);
    const bad = h.thesis.id;
    const store = failingGet(h.store, bad, "row unreadable");
    const r = await recheckOpenTheses({ ...h.deps, store });
    expect(r.checked).toBe(1);
    expect(r.errors).toEqual([{ thesisId: bad, error: "row unreadable" }]);
  });
});

describe("POST /api/cron/thesis-recheck job", () => {
  const lease = { acquire: async () => true, release: async () => {} };
  test("200 with the pass's counts; 500 when a thesis failed; skipped when leased", async () => {
    const h = await harness();
    expect(await runThesisCron({ lease, job: () => h.deps })).toEqual({ status: 200, body: { ok: true, checked: 1, flips: 2, invalidated: 0, alerts: 0, errors: [] } });
    const failing = { ...h.deps, store: failingGet(h.store, h.thesis.id, "boom") };
    expect(await runThesisCron({ lease, job: () => failing })).toMatchObject({ status: 500, body: { ok: false, error: expect.stringContaining("boom") } });
    expect(await runThesisCron({ lease: { ...lease, acquire: async () => false }, job: () => h.deps })).toEqual({ status: 200, body: { ok: true, skipped: "leased" } });
  });
});
