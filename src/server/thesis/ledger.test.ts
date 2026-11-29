import { describe, expect, test } from "bun:test";
import type { AssetCtx } from "../../shared/types.js";
import type { RevisionInputRaw, ThesisSubject } from "../../shared/thesisLedger.js";
import { closeThesis, LedgerError, normalizeUrl, recheck, revise, webDedupeKey, type LedgerDeps, type RecheckEvalDeps } from "./ledger.js";
import { MemoryThesisStore } from "./store-memory.js";
import type { ThesisStore } from "./store.js";

const BTC: ThesisSubject = { kind: "asset", key: "BTC" };
const T0 = Date.UTC(2026, 10, 1);

/** A clock the test advances and ids that count up: t1, c2, … in call order. */
function harness() {
  let now = T0;
  let n = 0;
  const deps: LedgerDeps = { now: () => new Date(now), id: () => `id${++n}` };
  return { store: new MemoryThesisStore() as ThesisStore, deps, tick: (h = 1) => (now += h * 3600_000), at: () => new Date(now).toISOString() };
}

/** The tape: BTC's live mark and funding, nothing else. */
function tape(mark: number, funding = 0.0001) {
  const state = { mark, funding };
  const evalDeps: RecheckEvalDeps = {
    store: { nearestSnapshot: async () => null, listEvents: async () => [] },
    ctxs: async () => [{ name: "BTC", markPx: state.mark, funding: state.funding, openInterest: 1000 } as AssetCtx],
  };
  return { state, evalDeps };
}

const above = (level: number) => ({ kind: "price_vs_level" as const, asset: "BTC", op: ">" as const, level });
const below = (level: number) => ({ kind: "price_vs_level" as const, asset: "BTC", op: "<" as const, level });
const first = (over: Partial<RevisionInputRaw> = {}): RevisionInputRaw => ({
  stance: "long",
  summary: "BTC holds the range high",
  reason: "first view",
  author: "agent",
  runId: "run-1",
  addClaims: [
    { kind: "claim", text: "price is above 60k", check: above(60000) },
    { kind: "claim", text: "funding is positive", check: { kind: "funding_sign", asset: "BTC", sign: "positive" } },
    { kind: "invalidation", text: "price loses 55k", check: below(55000) },
  ],
  evidence: [{ claimRef: 0, polarity: "confirms", source: { url: "https://example.com/a?utm_source=x#top", title: "A" }, note: "desk note" }],
  ...over,
});

/** Everything the store holds for the subject's theses, to prove a refusal wrote nothing. */
async function dump(store: ThesisStore) {
  const theses = await store.list({ limit: 100 });
  return Promise.all(theses.map(async (t) => ({ t, claims: await store.listClaims(t.id), revisions: await store.listRevisions(t.id), evidence: await store.listEvidence(t.id) })));
}

