import { describe, expect, test } from "bun:test";
import type { AgentRecord } from "../../shared/agentRecords.js";
import type { ExtremeRecord } from "../../shared/extremes.js";
import type { EvidencePolarity, RevisionInputRaw, ThesisStance } from "../../shared/thesisLedger.js";
import { record } from "../moves/agent.fixture.js";
import { bridgeAgentRecord, bridgeExtremeVerdict, recordOutcomePolarity, type BridgeDeps } from "./bridge.js";
import { revise } from "./ledger.js";
import { MemoryThesisStore } from "./store-memory.js";

const T0 = Date.UTC(2026, 10, 1);

function harness() {
  let n = 0;
  const store = new MemoryThesisStore();
  const deps: BridgeDeps = { store, now: () => new Date(T0), id: () => `e${++n}`, log: () => {} };
  const open = (key: string, stance: ThesisStance = "long") =>
    revise(store, { kind: "asset", key }, {
      stance, summary: `${key} view`, reason: "first", author: "agent",
      addClaims: [{ kind: "invalidation", text: `${key} loses the low`, check: { kind: "unknown" } }],
    } satisfies RevisionInputRaw, { now: () => new Date(T0), id: () => `t${++n}` });
  return { store, deps, open };
}

const grade = (hit: boolean, falsified = false): AgentRecord["grade"] => ({ atHours: 24, px: 104, btcPx: 61200, relPct: hit ? 2 : -2, hit, falsifiedAt: falsified ? new Date(T0).toISOString() : null });

describe("recordOutcomePolarity", () => {
  const cases: Array<[ThesisStance, AgentRecord["direction"], AgentRecord["status"], AgentRecord["grade"], EvidencePolarity]> = [
    ["long", "long", "graded", grade(true), "confirms"],
    ["long", "long", "graded", grade(false), "contradicts"],
    ["long", "long", "falsified", grade(false, true), "contradicts"],
    ["long", "short", "graded", grade(true), "contradicts"],
    ["long", "short", "graded", grade(false), "confirms"],
    ["long", "short", "falsified", grade(false, true), "confirms"],
    ["short", "short", "graded", grade(true), "confirms"],
    ["short", "short", "falsified", grade(false, true), "contradicts"],
    ["short", "long", "graded", grade(true), "contradicts"],
    ["short", "long", "falsified", grade(false, true), "confirms"],
    ["neutral", "long", "graded", grade(true), "neutral"],
    ["long", null, "graded", null, "neutral"],
    ["long", "long", "open", null, "neutral"],
    ["long", "long", "failed", null, "neutral"],
  ];
  test.each(cases)("stance %s, record %s %s → expected", (stance, direction, status, g, want) => {
    expect(recordOutcomePolarity(stance, { direction, status, grade: g })).toBe(want);
  });
});

describe("bridgeAgentRecord", () => {
  test("no open thesis: nothing written and no thesis created", async () => {
    const { store, deps } = harness();
    expect(await bridgeAgentRecord(deps, record({ id: "r1", coin: "SOL" }))).toBe(false);
    expect(await store.list({ limit: 10 })).toEqual([]);
  });

  test("created then closed: one neutral row with the claim, one polarity row; repeats are no-ops", async () => {
    const { store, deps, open } = harness();
    const { thesis } = await open("SOL", "short");
    const created = record({ id: "r1", coin: "SOL", direction: "long" });
    expect(await bridgeAgentRecord(deps, created)).toBe(true);
    expect(await bridgeAgentRecord(deps, created)).toBe(false);
    const graded = { ...created, status: "graded" as const, grade: grade(true) };
    expect(await bridgeAgentRecord(deps, graded)).toBe(true);
    expect(await bridgeAgentRecord(deps, graded)).toBe(false);
    const rows = await store.listEvidence(thesis.id);
    expect(rows.map((e) => [e.kind, e.polarity, e.source, e.claimId, e.dedupeKey])).toEqual([
      ["record", "contradicts", { table: "agent_records", id: "r1" }, null, "record:agent_records:r1:closed"],
      ["record", "neutral", { table: "agent_records", id: "r1" }, null, "record:agent_records:r1:created"],
    ]);
    expect(rows[1]!.note).toBe("A token unlock hit the book.");
    expect(rows[0]!.note).toContain("graded hit long at 24h, +2.00% vs BTC");
  });

  test("records with no claim (in flight, no_cause, failed, capped) write nothing; another coin's thesis is untouched", async () => {
    const { store, deps, open } = harness();
    const { thesis } = await open("SOL");
    for (const r of [record({ id: "a", claim: "" }), record({ id: "b", status: "no_cause", claim: "" }), record({ id: "c", status: "failed" }), record({ id: "d", status: "capped" }), record({ id: "e", coin: "ETH" })])
      expect(await bridgeAgentRecord(deps, r)).toBe(false);
    expect(await store.listEvidence(thesis.id)).toEqual([]);
  });

  test("a failing store is logged, never thrown", async () => {
    const { deps } = harness();
    const logs: unknown[] = [];
    const broken = { ...deps, log: (...a: unknown[]) => logs.push(a), store: { ...deps.store, getOpen: async () => { throw new Error("db down"); } } as unknown as BridgeDeps["store"] };
    expect(await bridgeAgentRecord(broken, record())).toBe(false);
    expect(logs).toHaveLength(1);
  });
});

describe("bridgeExtremeVerdict", () => {
  const rec = (coin: string): ExtremeRecord => ({
    event: { key: `oi_flush|${coin}|long`, kind: "oi_flush", coin, side: "long", ts: new Date(T0).toISOString(), window: "24h", mark: 100, severity: 3, facts: {}, line: "OI flushed" },
    delivery: "woken",
    verdict: { key: `oi_flush|${coin}|long`, stance: "take", direction: "long", killPx: 90, cause: "Liquidations after the unlock.", sources: [] },
    verdictAt: new Date(T0).toISOString(),
    verdictMark: 100,
    opportunityId: null,
  });

  test("one neutral record row on the open thesis, deduped; no thesis is a no-op", async () => {
    const { store, deps, open } = harness();
    expect(await bridgeExtremeVerdict(deps, rec("SOL"))).toBe(false);
    const { thesis } = await open("SOL");
    expect(await bridgeExtremeVerdict(deps, rec("SOL"))).toBe(true);
    expect(await bridgeExtremeVerdict(deps, rec("SOL"))).toBe(false);
    const [row, ...rest] = await store.listEvidence(thesis.id);
    expect(rest).toEqual([]);
    const id = `oi_flush|SOL|long@${new Date(T0).toISOString()}`;
    expect(row).toMatchObject({ kind: "record", polarity: "neutral", claimId: null, source: { table: "extreme_events", id }, dedupeKey: `record:extreme_events:${id}` });
    expect(row!.note).toBe("take long kill 90 on oi_flush long: Liquidations after the unlock.");
  });

  test("a coin spelled as the tape spells it finds a thesis opened under another spelling", async () => {
    const { store, deps, open } = harness();
    const eth = (await open("eth")).thesis;
    const tsla = (await open("XYZ:tsla")).thesis;
    expect(await bridgeExtremeVerdict(deps, rec("ETH"))).toBe(true);
    expect(await bridgeAgentRecord(deps, record({ id: "r9", coin: "ETH" }))).toBe(true);
    expect(await bridgeExtremeVerdict(deps, rec("xyz:TSLA"))).toBe(true);
    expect(await store.listEvidence(eth.id)).toHaveLength(2);
    expect(await store.listEvidence(tsla.id)).toHaveLength(1);
  });
});
