import { describe, expect, test } from "bun:test";
import type { IntelEvent, SnapshotRow, ThesisCheck } from "../../shared/intel.js";
import type { AssetCtx } from "../../shared/types.js";
import { ScriptedProvider } from "../desk/testkit.js";
import type { LLMProvider } from "../llm/provider.js";
import { checkThesis, createThesis, HISTORY_CAP, evaluateCheck, extractThesis, loadCheckData, recheckAll, type CheckData, type ThesisDeps } from "./thesis.js";
import type { Notifier } from "../desk/notify.js";
import { MemoryIntelStore } from "./store.js";

const NOW = "2026-10-13T12:00:00.000Z";
const at = (hoursAgo: number) => new Date(Date.parse(NOW) - hoursAgo * 3600_000).toISOString();

const snap = (asset: string, hoursAgo: number, p: Partial<SnapshotRow> = {}): SnapshotRow => ({
  asset,
  ts: at(hoursAgo),
  price: 100,
  vol24h: null,
  funding: 0.0001,
  oiUsd: 1_000_000,
  premium: null,
  basis: null,
  depthBid1: null,
  depthAsk1: null,
  depthBid2: null,
  depthAsk2: null,
  spreadBps: null,
  ...p,
});

const event = (p: Partial<IntelEvent>): IntelEvent => ({
  id: "e1",
  key: "k1",
  clusterId: null,
  type: "unlock",
  title: "HYPE token unlock scheduled",
  summary: "Team tokens vest on Nov 29",
  entities: ["Hyperliquid"],
  assets: ["HYPE"],
  magnitude: "med",
  sources: [{ label: "Hyperliquid blog", url: "https://example.com/unlock" }],
  origin: "rss",
  firstSeen: at(5),
  scheduledAt: null,
  catalyst: null,
  tag: "observed",
  ...p,
});

function data(p: Partial<CheckData> = {}): CheckData {
  return {
    now: NOW,
    observations: { "fng.value": { value: 72, ts: at(2) } },
    current: {
      HYPE: { price: 40, funding: 0.00012, oiUsd: 1_200_000, ts: at(0.2), source: "snapshot" },
      BTC: { price: 80_000, funding: -0.00002, oiUsd: 9e9, ts: at(30), source: "snapshot" },
    },
    prior: { "HYPE|24": snap("HYPE", 24.1, { oiUsd: 1_000_000 }), "HYPE|168": snap("HYPE", 400, { oiUsd: 1_000_000 }) },
    events: [event({})],
    ...p,
  };
}

const ev = (check: ThesisCheck, d = data()) => evaluateCheck(check, d);