describe("revise", () => {
  test("creates at rev 1, then appends rev n + 1 and keeps history and claim ids", async () => {
    const { store, deps, tick, at } = harness();
    const a = await revise(store, BTC, first(), deps);
    expect(a.created).toBe(true);
    expect(a.thesis).toMatchObject({ subject: BTC, status: "open", stance: "long", headRev: 1, createdAt: at(), updatedAt: at() });
    expect(a.revision).toMatchObject({ rev: 1, author: "agent", runId: "run-1", summary: "BTC holds the range high" });
    expect(a.addedClaims.map((c) => [c.kind, c.status, c.addedRev])).toEqual([["claim", "unknown", 1], ["claim", "unknown", 1], ["invalidation", "unknown", 1]]);
    const [price, funding, inval] = a.addedClaims.map((c) => c.id) as [string, string, string];
    const [ev] = await store.listEvidence(a.thesis.id);
    expect(ev).toMatchObject({ kind: "web", claimId: price, polarity: "confirms", runId: "run-1", note: "desk note", source: { url: "https://example.com/a?utm_source=x#top", title: "A", ts: null, observed: false } });

    tick();
    const b = await revise(store, BTC, { stance: "neutral", summary: "range high is in doubt", reason: "funding flipped", author: "operator", addClaims: [{ kind: "claim", text: "OI is rising", check: { kind: "unknown" } }], retireClaimIds: [funding] }, deps);
    expect(b.created).toBe(false);
    expect(b.thesis).toMatchObject({ id: a.thesis.id, headRev: 2, stance: "neutral", createdAt: a.thesis.createdAt, updatedAt: at() });
    expect((await store.listRevisions(a.thesis.id)).map((r) => [r.rev, r.author, r.runId, r.stance])).toEqual([[2, "operator", null, "neutral"], [1, "agent", "run-1", "long"]]);
    // Stable ids: the survivors are the same rows; the retired one stays in history.
    expect((await store.listClaims(a.thesis.id, { live: true })).map((c) => c.id)).toEqual([price, inval, b.addedClaims[0]!.id]);
    expect((await store.listClaims(a.thesis.id)).find((c) => c.id === funding)).toMatchObject({ addedRev: 1, retiredRev: 2 });
    expect((await store.memory(BTC, { revisions: 1, evidence: 5 }))!).toMatchObject({ head: { rev: 2 }, revisions: [{ rev: 2 }], evidence: [{ id: ev!.id }] });
  });

  test("web evidence is deduped per normalized url and claim", async () => {
    const { store, deps } = harness();
    const a = await revise(store, BTC, first(), deps);
    const price = a.addedClaims[0]!.id;
    await revise(store, BTC, {
      stance: "long", summary: "same view", reason: "more reading", author: "agent",
      evidence: [
        { claimRef: price, polarity: "confirms", source: { url: "https://EXAMPLE.com/a/", title: "A again" } }, // same page, same claim
        { claimRef: null, polarity: "neutral", source: { url: "https://example.com/a", title: "A for the thesis" } },
      ],
    }, deps);
    expect((await store.listEvidence(a.thesis.id)).map((e) => e.claimId)).toEqual([null, price]);
    expect(normalizeUrl("https://EXAMPLE.com/a/?utm_medium=y&q=1#frag")).toBe("https://example.com/a?q=1");
    expect(webDedupeKey("https://example.com/a", "c")).not.toBe(webDedupeKey("https://example.com/a", null));
  });

  test("the three refusals are typed and write nothing", async () => {
    const { store, deps } = harness();
    const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => (e instanceof LedgerError ? e.code : `other: ${e}`));
    // On a subject with no thesis: nothing is created.
    expect(await code(revise(store, BTC, first({ addClaims: [{ kind: "claim", text: "no falsifier", check: above(1) }], evidence: [] }), deps))).toBe("no_invalidation");
    expect(await code(revise(store, BTC, first({ evidence: [{ claimRef: 3, polarity: "confirms", source: { url: "https://example.com/a", title: "A" } }] }), deps))).toBe("bad_claim_ref");
    expect(await code(revise(store, BTC, first({ retireClaimIds: ["ghost"] }), deps))).toBe("retire_not_live");
    expect(await dump(store)).toEqual([]);

    const a = await revise(store, BTC, first(), deps);
    const [price, funding, inval] = a.addedClaims.map((c) => c.id) as [string, string, string];
    const other = await revise(store, { kind: "theme", key: "eth-etf-flows" }, first(), deps);
    const before = await dump(store);
    const again = (over: Partial<RevisionInputRaw>): RevisionInputRaw => ({ stance: "short", summary: "s", reason: "r", author: "agent", ...over });
    expect(await code(revise(store, BTC, again({ retireClaimIds: [inval] }), deps))).toBe("no_invalidation");
    expect(await code(revise(store, BTC, again({ retireClaimIds: ["ghost"] }), deps))).toBe("retire_not_live");
    expect(await code(revise(store, BTC, again({ retireClaimIds: [other.addedClaims[0]!.id] }), deps))).toBe("retire_not_live"); // another thesis's claim
    expect(await code(revise(store, BTC, again({ evidence: [{ claimRef: "ghost", polarity: "confirms", source: { url: "https://example.com/a", title: "A" } }] }), deps))).toBe("bad_claim_ref");
    expect(await code(revise(store, BTC, again({ addClaims: [{ kind: "claim", text: "x", check: above(1) }], evidence: [{ claimRef: 1, polarity: "confirms", source: { url: "https://example.com/a", title: "A" } }] }), deps))).toBe("bad_claim_ref");
    expect(await dump(store)).toEqual(before);
    // Retiring twice in a later revision is refused too.
    await revise(store, BTC, again({ retireClaimIds: [funding] }), deps);
    expect(await code(revise(store, BTC, again({ retireClaimIds: [funding] }), deps))).toBe("retire_not_live");
    // Swapping the invalidation for a new one in one revision is fine.
    const swap = await revise(store, BTC, again({ retireClaimIds: [inval], addClaims: [{ kind: "invalidation", text: "price loses 50k", check: below(50000) }] }), deps);
    expect((await store.listClaims(a.thesis.id, { live: true })).map((c) => c.id)).toEqual([price, swap.addedClaims[0]!.id]);
  });

  test("the input is a strict, bounded trust boundary", async () => {
    const { store, deps } = harness();
    const bad = (over: object) => expect(revise(store, BTC, { ...first(), ...over } as RevisionInputRaw, deps)).rejects.toThrow();
    await bad({ author: "system" });
    await bad({ summary: "x".repeat(2001) });
    await bad({ extra: 1 });
    await bad({ addClaims: Array.from({ length: 13 }, () => ({ kind: "invalidation", text: "t", check: below(1) })) });
    await bad({ evidence: [{ claimRef: 0, polarity: "confirms", source: { url: "http://localhost/a", title: "A" } }] });
    await expect(revise(store, { kind: "theme", key: "Not A Slug" }, first(), deps)).rejects.toThrow();
    expect(await dump(store)).toEqual([]);
  });

  test("an asset key is one subject however it is spelled (eth/ETH, XYZ:tsla/xyz:TSLA)", async () => {
    const { store, deps } = harness();
    await revise(store, { kind: "asset", key: "eth" }, first(), deps);
    const b = await revise(store, { kind: "asset", key: "ETH" }, first({ addClaims: [], evidence: [] }), deps);
    expect(b).toMatchObject({ created: false, revision: { rev: 2 }, thesis: { subject: { kind: "asset", key: "ETH" } } });
    await revise(store, { kind: "asset", key: "XYZ:tsla" }, first(), deps);
    expect((await revise(store, { kind: "asset", key: "xyz:TSLA" }, first({ addClaims: [], evidence: [] }), deps)).revision.rev).toBe(2);
    expect((await store.listOpen()).map((t) => t.subject.key).sort()).toEqual(["ETH", "xyz:TSLA"]);
  });

  test("a write that lost a race is LedgerError conflict, nothing written", async () => {
    const { store, deps } = harness();
    // Two creates for one subject: both read "no open thesis", one wins.
    const both = await Promise.allSettled([revise(store, BTC, first(), deps), revise(store, BTC, first(), deps)]);
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const lost = both.find((r): r is PromiseRejectedResult => r.status === "rejected")!.reason;
    expect(lost).toBeInstanceOf(LedgerError);
    expect(lost.code).toBe("conflict");
    // A stale read: the head moved between revise's read and its write.
    const stale: ThesisStore = Object.assign(Object.create(store) as ThesisStore, {
      getOpen: async (s: ThesisSubject) => {
        const t = await store.getOpen(s);
        return t && { ...t, headRev: t.headRev - 1 };
      },
    });
    const before = await dump(store);
    await expect(revise(stale, BTC, first({ addClaims: [], evidence: [] }), deps)).rejects.toMatchObject({ name: "LedgerError", code: "conflict" });
    expect(await dump(store)).toEqual(before);
  });
});

