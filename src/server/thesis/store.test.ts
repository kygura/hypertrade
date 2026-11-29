import { beforeAll, describe, expect, test } from "bun:test";
import { migrate } from "../../../db/migrate.js";
import type { LedgerClaim, LedgerEvidence, ThesisRevision, ThesisSubject } from "../../shared/thesisLedger.js";
import { ThesisMemorySchema } from "../../shared/thesisLedger.js";
import type { Db } from "../platform/store-pg.js";
import { newPglite, pgliteDb } from "../testing/pglite.js";
import { ThesisConflictError, ThesisStoreError, thesisStore, type RevisionWrite, type ThesisStore } from "./store.js";
import { MemoryThesisStore } from "./store-memory.js";
import { PgThesisStore } from "./store-pg.js";
import { mergeQueue } from "../queue/merge.js";

// Store parity: one scenario through MemoryThesisStore and PgThesisStore (031/032 thesis migrations on PGlite, applied
// by db/migrate.ts). The assertions run against both, then their outputs must match call for call.

const t = (h: number) => new Date(Date.UTC(2026, 10, 1, h)).toISOString();
const BTC: ThesisSubject = { kind: "asset", key: "BTC" };
const ETF: ThesisSubject = { kind: "theme", key: "eth-etf-flows" };

const rev = (thesisId: string, n: number, over: Partial<ThesisRevision> = {}): ThesisRevision => ({
  thesisId, rev: n, at: t(n), author: "agent", runId: `run-${n}`, stance: "long", summary: `view ${n}`, reason: `why ${n}`, ...over,
});
const claim = (id: string, thesisId: string, addedRev: number, kind: LedgerClaim["kind"] = "claim"): LedgerClaim => ({
  id, thesisId, kind, text: `${kind} ${id}`, check: { kind: "price_vs_level", asset: "BTC", op: kind === "claim" ? ">" : "<", level: 60000 },
  status: "unknown", addedRev, retiredRev: null, checkedAt: null, lastValue: null,
});
const web = (id: string, thesisId: string, claimId: string | null, h: number, url = `https://example.com/${id}`): LedgerEvidence => ({
  id, thesisId, claimId, kind: "web", polarity: "confirms", at: t(h), runId: "run-1", note: "", dedupeKey: `web:${claimId ?? "-"}:${url}`,
  source: { url, ts: null, title: "A source", observed: true },
});
const write = (over: Partial<RevisionWrite> & Pick<RevisionWrite, "revision">): RevisionWrite => ({ addClaims: [], retireClaimIds: [], evidence: [], ...over });