describe("evaluateCheck", () => {
  test("metric_threshold reads the latest observation", () => {
    expect(ev({ kind: "metric_threshold", series: "fng.value", op: ">", value: 60 })).toEqual({
      status: "supported",
      evidence: { value: 72, source: { label: "series fng.value" }, ts: at(2) },
    });
    expect(ev({ kind: "metric_threshold", series: "fng.value", op: "<=", value: 50 }).status).toBe("contradicted");
    expect(ev({ kind: "metric_threshold", series: "fred.DGS10", op: ">", value: 4 })).toEqual({ status: "unknown" });
  });

  test("price_vs_level: supported, contradicted, missing, stale", () => {
    expect(ev({ kind: "price_vs_level", asset: "HYPE", op: ">", level: 35 })).toEqual({
      status: "supported",
      evidence: { value: 40, source: { label: "snapshot", url: "/markets/HYPE" }, ts: at(0.2) },
    });
    expect(ev({ kind: "price_vs_level", asset: "HYPE", op: "<", level: 35 }).status).toBe("contradicted");
    expect(ev({ kind: "price_vs_level", asset: "SOL", op: "<", level: 35 })).toEqual({ status: "unknown" });
    // BTC's reading is 30 h old: shown as evidence, does not decide.
    const stale = ev({ kind: "price_vs_level", asset: "BTC", op: ">", level: 1 });
    expect(stale.status).toBe("unknown");
    expect(stale.evidence).toMatchObject({ value: 80_000, ts: at(30) });
  });

  test("funding_sign", () => {
    expect(ev({ kind: "funding_sign", asset: "HYPE", sign: "positive" }).status).toBe("supported");
    expect(ev({ kind: "funding_sign", asset: "HYPE", sign: "negative" }).status).toBe("contradicted");
    const d = data({ current: { HYPE: { price: 40, funding: null, oiUsd: null, ts: at(0), source: "live" } } });
    expect(ev({ kind: "funding_sign", asset: "HYPE", sign: "positive" }, d)).toEqual({ status: "unknown" });
  });

  test("oi_change: percent vs the baseline, which must lie within 2× the window", () => {
    const up = ev({ kind: "oi_change", asset: "HYPE", window_h: 24, op: ">", pct: 5 });
    expect(up).toEqual({ status: "supported", evidence: { value: 20, source: { label: "snapshot", url: "/markets/HYPE" }, ts: at(0.2) } });
    expect(ev({ kind: "oi_change", asset: "HYPE", window_h: 24, op: "<", pct: 0 }).status).toBe("contradicted");
    // 168 h baseline sits 400 h back (> 2 × 168): wrong span.
    expect(ev({ kind: "oi_change", asset: "HYPE", window_h: 168, op: ">", pct: 5 })).toEqual({ status: "unknown" });
    expect(ev({ kind: "oi_change", asset: "ETH", window_h: 24, op: ">", pct: 5 })).toEqual({ status: "unknown" });
  });

  test("event_exists: keyword match inside the window; no match is unknown, not contradicted", () => {
    expect(ev({ kind: "event_exists", query: "hype unlock", since_h: 48 })).toEqual({
      status: "supported",
      evidence: { value: "HYPE token unlock scheduled", source: { label: "Hyperliquid blog", url: "https://example.com/unlock" }, ts: at(5) },
    });
    expect(ev({ kind: "event_exists", query: "hype unlock", since_h: 2 }).status).toBe("unknown");
    const miss = ev({ kind: "event_exists", query: "solana outage", since_h: 48 });
    expect(miss.status).toBe("unknown");
    expect(miss.evidence?.value).toBe("no matching event");
  });

  test("unknown stays unknown", () => {
    expect(ev({ kind: "unknown", reason: "narrative" })).toEqual({ status: "unknown" });
  });
});

// ------------------------------------------------------- tape-window checks

const HR = 3600_000;
const T = Date.parse(NOW);
const isoT = (t: number) => new Date(t).toISOString();
/** Hourly closes keyed by close time; vals[0] closes at `end`, vals[1] an hour earlier, … (undefined = missing bar). */
const closesOf = (vals: Array<number | undefined>, end = T): Record<number, number> =>
  Object.fromEntries(vals.flatMap((c, i) => (c === undefined ? [] : [[end - i * HR, c]])));
const rep = <V>(n: number, v: V) => Array.from({ length: n }, () => v);