describe("recheck", () => {
  test("stores every status, appends tape evidence only on a flip, and a second identical pass writes nothing", async () => {
    const { store, deps, tick, at } = harness();
    const { state, evalDeps } = tape(61000);
    const a = await revise(store, BTC, first({ evidence: [] }), deps);
    const [price, funding, inval] = a.addedClaims.map((c) => c.id) as [string, string, string];
    const id = a.thesis.id;

    tick();
    const r1 = await recheck(store, id, evalDeps, deps);
    expect(r1).toMatchObject({ checkedAt: at(), invalidated: false, invalidatedBy: [] });
    expect(r1.flips.map((f) => [f.claimId, f.from, f.to, f.value])).toEqual([[price, "unknown", "supported", 61000], [funding, "unknown", "supported", 0.0001], [inval, "unknown", "clear", 61000]]);
    const ev1 = await store.listEvidence(id);
    expect(ev1.map((e) => [e.claimId, e.kind, e.polarity])).toEqual([[inval, "tape", "confirms"], [funding, "tape", "confirms"], [price, "tape", "confirms"]]);
    expect(ev1[2]).toMatchObject({ id: r1.flips[0]!.evidenceId!, at: at(), source: { value: 61000, source: { label: "hyperliquid" }, ts: at() } });
    expect((await store.listClaims(id)).map((c) => [c.status, c.checkedAt, c.lastValue])).toEqual([["supported", at(), 61000], ["supported", at(), 0.0001], ["clear", at(), 61000]]);

    // Same tape, same instant, then a later instant: no flips, no rows, but checkedAt moves.
    expect((await recheck(store, id, evalDeps, deps)).flips).toEqual([]);
    tick();
    expect((await recheck(store, id, evalDeps, deps)).flips).toEqual([]);
    expect(await store.listEvidence(id)).toEqual(ev1);
    expect((await store.listClaims(id)).map((c) => c.checkedAt)).toEqual([at(), at(), at()]);
    expect((await store.getById(id))!.headRev).toBe(1);

    // One claim flips: one contradicting row for it alone.
    tick();
    state.mark = 59000;
    const r2 = await recheck(store, id, evalDeps, deps);
    expect(r2.flips.map((f) => [f.claimId, f.from, f.to, f.value])).toEqual([[price, "supported", "contradicted", 59000]]);
    const ev2 = await store.listEvidence(id);
    expect(ev2).toHaveLength(4);
    expect(ev2[0]).toMatchObject({ claimId: price, polarity: "contradicts", note: "supported → contradicted", source: { value: 59000 } });
    expect((await store.getById(id))!.status).toBe("open");
  });

  test("a flip to unknown is reported but writes no evidence; a replayed flip does not duplicate its row", async () => {
    const { store, deps, tick } = harness();
    const { evalDeps } = tape(61000);
    const a = await revise(store, BTC, first({ evidence: [] }), deps);
    const price = a.addedClaims[0]!.id;
    await recheck(store, a.thesis.id, evalDeps, deps);
    // A crash after the evidence row and before the status: the claim reads unknown again at the same observation.
    await store.setClaimCheck(price, { status: "unknown", checkedAt: null, lastValue: null });
    const replay = await recheck(store, a.thesis.id, evalDeps, deps);
    expect(replay.flips.map((f) => [f.claimId, f.to, f.evidenceId])).toEqual([[price, "supported", null]]);
    expect(await store.listEvidence(a.thesis.id)).toHaveLength(3);

    tick();
    const dark = await recheck(store, a.thesis.id, { ...evalDeps, ctxs: async () => [] }, deps);
    expect(dark.flips.map((f) => [f.to, f.value, f.evidenceId])).toEqual([["unknown", null, null], ["unknown", null, null], ["unknown", null, null]]);
    expect(await store.listEvidence(a.thesis.id)).toHaveLength(3);
  });

  test("a triggered invalidation invalidates the thesis with a system revision, and the next revise opens a fresh one", async () => {
    const { store, deps, tick, at } = harness();
    const { state, evalDeps } = tape(61000);
    const a = await revise(store, BTC, first({ evidence: [] }), deps);
    const inval = a.addedClaims[2]!.id;
    await recheck(store, a.thesis.id, evalDeps, deps);

    tick();
    state.mark = 54000;
    const r = await recheck(store, a.thesis.id, evalDeps, deps);
    expect(r.invalidated).toBe(true);
    expect(r.invalidatedBy).toEqual([inval]);
    expect(r.flips.find((f) => f.claimId === inval)).toMatchObject({ kind: "invalidation", from: "clear", to: "triggered", value: 54000 });
    expect(r.thesis).toMatchObject({ id: a.thesis.id, status: "invalidated", headRev: 2, stance: "long", updatedAt: at() });
    const [head] = await store.listRevisions(a.thesis.id);
    expect(head).toMatchObject({ rev: 2, author: "system", runId: null, summary: "BTC holds the range high" });
    expect(head!.reason).toBe(`Invalidated: "price loses 55k" triggered (observed 54000 at ${at()})`);
    expect((await store.listEvidence(a.thesis.id, { claimId: inval }))[0]).toMatchObject({ polarity: "contradicts", source: { value: 54000 } });
    expect(await store.getOpen(BTC)).toBeNull();

    // An invalidated thesis is not rechecked again, so a caller alerts once.
    tick();
    expect(await recheck(store, a.thesis.id, evalDeps, deps)).toMatchObject({ flips: [], invalidated: false, thesis: { status: "invalidated", headRev: 2 } });
    expect((await store.memory(BTC, { revisions: 5, evidence: 0 }))!.thesis).toMatchObject({ id: a.thesis.id, status: "invalidated" });

    const b = await revise(store, BTC, first({ stance: "short", reason: "the long is dead", evidence: [] }), deps);
    expect(b.created).toBe(true);
    expect(b.thesis).toMatchObject({ status: "open", headRev: 1, stance: "short" });
    expect(b.thesis.id).not.toBe(a.thesis.id);
    expect((await store.list({ subject: BTC })).map((t) => [t.id, t.status])).toEqual([[b.thesis.id, "open"], [a.thesis.id, "invalidated"]]);
    await expect(recheck(store, "ghost", evalDeps, deps)).rejects.toMatchObject({ code: "not_found" });
  });
});

test("closeThesis appends a closing revision; closing twice or a missing thesis is refused", async () => {
  const { store, deps, tick, at } = harness();
  const a = await revise(store, BTC, first({ evidence: [] }), deps);
  tick();
  expect(await closeThesis(store, a.thesis.id, "position closed", deps)).toMatchObject({ status: "closed", headRev: 2, updatedAt: at() });
  expect((await store.listRevisions(a.thesis.id))[0]).toMatchObject({ rev: 2, author: "operator", reason: "position closed", summary: "BTC holds the range high" });
  expect(await store.getOpen(BTC)).toBeNull();
  await expect(closeThesis(store, a.thesis.id, "again", deps)).rejects.toMatchObject({ code: "not_open" });
  await expect(closeThesis(store, "ghost", "x", deps)).rejects.toMatchObject({ code: "not_found" });
});