/** Every ThesisStore method, with the expected values asserted inline. */
async function scenario(s: ThesisStore): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  const put = <T>(k: string, v: T): T => ((out[k] = v), v);
  const refused = (p: Promise<unknown>) => expect(p).rejects.toBeInstanceOf(ThesisStoreError);

  expect(await s.getOpen(BTC)).toBeNull();
  expect(await s.getById("t1")).toBeNull();
  expect(await s.memory(BTC, { revisions: 5, evidence: 5 })).toBeNull();
  expect(await s.listOpen()).toEqual([]);

  // create: thesis + rev 1 + claims + evidence together
  const t1 = put(
    "create",
    await s.create(
      { id: "t1", subject: BTC },
      write({ revision: rev("t1", 1), addClaims: [claim("c1", "t1", 1), claim("c2", "t1", 1), claim("i1", "t1", 1, "invalidation")], evidence: [web("e1", "t1", "c1", 1), web("e2", "t1", null, 1)] }),
    ),
  );
  expect(t1).toEqual({ id: "t1", subject: BTC, status: "open", stance: "long", headRev: 1, createdAt: t(1), updatedAt: t(1) });
  expect(await s.getOpen(BTC)).toEqual(t1);
  expect(await s.getById("t1")).toEqual(t1);
  // One open thesis per subject (a conflict: re-read and retry); a failed create leaves nothing behind.
  await expect(s.create({ id: "t9", subject: BTC }, write({ revision: rev("t9", 1), addClaims: [claim("c9", "t9", 1)] }))).rejects.toBeInstanceOf(ThesisConflictError);
  // The asset key is canonical: "btc" is the same subject.
  await expect(s.create({ id: "t9", subject: { kind: "asset", key: "btc" } }, write({ revision: rev("t9", 1) }))).rejects.toBeInstanceOf(ThesisConflictError);
  await refused(s.create({ id: "t9", subject: ETF }, write({ revision: rev("t9", 2) })));
  expect(await s.getById("t9")).toBeNull();
  expect(await s.listClaims("t9")).toEqual([]);
  await expect(s.create({ id: "t9", subject: { kind: "theme", key: "Not A Slug" } }, write({ revision: rev("t9", 1) }))).rejects.toThrow();

  // appendRevision: head + 1 only, retire only live claims, evidence only for known claims; a refusal writes nothing
  await expect(s.appendRevision(write({ revision: rev("t1", 3) }))).rejects.toBeInstanceOf(ThesisConflictError); // stale head
  await refused(s.appendRevision(write({ revision: rev("nope", 2) })));
  await refused(s.appendRevision(write({ revision: rev("t1", 2), addClaims: [claim("c3", "t1", 2)], retireClaimIds: ["ghost"] })));
  await refused(s.appendRevision(write({ revision: rev("t1", 2), addClaims: [claim("c1", "t1", 2)] })));
  await refused(s.appendRevision(write({ revision: rev("t1", 2), addClaims: [claim("c3", "t1", 1)] })));
  await refused(s.appendRevision(write({ revision: rev("t1", 2), addClaims: [claim("c3", "t1", 2)], evidence: [web("e9", "t1", "ghost", 2)] })));
  expect((await s.getById("t1"))!.headRev).toBe(1);
  expect((await s.listClaims("t1")).map((c) => c.id)).toEqual(["c1", "c2", "i1"]);

  const t1r2 = put(
    "rev2",
    await s.appendRevision(
      write({
        revision: rev("t1", 2, { stance: "neutral", at: "2026-11-01T04:00:00+02:00" }),
        addClaims: [claim("c3", "t1", 2)],
        retireClaimIds: ["c2"],
        // e1's key again (skipped), one for the new claim, one for the claim this revision retires.
        evidence: [{ ...web("e3", "t1", "c1", 2), dedupeKey: web("e1", "t1", "c1", 1).dedupeKey }, web("e4", "t1", "c3", 2), web("e5", "t1", "c2", 2)],
      }),
    ),
  );
  expect(t1r2).toEqual({ ...t1, stance: "neutral", headRev: 2, updatedAt: t(2) });
  await refused(s.appendRevision(write({ revision: rev("t1", 3), retireClaimIds: ["c2"] }))); // already retired

  put("claims.all", await s.listClaims("t1"));
  expect((await s.listClaims("t1")).map((c) => [c.id, c.addedRev, c.retiredRev])).toEqual([["c1", 1, null], ["c2", 1, 2], ["i1", 1, null], ["c3", 2, null]]);
  expect((await s.listClaims("t1", { live: true })).map((c) => c.id)).toEqual(["c1", "i1", "c3"]);
  expect((await s.listClaims("t1", { live: false })).map((c) => c.id)).toEqual(["c2"]);
  put("revisions", await s.listRevisions("t1"));
  expect((await s.listRevisions("t1")).map((r) => r.rev)).toEqual([2, 1]);
  expect((await s.listRevisions("t1", { limit: 1 })).map((r) => r.rev)).toEqual([2]);
  put("evidence", await s.listEvidence("t1"));
  // Newest first; same instant → last inserted first.
  expect((await s.listEvidence("t1")).map((e) => e.id)).toEqual(["e5", "e4", "e2", "e1"]);
  expect((await s.listEvidence("t1", { claimId: "c1" })).map((e) => e.id)).toEqual(["e1"]);
  expect((await s.listEvidence("t1", { limit: 2 })).map((e) => e.id)).toEqual(["e5", "e4"]);

  // setClaimCheck
  const checked = put("check", await s.setClaimCheck("c1", { status: "supported", checkedAt: t(3), lastValue: 61234.5 }));
  expect(checked).toMatchObject({ id: "c1", status: "supported", checkedAt: t(3), lastValue: 61234.5, retiredRev: null });
  expect(await s.setClaimCheck("i1", { status: "clear", checkedAt: t(3), lastValue: "no matching event" })).toMatchObject({ status: "clear", lastValue: "no matching event" });
  expect(await s.setClaimCheck("c3", { status: "unknown", checkedAt: t(3), lastValue: null })).toMatchObject({ status: "unknown", checkedAt: t(3), lastValue: null });
  expect(await s.setClaimCheck("ghost", { status: "supported", checkedAt: t(3), lastValue: 1 })).toBeNull();
  // A status of the other kind is refused and changes nothing.
  await expect(s.setClaimCheck("c1", { status: "triggered", checkedAt: t(4), lastValue: 1 })).rejects.toThrow();
  expect((await s.listClaims("t1", { live: true })).map((c) => c.status)).toEqual(["supported", "clear", "unknown"]);

  // Alert marks: a break is pending until marked; unknown keeps the mark; a heal clears it only 6 h after the alert
  // (ALERT_COOLDOWN_MS), so a claim flapping at its level is one alerted break until then.
  expect(await s.pendingAlerts("t1")).toEqual([]);
  await s.setClaimCheck("c3", { status: "contradicted", checkedAt: t(3), lastValue: 59000 });
  put("pending", await s.pendingAlerts("t1"));
  expect((await s.pendingAlerts("t1")).map((c) => [c.id, c.status])).toEqual([["c3", "contradicted"]]);
  expect(await s.markAlerted("c3", "supported", t(3))).toBe(false); // not its status any more
  expect(await s.markAlerted("c3", "contradicted", t(3))).toBe(true);
  expect(await s.markAlerted("c3", "contradicted", t(3))).toBe(false);
  expect(await s.markAlerted("ghost", "contradicted", t(3))).toBe(false);
  expect(await s.pendingAlerts("t1")).toEqual([]);
  await s.setClaimCheck("c3", { status: "unknown", checkedAt: t(3), lastValue: null });
  await s.setClaimCheck("c3", { status: "contradicted", checkedAt: t(3), lastValue: 59000 });
  expect(await s.pendingAlerts("t1")).toEqual([]);
  await s.setClaimCheck("c3", { status: "supported", checkedAt: t(3), lastValue: 61000 });
  await s.setClaimCheck("c3", { status: "contradicted", checkedAt: t(8), lastValue: 59000 }); // 5 h: still the alerted break
  expect(await s.pendingAlerts("t1")).toEqual([]);
  await s.setClaimCheck("c3", { status: "supported", checkedAt: t(9), lastValue: 61000 }); // healed 6 h after the alert
  await s.setClaimCheck("c3", { status: "contradicted", checkedAt: t(9), lastValue: 59000 });
  expect((await s.pendingAlerts("t1")).map((c) => c.id)).toEqual(["c3"]);
  expect(await s.markAlerted("c3", "contradicted", t(9))).toBe(true);
  await s.setClaimCheck("c3", { status: "supported", checkedAt: t(10), lastValue: 61000 });
  await s.setClaimCheck("c3", { status: "contradicted", checkedAt: t(15), lastValue: 59000 }); // a break straight out of a heal, 6 h on
  expect((await s.pendingAlerts("t1")).map((c) => c.id)).toEqual(["c3"]);
  await s.setClaimCheck("c3", { status: "unknown", checkedAt: t(3), lastValue: null });

  // appendEvidence: idempotent on (thesis, dedupeKey)
  const tape: LedgerEvidence = {
    id: "e6", thesisId: "t1", claimId: "c1", kind: "tape", polarity: "confirms", at: t(3), runId: null, note: "unknown → supported", dedupeKey: `tape:c1:supported:${t(3)}`,
    source: { value: 61234.5, source: { label: "hyperliquid", url: "/markets/BTC" }, ts: t(3) },
  };
  expect(await s.appendEvidence(tape)).toBe(true);
  expect(await s.appendEvidence({ ...tape, id: "e7" })).toBe(false);
  expect(await s.appendEvidence({ id: "e8", thesisId: "t1", claimId: null, kind: "record", polarity: "neutral", at: t(3), runId: null, note: "see record", dedupeKey: "record:agent_records:r1", source: { table: "agent_records", id: "r1" } })).toBe(true);
  await refused(s.appendEvidence({ ...tape, id: "e9", claimId: "ghost", dedupeKey: "k9" }));
  await refused(s.appendEvidence({ ...tape, id: "e9", thesisId: "nope", claimId: null, dedupeKey: "k9" }));
  await expect(s.appendEvidence({ ...tape, id: "e9", dedupeKey: "k9", source: { table: "users", id: "1" } } as never)).rejects.toThrow();
  expect((await s.listEvidence("t1")).map((e) => e.id)).toEqual(["e8", "e6", "e5", "e4", "e2", "e1"]);

  // memory
  const mem = put("memory", (await s.memory(BTC, { revisions: 1, evidence: 2 }))!);
  expect(() => ThesisMemorySchema.parse(mem)).not.toThrow();
  expect(mem.thesis).toEqual(t1r2);
  expect(mem.head.rev).toBe(2);
  expect(mem.claims.map((c) => c.id)).toEqual(["c1", "i1", "c3"]);
  expect(mem.revisions.map((r) => r.rev)).toEqual([2]);
  expect(mem.evidence.map((e) => e.id)).toEqual(["e8", "e6"]);

  // a second subject, lists, statuses
  await s.create({ id: "t2", subject: ETF }, write({ revision: rev("t2", 1, { at: t(5), stance: "short" }), addClaims: [claim("i2", "t2", 1, "invalidation")] }));
  put("list.all", await s.list());
  expect((await s.list()).map((x) => x.id)).toEqual(["t2", "t1"]);
  expect((await s.listOpen()).map((x) => x.id)).toEqual(["t2", "t1"]);
  expect((await s.list({ limit: 1 })).map((x) => x.id)).toEqual(["t2"]);
  expect((await s.list({ subject: BTC })).map((x) => x.id)).toEqual(["t1"]);

  expect(await s.setStatus("ghost", "closed", t(6))).toBeNull();
  expect(put("status", await s.setStatus("t1", "invalidated", t(6)))).toEqual({ ...t1r2, status: "invalidated", updatedAt: t(6) });
  expect(await s.getOpen(BTC)).toBeNull();
  await refused(s.appendRevision(write({ revision: rev("t1", 3) }))); // not open
  expect((await s.list({ status: "open" })).map((x) => x.id)).toEqual(["t2"]);
  expect((await s.list({ status: "invalidated" })).map((x) => x.id)).toEqual(["t1"]);
  // With no open thesis, memory is the subject's last one.
  expect((await s.memory(BTC, { revisions: 5, evidence: 0 }))!).toMatchObject({ thesis: { id: "t1", status: "invalidated" }, evidence: [] });

  // The slot is free again; a revision can close its thesis in the same write.
  await s.create({ id: "t3", subject: BTC }, write({ revision: rev("t3", 1, { at: t(7) }), addClaims: [claim("i3", "t3", 1, "invalidation")] }));
  expect((await s.memory(BTC, { revisions: 5, evidence: 5 }))!.thesis.id).toBe("t3");
  expect(put("close", await s.appendRevision(write({ revision: rev("t3", 2, { at: t(8), author: "operator", runId: null }), status: "closed" })))).toMatchObject({ status: "closed", headRev: 2, updatedAt: t(8) });
  put("list.end", await s.list());
  expect((await s.list()).map((x) => [x.id, x.status])).toEqual([["t3", "closed"], ["t1", "invalidated"], ["t2", "open"]]);

  // recentChanges: invalidated theses, flips into a break that still holds, agent stance changes; inclusive of `since`.
  const ETH: ThesisSubject = { kind: "asset", key: "ETH" };
  const flip = (id: string, claimId: string, h: number): LedgerEvidence => ({
    id, thesisId: "t6", claimId, kind: "tape", polarity: "contradicts", at: t(h), runId: null, note: "x", dedupeKey: `tape:${claimId}:${h}`,
    source: { value: 59000, source: { label: "hyperliquid" }, ts: t(h) },
  });
  await s.create({ id: "t6", subject: ETH }, write({ revision: rev("t6", 1, { at: t(10) }), addClaims: [claim("c6", "t6", 1), claim("i6", "t6", 1, "invalidation")] }));
  await s.appendRevision(write({ revision: rev("t6", 2, { at: t(11), stance: "short" }) })); // agent, stance changed
  await s.appendRevision(write({ revision: rev("t6", 3, { at: t(12), stance: "short" }) })); // same stance: nothing
  await s.appendRevision(write({ revision: rev("t6", 4, { at: t(13), stance: "neutral", author: "operator", runId: null }) })); // operator: nothing
  await s.appendEvidence(flip("e10", "c6", 14));
  await s.setClaimCheck("c6", { status: "contradicted", checkedAt: t(14), lastValue: 59000 });
  await s.appendEvidence(flip("e11", "i6", 15));
  await s.setClaimCheck("i6", { status: "triggered", checkedAt: t(15), lastValue: 59000 });
  const brief = async (since: string) => (await s.recentChanges(since)).map((c) => [c.kind, c.thesisId, c.claimId, c.at]);
  put("changes.all", await s.recentChanges(t(0)));
  expect(await brief(t(0))).toEqual([
    ["triggered", "t6", "i6", t(15)], ["contradicted", "t6", "c6", t(14)], ["revised", "t6", null, t(11)], ["invalidated", "t1", null, t(6)], ["revised", "t1", null, t(2)],
  ]);
  expect((await s.recentChanges(t(0)))[2]).toMatchObject({ stance: "short", from: "long", subject: ETH });
  expect((await s.recentChanges(t(0)))[1]).toMatchObject({ check: { kind: "price_vs_level" }, value: 59000, stance: "neutral" });
  expect((await brief(t(11))).map((c) => c[0])).toEqual(["triggered", "contradicted", "revised"]); // `since` is inclusive
  expect((await brief(new Date(Date.parse(t(11)) + 1).toISOString())).map((c) => c[0])).toEqual(["triggered", "contradicted"]);
  expect((await brief(t(6))).map((c) => c[1])).toEqual(["t6", "t6", "t6", "t1"]);
  expect(await brief(t(16))).toEqual([]);
  // A break that healed is no longer a change; a retired claim is not one either.
  await s.setClaimCheck("c6", { status: "supported", checkedAt: t(16), lastValue: 61000 });
  await s.appendRevision(write({ revision: rev("t6", 5, { at: t(17), stance: "neutral", author: "operator", runId: null }), retireClaimIds: ["i6"] }));
  expect((await brief(t(0))).map((c) => [c[0], c[1]])).toEqual([["revised", "t6"], ["invalidated", "t1"], ["revised", "t1"]]);
  put("changes.healed", await s.recentChanges(t(0)));

  // A data gap does not start a new break: contradicted 01:00, dismissed 02:00, unknown 03:00 (recheck writes no row),
  // contradicted again 03:15 (a fresh contradicts row) → still the 01:00 break, and the queue item stays dismissed.
  // A heal (a confirms row) within the 6 h cooldown is the same break too (a claim flapping at its level); a heal
  // and a contradicts row 6 h or more after the break's start date a new one.
  const d2 = (hm: string) => `2026-11-02T${hm}:00.000Z`;
  const tapeRow = (id: string, polarity: "confirms" | "contradicts", at: string): LedgerEvidence => ({
    id, thesisId: "t7", claimId: "c7", kind: "tape", polarity, at, runId: null, note: "x", dedupeKey: `tape:c7:${polarity}:${at}`, source: { value: 59000, source: { label: "hyperliquid" }, ts: at },
  });
  const DOGE: ThesisSubject = { kind: "asset", key: "DOGE" };
  await s.create({ id: "t7", subject: DOGE }, write({ revision: rev("t7", 1, { at: d2("00:00") }), addClaims: [claim("c7", "t7", 1), claim("i7", "t7", 1, "invalidation")] }));
  await s.appendEvidence(tapeRow("e20", "contradicts", d2("01:00")));
  await s.setClaimCheck("c7", { status: "contradicted", checkedAt: d2("01:00"), lastValue: 59000 });
  await s.setClaimCheck("c7", { status: "unknown", checkedAt: d2("03:00"), lastValue: null });
  await s.appendEvidence(tapeRow("e21", "contradicts", d2("03:15")));
  await s.setClaimCheck("c7", { status: "contradicted", checkedAt: d2("03:15"), lastValue: 59000 });
  const gap = (await s.recentChanges(d2("00:00"))).filter((c) => c.thesisId === "t7");
  put("changes.gap", gap);
  expect(gap.map((c) => [c.kind, c.claimId, c.at])).toEqual([["contradicted", "c7", d2("01:00")]]);
  const queue = mergeQueue({
    day: "2026-11-02", now: new Date(d2("04:00")), cap: 8, guest: false, triage: { ok: [] }, thesis: { ok: gap }, records: [], opportunities: { ok: [] }, radar: { ok: [] },
    novelty: { ok: [] }, rules: { ok: [] }, definitions: { ok: [] }, dismissals: [{ day: "2026-11-02", coin: "DOGE", dismissedAt: d2("02:00") }],
  });
  expect(queue.items.map((i) => [i.coin, i.state])).toEqual([["DOGE", "dismissed"]]);
  // A break that started before the window is not a change inside it.
  expect((await s.recentChanges(d2("02:00"))).filter((c) => c.thesisId === "t7")).toEqual([]);
  await s.appendEvidence(tapeRow("e22", "confirms", d2("04:00")));
  await s.setClaimCheck("c7", { status: "supported", checkedAt: d2("04:00"), lastValue: 61000 });
  await s.appendEvidence(tapeRow("e23", "contradicts", d2("05:00")));
  await s.setClaimCheck("c7", { status: "contradicted", checkedAt: d2("05:00"), lastValue: 59000 });
  expect((await s.recentChanges(d2("00:00"))).filter((c) => c.thesisId === "t7").map((c) => c.at)).toEqual([d2("01:00")]);
  await s.appendEvidence(tapeRow("e24", "confirms", d2("07:00")));
  await s.setClaimCheck("c7", { status: "supported", checkedAt: d2("07:00"), lastValue: 61000 });
  await s.appendEvidence(tapeRow("e25", "contradicts", d2("07:15")));
  await s.setClaimCheck("c7", { status: "contradicted", checkedAt: d2("07:15"), lastValue: 59000 });
  expect((await s.recentChanges(d2("00:00"))).filter((c) => c.thesisId === "t7").map((c) => c.at)).toEqual([d2("07:15")]);

  // Two creates for one free subject at once: exactly one wins, the other is a conflict, one thesis is open.
  const SOL: ThesisSubject = { kind: "asset", key: "SOL" };
  const race = await Promise.allSettled(
    ["t4", "t5"].map((id) => s.create({ id, subject: SOL }, write({ revision: rev(id, 1, { at: t(9) }), addClaims: [claim(`i-${id}`, id, 1, "invalidation")] }))),
  );
  expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  const lost = race.filter((r): r is PromiseRejectedResult => r.status === "rejected");
  expect(lost).toHaveLength(1);
  expect(lost[0]!.reason).toBeInstanceOf(ThesisConflictError);
  expect((await s.listOpen()).filter((x) => x.subject.key === "SOL")).toHaveLength(1);
  return out;
}