describe("evaluateCheck: tape-window kinds", () => {
  const held = (vals: Array<number | undefined>, now = NOW) => data({ now, closes: { HYPE: closesOf(vals) } });
  const candle = { label: "candles 1h", url: "/markets/HYPE" };
  test.each([
    ["every close above → supported (worst close)", { op: ">", level: 42 }, [45, 44, 46, ...rep(9, 45)], NOW, "supported", 44, T - HR],
    ["one close at/below → contradicted", { op: ">", level: 42 }, [45, 45, 45, 45, 45, 41, ...rep(6, 45)], NOW, "contradicted", 41, T - 5 * HR],
    ["boundary: worst close equal to the level fails >", { op: ">", level: 42 }, [42, ...rep(11, 45)], NOW, "contradicted", 42, T],
    ["boundary: worst close equal to the level passes >=", { op: ">=", level: 42 }, [42, ...rep(11, 45)], NOW, "supported", 42, T],
    ["below: every close under", { op: "<", level: 50 }, [49, ...rep(11, 45)], NOW, "supported", 49, T],
    ["below: one close above", { op: "<", level: 50 }, [45, 51, ...rep(10, 45)], NOW, "contradicted", 51, T - HR],
    ["a missing bar → unknown", { op: ">", level: 42 }, [45, 45, undefined, ...rep(9, 45)], NOW, "unknown", 45, T],
    ["a missing bar does not hide a break", { op: ">", level: 42 }, [45, undefined, 40, ...rep(9, 45)], NOW, "contradicted", 40, T - 2 * HR],
    ["stale: the last 3 hours not synced → unknown", { op: ">", level: 42 }, [undefined, undefined, undefined, ...rep(9, 45)], NOW, "unknown", 45, T - 3 * HR],
    ["mid-hour: reads up to the last full hour", { op: ">", level: 42 }, rep(12, 45), isoT(T + 13 * 60_000), "supported", 45, T],
  ] as const)("price_held: %s", (_n, c, vals, now, status, value, ts) => {
    const r = evaluateCheck({ kind: "price_held", asset: "HYPE", window_h: 12, ...c }, held([...vals], now));
    expect(r).toEqual({ status, evidence: { value, source: candle, ts: isoT(ts) } });
  });
  test("price_held: no candles for the coin → unknown without evidence", () => {
    expect(evaluateCheck({ kind: "price_held", asset: "SOL", op: ">", level: 1, window_h: 12 }, held(rep(12, 45)))).toEqual({ status: "unknown" });
    expect(evaluateCheck({ kind: "price_held", asset: "HYPE", op: ">", level: 1, window_h: 12 }, data())).toEqual({ status: "unknown" });
  });

  // ETH +10% and BTC +3% over 72h → +7 points.
  const rel = (eth: Record<number, number>, btc: Record<number, number> = { [T - 72 * HR]: 100, [T]: 103 }) => data({ closes: { ETH: eth, BTC: btc } });
  const ethUp = { [T - 72 * HR]: 100, [T]: 110 };
  test.each([
    ["outperforms → supported", ">", 5, ethUp, undefined, "supported", 7],
    ["underperformance claim → contradicted", "<", 0, ethUp, undefined, "contradicted", 7],
    ["boundary: equal fails >", ">", 7, ethUp, undefined, "contradicted", 7],
    ["boundary: equal passes >=", ">=", 7, ethUp, undefined, "supported", 7],
    ["BTC missing → unknown", ">", 5, ethUp, {}, "unknown", null],
    ["window start missing → unknown", ">", 5, { [T]: 110 }, undefined, "unknown", null],
    ["stale: no close at the last full hour → unknown", ">", 5, { [T - 72 * HR]: 100, [T - HR]: 110 }, undefined, "unknown", null],
  ] as const)("vs_btc: %s", (_n, op, pct, eth, btc, status, value) => {
    const r = evaluateCheck({ kind: "vs_btc", asset: "ETH", window_h: 72, op, pct }, rel(eth, btc));
    expect(r).toEqual(value === null ? { status } : { status, evidence: { value, source: { label: "candles 1h", url: "/markets/ETH" }, ts: NOW } });
  });

  // 48 prior hourly rows alternating 1.0e-4 / 1.2e-4: median 1.1e-4, MAD 1e-5 → sigma 1.4826e-5; the latest sits at z = 3.
  const sigma = 1e-5 * 1.4826;
  const fundingRows = (n: number, lastAgoH = 0, lastRate = 0.00011 + 3 * sigma) => [
    ...Array.from({ length: n }, (_, i) => ({ t: T - (lastAgoH + n - i) * HR, rate: i % 2 ? 0.00012 : 0.0001 })),
    { t: T - lastAgoH * HR, rate: lastRate },
  ];
  test.each([
    ["crowded → supported", ">=", 2, fundingRows(48), "supported", 3],
    ["not that extreme → contradicted", ">", 4, fundingRows(48), "contradicted", 3],
    ["boundary: equal passes >=", ">=", 3, fundingRows(48), "supported", 3],
    ["boundary: equal fails >", ">", 3, fundingRows(48), "contradicted", 3],
    ["negative-z claim → contradicted", "<", -2, fundingRows(48), "contradicted", 3],
    ["too few prior rows → unknown", ">=", 2, fundingRows(10), "unknown", null],
    ["stale: latest row 4h old → unknown", ">=", 2, fundingRows(48, 4), "unknown", null],
    ["no rows → unknown", ">=", 2, [], "unknown", null],
  ] as const)("funding_z: %s", (_n, op, z, rows, status, value) => {
    const r = evaluateCheck({ kind: "funding_z", asset: "BTC", lookback_h: 48, op, z }, data({ funding: { BTC: [...rows] } }));
    expect(r).toEqual(value === null ? { status } : { status, evidence: { value, source: { label: "funding history", url: "/markets/BTC" }, ts: NOW } });
  });
  test("funding_z: a coin without funding rows is unknown", () => {
    expect(evaluateCheck({ kind: "funding_z", asset: "SOL", lookback_h: 48, op: ">", z: 1 }, data({ funding: { BTC: fundingRows(48) } }))).toEqual({ status: "unknown" });
  });

  // 15-min Coinalyze bars of 100k each; `fromH`/`toH` hours ago bound them.
  const liqRows = (fromH: number, toH: number) => {
    const out: Array<{ t: number; usd: number }> = [];
    for (let t = T - fromH * HR; t <= T - toH * HR; t += 15 * 60_000) out.push({ t, usd: 100_000 });
    return out;
  };
  const full = liqRows(25, 0.25); // 96 bars inside the 24h window → 9.6M
  test.each([
    ["above → supported", ">", 5e6, full, "supported", 9_600_000],
    ["below claim → contradicted", "<", 5e6, full, "contradicted", 9_600_000],
    ["boundary: equal fails >", ">", 9.6e6, full, "contradicted", 9_600_000],
    ["boundary: equal passes >=", ">=", 9.6e6, full, "supported", 9_600_000],
    ["stale rows: an above already met stays supported", ">", 5e6, liqRows(25, 3), "supported", 8_500_000],
    ["stale rows: a below cannot be confirmed → unknown", "<", 2e7, liqRows(25, 3), "unknown", 8_500_000],
    ["rows only for the last 6h: a below already broken → contradicted", "<", 1e6, liqRows(6, 0.25), "contradicted", 2_400_000],
    ["rows only for the last 6h: an above not yet met → unknown", ">", 5e6, liqRows(6, 0.25), "unknown", 2_400_000],
  ] as const)("liquidations: %s", (_n, op, usd, rows, status, value) => {
    const r = evaluateCheck({ kind: "liquidations", asset: "SOL", side: "long", window_h: 24, op, usd }, data({ liqs: { "SOL|long": rows } }));
    expect(r).toEqual({ status, evidence: { value, source: { label: "coinalyze liquidations" }, ts: isoT(rows.at(-1)!.t) } });
  });
  test("liquidations: no rows for the coin or side → unknown, never contradicted", () => {
    const d = data({ liqs: { "SOL|long": full, "ETH|short": [] } });
    expect(evaluateCheck({ kind: "liquidations", asset: "SOL", side: "short", window_h: 24, op: "<", usd: 1 }, d)).toEqual({ status: "unknown" });
    expect(evaluateCheck({ kind: "liquidations", asset: "ETH", side: "short", window_h: 24, op: "<", usd: 1 }, d)).toEqual({ status: "unknown" });
    expect(evaluateCheck({ kind: "liquidations", asset: "BTC", side: "long", window_h: 24, op: "<", usd: 1 }, data())).toEqual({ status: "unknown" });
  });

  // data(): HYPE OI +20% over 24h while price went 100 → 40 (−60%).
  test.each([
    ["OI up with price down → supported", "down", ">", 5, "supported"],
    ["OI up but price not up → contradicted", "up", ">", 5, "contradicted"],
    ["price direction right but OI threshold missed → contradicted", "down", ">", 25, "contradicted"],
    ["boundary: OI equal to the threshold passes >=", "down", ">=", 20, "supported"],
  ] as const)("oi_change with price_dir: %s", (_n, price_dir, op, pct, status) => {
    const r = evaluateCheck({ kind: "oi_change", asset: "HYPE", window_h: 24, op, pct, price_dir }, data());
    expect(r).toEqual({ status, evidence: { value: "OI +20%, price -60%", source: { label: "snapshot", url: "/markets/HYPE" }, ts: at(0.2) } });
  });
  test("oi_change with price_dir: no baseline price or stale reading → unknown", () => {
    const d = data({ prior: { "HYPE|24": snap("HYPE", 24.1, { price: 0 }) } });
    expect(evaluateCheck({ kind: "oi_change", asset: "HYPE", window_h: 24, op: ">", pct: 5, price_dir: "down" }, d)).toEqual({ status: "unknown" });
    const stale = data({ current: { HYPE: { price: 40, funding: null, oiUsd: 1_200_000, ts: at(30), source: "snapshot" } }, prior: { "HYPE|24": snap("HYPE", 54, {}) } });
    expect(evaluateCheck({ kind: "oi_change", asset: "HYPE", window_h: 24, op: ">", pct: 5, price_dir: "down" }, stale).status).toBe("unknown");
  });
});

