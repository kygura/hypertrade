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

  test("a failed send is an error and is retried next pass, then never again", async () => {
    const h = await harness();
    await recheckOpenTheses(h.deps);
    h.tape.mark = 58000;
    h.tick();
    let down = true;
    const notifier = { channels: ["test"], send: async (a: Alert) => (down ? Promise.reject(new Error("push down")) : (h.sent.push(a), ["test"])) };
    const deps = { ...h.deps, notifier };
    const r1 = await recheckOpenTheses(deps);
    expect(r1).toMatchObject({ flips: 1, alerts: 0 });
    expect(r1.errors).toEqual([{ thesisId: h.thesis.id, error: expect.stringContaining("send failed") }]);
    down = false;
    h.tick();
    expect(await recheckOpenTheses(deps)).toMatchObject({ flips: 0, alerts: 1, errors: [] });
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.body).toContain("Claim contradicted: price is above 60k. Observed 58000 (");
    h.tick();
    expect(await recheckOpenTheses(deps)).toMatchObject({ alerts: 0, errors: [] });
    expect(h.sent).toHaveLength(1);
  });

  test("an invalidation whose send failed is still pushed once from the invalidated thesis", async () => {
    const h = await harness();
    await recheckOpenTheses(h.deps);
    h.tape.mark = 54000;
    h.tick();
    const send = h.deps.notifier!.send;
    expect(await recheckOpenTheses({ ...h.deps, notifier: { channels: ["test"], send: async () => [] } })).toMatchObject({ invalidated: 1, alerts: 0, errors: [{ thesisId: h.thesis.id }] });
    h.tick();
    expect(await recheckOpenTheses({ ...h.deps, notifier: { channels: ["test"], send } })).toMatchObject({ checked: 0, alerts: 1, errors: [] });
    expect(h.sent.map((a) => a.title)).toEqual(["Thesis invalidated: BTC"]);
    expect(await recheckOpenTheses(h.deps)).toMatchObject({ alerts: 0 });
    expect(h.sent).toHaveLength(1);
  });

  test("a crash between the tape row and the status still alerts the break once", async () => {
    const h = await harness();
    await recheckOpenTheses(h.deps);
    h.tape.mark = 58000;
    h.tick();
    let crash = true;
    const store: ThesisStore = Object.assign(Object.create(h.store) as ThesisStore, {
      setClaimCheck: async (...a: Parameters<ThesisStore["setClaimCheck"]>) => {
        if (crash && a[1].status === "contradicted") throw new Error("crashed after appendEvidence");
        return h.store.setClaimCheck(...a);
      },
    });
    expect((await recheckOpenTheses({ ...h.deps, store })).errors).toHaveLength(1);
    crash = false;
    // Same reading: the repeated flip's tape row is deduped (evidenceId null), and the break is still pushed.
    const r = await recheckOpenTheses({ ...h.deps, store });
    expect(r).toMatchObject({ flips: 1, alerts: 1, errors: [] });
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.body).toContain("Claim contradicted: price is above 60k. Observed 58000");
    expect(await recheckOpenTheses({ ...h.deps, store })).toMatchObject({ alerts: 0 });
    expect(h.sent).toHaveLength(1);
  });

  test("contradicted → supported → contradicted is two breaks: two pushes in total", async () => {
    const h = await harness();
    await recheckOpenTheses(h.deps);
    for (const mark of [58000, 58000, 61000, 61000, 58000, 58000]) {
      h.tape.mark = mark;
      h.tick();
      await recheckOpenTheses(h.deps);
    }
    expect(h.sent.map((a) => a.title)).toEqual(["Thesis claim broke: BTC", "Thesis claim broke: BTC"]);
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