describe("ThesisStore parity", () => {
  let mem: Record<string, unknown>;
  let pg: Record<string, unknown>;
  beforeAll(async () => {
    mem = await scenario(new MemoryThesisStore());
    const db = pgliteDb(newPglite());
    await migrate(db, () => {});
    pg = await scenario(new PgThesisStore(db));
  });

  test("memory and Postgres agree call for call", () => {
    expect(Object.keys(pg)).toEqual(Object.keys(mem));
    for (const k of Object.keys(mem)) expect({ [k]: pg[k] }).toEqual({ [k]: mem[k] });
  });
});

test("pg: a create that raced past the open-subject read hits the unique index and is the same conflict", async () => {
  const db = pgliteDb(newPglite());
  await migrate(db, () => {});
  // Hide the pre-insert read, as when two transactions both read before either inserts.
  const blind = (d: Db): Db => ({ ...d, query: (text, params) => (text.startsWith("select 1 from thesis_views") ? Promise.resolve([]) : d.query(text, params)), tx: (fn) => d.tx((x) => fn(blind(x))) });
  const s = new PgThesisStore(blind(db));
  await s.create({ id: "t1", subject: BTC }, write({ revision: rev("t1", 1) }));
  await expect(s.create({ id: "t2", subject: BTC }, write({ revision: rev("t2", 1) }))).rejects.toBeInstanceOf(ThesisConflictError);
  expect((await s.listOpen()).map((x) => x.id)).toEqual(["t1"]);
});

test("thesisStore() is one in-memory store without a database", () => {
  expect(thesisStore(false)).toBeInstanceOf(MemoryThesisStore);
  expect(thesisStore(false)).toBe(thesisStore(false));
});

// postgres.js (prepare:false, fetch_types:false) JSON-encodes a param typed jsonb again and has no array params;
// PGlite cannot reproduce either, hence the source guard (as platform/store-pg.guard.test.ts).
test("store-pg.ts has no $N::jsonb param casts and no array params", async () => {
  const src = await Bun.file(new URL("./store-pg.ts", import.meta.url)).text();
  expect(src).not.toMatch(/\$\d+::jsonb/);
  expect(src).not.toMatch(/any\(\$\d+|\$\d+::\w+\[\]/);
});