// ---------------------------------------------------------------- with a store

const extraction = {
  assets: ["HYPE"],
  claims: [
    { kind: "claim", text: "HYPE open interest keeps rising", check: { kind: "oi_change", asset: "HYPE", window_h: 24, op: ">", pct: 5 } },
    { kind: "claim", text: "Funding stays positive", check: { kind: "funding_sign", asset: "HYPE", sign: "positive" } },
    { kind: "assumption", text: "Sentiment is greedy", check: { kind: "metric_threshold", series: "fng.value", op: ">", value: 60 } },
    { kind: "assumption", text: "Unlock recipients hold", check: { kind: "unknown", reason: "no on-chain data" } },
  ],
  invalidation: [
    { text: "HYPE below $35", check: { kind: "price_vs_level", asset: "HYPE", op: "<", level: 35 } },
    { text: "BTC daily close under $79.2K", check: { kind: "price_vs_level", asset: "BTC", op: "<", level: 79_200 } },
    { text: "The unlock is delayed" },
  ],
  wrongIf: [{ tag: "hypothesis", text: "Unlock recipients sell into strength." }, { tag: "observed", text: "no source given" }],
};

function setup(emit: unknown = extraction, opts: { provider?: LLMProvider | null; ctxs?: AssetCtx[] } = {}) {
  const store = new MemoryIntelStore(() => new Date(NOW));
  const provider = opts.provider === undefined ? new ScriptedProvider("strong-model", () => [{ calls: [{ name: "emit", input: emit }] }]) : opts.provider;
  let makes = 0;
  const deps: ThesisDeps = {
    store,
    llm: { makeProvider: () => (makes++, provider), cache: store, now: () => new Date(NOW), dailyCap: 200 },
    now: () => new Date(NOW),
    observations: async (ids) => ids.filter((id) => id === "fng.value").map((seriesId) => ({ seriesId, ts: new Date(at(2)), value: 72 })),
    ...(opts.ctxs ? { ctxs: async () => opts.ctxs! } : {}),
  };
  return { store, deps, makes: () => makes };
}

async function seed(store: MemoryIntelStore) {
  await store.insertSnapshots([snap("HYPE", 24.5, { oiUsd: 1_000_000 }), snap("HYPE", 0.25, { price: 40, oiUsd: 1_150_000, funding: 0.0001 }), snap("BTC", 0.25, { price: 81_000 })]);
}

describe("loadCheckData", () => {
  test("live contexts win over snapshots; baselines and events load per check", async () => {
    const ctx = { name: "HYPE", markPx: 41, openInterest: 30_000, funding: -0.00001 } as AssetCtx;
    const { store, deps } = setup(extraction, { ctxs: [ctx] });
    await seed(store);
    await store.upsertEvents([{ ...event({}), firstSeen: at(3) }]);
    const d = await loadCheckData(deps, [
      { kind: "funding_sign", asset: "HYPE", sign: "positive" },
      { kind: "price_vs_level", asset: "BTC", op: ">", level: 1 },
      { kind: "oi_change", asset: "HYPE", window_h: 24, op: ">", pct: 1 },
      { kind: "event_exists", query: "unlock", since_h: 24 },
      { kind: "metric_threshold", series: "fng.value", op: ">", value: 1 },
    ]);
    expect(d.current.HYPE).toEqual({ price: 41, funding: -0.00001, oiUsd: 1_230_000, ts: NOW, source: "live" });
    expect(d.current.BTC).toMatchObject({ price: 81_000, source: "snapshot" });
    expect(d.prior["HYPE|24"]?.ts).toBe(at(24.5));
    expect(d.events.map((e) => e.title)).toEqual(["HYPE token unlock scheduled"]);
    expect(d.observations["fng.value"]).toEqual({ value: 72, ts: at(2) });
  });

  test("candles, funding and liquidations load once per asset over the longest window", async () => {
    const { deps } = setup();
    const calls: string[] = [];
    deps.candles1h = async (coin, from, to) => {
      calls.push(`candles ${coin} ${from.toISOString()} ${to.toISOString()}`);
      // the bar opened an hour ago closes at NOW; the in-progress bar (open = NOW) is dropped
      return [{ t: T - 2 * HR, c: 1 }, { t: T - HR, c: 2 }, { t: T, c: 3 }];
    };
    deps.funding = async (coin, from) => (calls.push(`funding ${coin} ${from.toISOString()}`), [{ t: T, rate: 0.0001, premium: 0 } as { t: number; rate: number }]);
    deps.flow = async (asset, metric, since) => {
      calls.push(`flow ${asset} ${metric} ${since.toISOString()}`);
      return [
        { asset, venue: "agg", metric, value: 5, ts: at(1) },
        { asset, venue: "B", metric, value: 7, ts: at(1) },
      ];
    };
    const d = await loadCheckData(deps, [
      { kind: "price_held", asset: "HYPE", op: ">", level: 1, window_h: 12 },
      { kind: "vs_btc", asset: "HYPE", window_h: 72, op: ">", pct: 1 },
      { kind: "funding_z", asset: "BTC", lookback_h: 48, op: ">", z: 1 },
      { kind: "liquidations", asset: "SOL", side: "short", window_h: 24, op: ">", usd: 1 },
    ]);
    expect(calls.sort()).toEqual([
      `candles BTC ${at(73)} ${NOW}`,
      `candles HYPE ${at(73)} ${NOW}`,
      `flow SOL liq_short_usd ${at(25)}`,
      `funding BTC ${at(51)}`,
    ]);
    expect(d.closes?.HYPE).toEqual({ [T - HR]: 1, [T]: 2 });
    expect(d.funding?.BTC).toEqual([{ t: T, rate: 0.0001 }]);
    expect(d.liqs?.["SOL|short"]).toEqual([{ t: T - HR, usd: 5 }]);
  });

  test("a failing tape loader leaves its check unknown", async () => {
    const { deps } = setup();
    deps.candles1h = async () => {
      throw new Error("db down");
    };
    const check = { kind: "price_held", asset: "HYPE", op: ">", level: 1, window_h: 12 } as const;
    const d = await loadCheckData(deps, [check]);
    expect(evaluateCheck(check, d)).toEqual({ status: "unknown" });
  });

  test("a failing source leaves its checks unknown instead of throwing", async () => {
    const { deps } = setup();
    deps.observations = async () => {
      throw new Error("db down");
    };
    const d = await loadCheckData(deps, [{ kind: "metric_threshold", series: "fng.value", op: ">", value: 1 }]);
    expect(d.observations).toEqual({});
  });
});

describe("extractThesis", () => {
  test("strong tier, claim-tagged wrongIf with bad lines dropped and counted", async () => {
    const { deps } = setup();
    const r = await extractThesis(deps, "HYPE grinds higher into the unlock because perp OI keeps rising while funding stays flat; out below $35 or BTC under $79.2K");
    if (!r.ok) throw new Error(r.error);
    expect(r.extraction.claims).toHaveLength(4);
    expect(r.extraction.wrongIf).toEqual([{ tag: "hypothesis", text: "Unlock recipients sell into strength." }]);
    expect(r.trace).toMatchObject({ tier: "strong", model: "strong-model", dropped: 1, promptVersion: "thesis.v2" });
  });

  test("claims and invalidation lines with unsupported numbers or advice are dropped", async () => {
    const bad = {
      ...extraction,
      claims: [...extraction.claims, { kind: "claim", text: "HYPE reaches 47 by Friday", check: { kind: "unknown", reason: "x" } }, { kind: "claim", text: "Sell HYPE here", check: { kind: "unknown", reason: "x" } }],
      invalidation: [...extraction.invalidation, { text: "HYPE below $12" }],
    };
    const { deps } = setup(bad);
    const r = await extractThesis(deps, "HYPE grinds higher into the unlock because perp OI keeps rising; out below $35 or BTC under $79.2K");
    if (!r.ok) throw new Error(r.error);
    expect(r.extraction.claims).toHaveLength(4);
    expect(r.extraction.invalidation).toHaveLength(3);
    expect(r.trace).toMatchObject({ dropped: 4 });
  });

  test("a check outside the catalog fails closed after one retry", async () => {
    const bad = { ...extraction, claims: [{ kind: "claim", text: "x", check: { kind: "vibes", asset: "HYPE" } }] };
    const { deps } = setup(bad);
    const r = await extractThesis(deps, "anything");
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toStartWith("invalid output after retry");
      expect(r.trace.attempts).toBe(2);
    }
  });

  test("no provider → llm not configured", async () => {
    const { deps } = setup(extraction, { provider: null });
    expect(await extractThesis(deps, "x")).toMatchObject({ ok: false, error: "llm not configured" });
  });
});

describe("createThesis / checkThesis / recheckForAssets", () => {
  test("stores claims with code-evaluated statuses and invalidation states", async () => {
    const { store, deps } = setup();
    await seed(store);
    const r = await createThesis(deps, "HYPE grinds higher into the unlock; out below $35 or BTC under $79.2K");
    if (!r.ok) throw new Error(r.error);
    const t = r.thesis;
    expect(t.assets).toEqual(["HYPE", "BTC"]);
    expect(t.claims.map((c) => c.status)).toEqual(["supported", "supported", "supported", "unknown"]);
    expect(t.claims[0]!.evidence).toMatchObject({ value: 15, source: { label: "snapshot" } });
    expect(t.invalidation.map((i) => i.status)).toEqual(["clear", "clear", undefined]);
    expect(t.invalidation[0]!.check).toEqual({ kind: "price_vs_level", asset: "HYPE", op: "<", level: 35 });
    expect(t.checkedAt).toBe(NOW);
    expect(t.trace?.dropped).toBe(1);
    expect(await store.listTheses()).toHaveLength(1);
  });

  test("recheck re-evaluates saved checks without calling the model", async () => {
    const { store, deps, makes } = setup();
    await seed(store);
    const r = await createThesis(deps, "HYPE grinds higher; out below $35 or BTC under $79.2K");
    if (!r.ok) throw new Error(r.error);
    const calls = makes();
    // Price breaks $35 and funding turns negative.
    await store.insertSnapshots([snap("HYPE", 0, { price: 33, oiUsd: 900_000, funding: -0.0002 })]);
    const t = await checkThesis(deps, r.thesis.id);
    expect(makes()).toBe(calls);
    expect(t!.claims.map((c) => c.status)).toEqual(["contradicted", "contradicted", "supported", "unknown"]);
    expect(t!.invalidation[0]!.status).toBe("triggered");
    expect(await checkThesis(deps, "00000000-0000-4000-8000-999999999999")).toBeNull();
  });

  test("recheckAll rechecks every thesis, not only flagged assets", async () => {
    const { store, deps } = setup();
    await seed(store);
    const a = await createThesis(deps, "HYPE thesis");
    const other = await store.insertThesis({ text: "SOL", assets: ["SOL"], claims: [], invalidation: [], wrongIf: [], checkedAt: null });
    const out = await recheckAll(deps);
    expect(out.map((t) => t.id).sort()).toEqual([a.ok ? a.thesis.id : "", other.id].sort());
    expect((await store.getThesis(other.id))!.checkedAt).toBe(NOW);
  });

  test("history grows per check, is capped, and alerts once per transition", async () => {
    const { store, deps } = setup();
    await seed(store);
    const sent: string[] = [];
    const notifier: Notifier = { channels: ["t"], send: async (a) => (sent.push(`${a.title}\n${a.body}`), ["t"]) };
    const d = { ...deps, notifier };
    const r = await createThesis(d, "HYPE grinds higher; out below $35");
    if (!r.ok) throw new Error(r.error);
    expect(r.thesis.history).toHaveLength(1);
    await checkThesis(d, r.thesis.id);
    expect(sent).toEqual([]); // unchanged: no alert
    await store.insertSnapshots([snap("HYPE", 0, { price: 33, funding: -0.0002 })]);
    const t = await checkThesis(d, r.thesis.id);
    expect(t!.history).toHaveLength(3);
    expect(t!.history!.at(-1)!.checks[1]).toEqual({ status: "contradicted", value: -0.0002 });
    // OI and funding claims (supported -> contradicted) + invalidation (clear -> triggered)
    expect(sent).toHaveLength(3);
    expect(sent[1]).toContain("Premise no longer holds: Funding stays positive");
    expect(sent[1]).toContain("HYPE funding positive: now -0.0002 (snapshot,");
    expect(sent[2]).toContain("Premise no longer holds: HYPE below $35");
    expect(sent.join("")).not.toMatch(/consider|close|sell|buy/i);
    await checkThesis(d, r.thesis.id);
    expect(sent).toHaveLength(3); // state unchanged: no repeat

    await store.updateThesis(r.thesis.id, { history: Array.from({ length: HISTORY_CAP }, () => ({ ts: NOW, checks: [] })) });
    expect((await checkThesis(d, r.thesis.id))!.history).toHaveLength(HISTORY_CAP);
  });

  test("two concurrent checks on the same transition send exactly one alert", async () => {
    const { store, deps } = setup();
    await seed(store);
    const sent: string[] = [];
    const d = { ...deps, notifier: { channels: ["t"], send: async (a) => (sent.push(a.title), ["t"]) } as Notifier };
    const r = await createThesis(d, "HYPE grinds higher; out below $35");
    if (!r.ok) throw new Error(r.error);
    await store.insertSnapshots([snap("HYPE", 0, { price: 33, funding: -0.0002 })]);
    await Promise.all([checkThesis(d, r.thesis.id), checkThesis(d, r.thesis.id)]);
    expect(sent).toHaveLength(3);
    expect((await store.getThesis(r.thesis.id))!.history).toHaveLength(2);
  });
});
