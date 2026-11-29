import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { migrate } from "../../../db/migrate.js";
import { newPglite, pgliteDb } from "../testing/pglite.js";

const DIR = new URL("../../../db/migrations/", import.meta.url);
const FILES = readdirSync(DIR).filter((f) => f.endsWith(".sql")).sort();
const quiet = () => {};

test("every migration has a unique NNN_ number (022 is the one allowed duplicate)", () => {
  // 022_enable_rls and 022_narrative_alerts both shipped and are applied; schema_migrations keys by file name,
  // so renaming either would re-run it. The runner orders them by code-unit sort: enable_rls, then narrative_alerts.
  const ALLOWED = new Set(["022"]);
  const byNum = new Map<string, string[]>();
  for (const f of FILES) {
    const n = /^(\d{3})_[a-z0-9_]+\.sql$/.exec(f)?.[1] ?? `bad name: ${f}`;
    byNum.set(n, [...(byNum.get(n) ?? []), f]);
  }
  expect([...byNum.keys()].filter((n) => n.startsWith("bad"))).toEqual([]);
  expect([...byNum].filter(([n, fs]) => fs.length > 1 && !ALLOWED.has(n))).toEqual([]);
  expect(byNum.get("022")).toEqual(["022_enable_rls.sql", "022_narrative_alerts.sql"]);
});

describe("db/migrate.ts on PGlite", () => {
  test("a fresh database runs every migration for real, once", async () => {
    const db = pgliteDb(newPglite());
    expect(await migrate(db, quiet)).toEqual(FILES);
    expect(FILES).toContain("011_platform.sql");
    expect(await migrate(db, quiet)).toEqual([]);
    const rows = await db.query<{ name: string }>("select name from schema_migrations order by name");
    expect(rows.map((r) => r.name)).toEqual(FILES);
  });

  test("every public table has row level security enabled", async () => {
    // Supabase serves public through PostgREST: a table without RLS is open to the anon key.
    const db = pgliteDb(newPglite());
    await migrate(db, quiet);
    const rows = await db.query<{ relname: string }>(
      `select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity order by 1`,
    );
    expect(rows.map((r) => r.relname)).toEqual([]);
  });

  test("an existing database (001–010 applied by hand, no schema_migrations) re-applies them cleanly", async () => {
    const db = pgliteDb(newPglite());
    for (const f of FILES.filter((f) => f <= "010_research.sql")) await db.exec(readFileSync(new URL(f, DIR), "utf8"));
    expect(await migrate(db, quiet)).toEqual(FILES);
    expect((await db.query("select name from schema_migrations")).length).toBe(FILES.length);
  });

  test("two concurrent runs on one database apply each file once", async () => {
    // PGlite is one connection and queues transactions, so this checks the in-lock re-check, not real lock contention.
    const db = pgliteDb(newPglite());
    const [a, b] = await Promise.all([migrate(db, quiet), migrate(db, quiet)]);
    expect([...a, ...b].sort()).toEqual(FILES);
    expect((await db.query("select name from schema_migrations")).length).toBe(FILES.length);
  });

  test("a failing migration rolls back and is not recorded", async () => {
    const db = pgliteDb(newPglite());
    await migrate(db, quiet);
    await db.query("delete from schema_migrations where name = '011_platform.sql'");
    // 011 is idempotent, so make its re-run fail: an index on a view errors.
    await db.exec("drop table hl_positions; create view hl_positions as select 1 as x");
    await expect(migrate(db, quiet)).rejects.toThrow();
    expect((await db.query("select 1 from schema_migrations where name = '011_platform.sql'")).length).toBe(0);
  });

  test("the ledger refuses UPDATE, DELETE and TRUNCATE, and its opportunity cannot be deleted", async () => {
    const db = pgliteDb(newPglite());
    await migrate(db, quiet);
    const [o] = await db.query<{ id: string }>(
      `insert into opportunities (coin, direction, setup_kind, trade_type, status, score, score_version, edge_basis, liquidity_tier, regime, invalidation, dedupe_key)
       values ('BTC', 'long', 'breakout', 'directional', 'new', 1, 'v1', 'unvalidated', 1, 'range', 'below 60k', 'BTC|long|breakout') returning id`,
    );
    await db.query(`insert into ledger_entries (opportunity_id, kind, payload) values ($1::uuid, 'created', '{}'::jsonb)`, [o!.id]);
    await expect(db.query(`update ledger_entries set payload = '{"x":1}'::jsonb`)).rejects.toThrow(/append-only/);
    await expect(db.query(`delete from ledger_entries`)).rejects.toThrow(/append-only/);
    await expect(db.query(`truncate ledger_entries`)).rejects.toThrow(/append-only/);
    await expect(db.query(`delete from opportunities`)).rejects.toThrow();
    expect((await db.query("select * from ledger_entries")).length).toBe(1);
  });

  test("one live opportunity per dedupe key; a closed one frees the slot", async () => {
    const db = pgliteDb(newPglite());
    await migrate(db, quiet);
    const ins = (status: string) =>
      db.query(
        `insert into opportunities (coin, direction, setup_kind, trade_type, status, score, score_version, edge_basis, liquidity_tier, regime, invalidation, dedupe_key)
         values ('BTC', 'long', 'breakout', 'directional', $1, 1, 'v1', 'unvalidated', 1, 'range', 'x', 'BTC|long|breakout')`,
        [status],
      );
    await ins("ready");
    await expect(ins("new")).rejects.toThrow();
    await ins("rejected");
    await ins("expired");
  });

  test("012: 'failed' is a legal status and one outcome per (opportunity, horizon)", async () => {
    const db = pgliteDb(newPglite());
    expect(await migrate(db, quiet)).toContain("012_platform_gate.sql");
    const [o] = await db.query<{ id: string }>(
      `insert into opportunities (coin, direction, setup_kind, trade_type, status, score, score_version, edge_basis, liquidity_tier, regime, invalidation, dedupe_key)
       values ('BTC', 'long', 'breakout', 'directional', 'failed', 1, 'v1', 'unvalidated', 1, 'range', 'x', 'BTC|long|breakout') returning id`,
    );
    await expect(db.query(`update opportunities set status = 'bogus'`)).rejects.toThrow();
    const out = (h: string) => db.query(`insert into ledger_entries (opportunity_id, kind, payload) values ($1::uuid, 'outcome', $2::jsonb)`, [o!.id, JSON.stringify({ horizon: h })]);
    await out("1h");
    await out("4h");
    await expect(out("1h")).rejects.toThrow();
    // Other kinds are not limited.
    for (let i = 0; i < 2; i++) await db.query(`insert into ledger_entries (opportunity_id, kind, payload) values ($1::uuid, 'status', '{"horizon":"1h"}'::jsonb)`, [o!.id]);
  });

  test("013 adds the dedupe cooldown index", async () => {
    const db = pgliteDb(newPglite());
    expect(await migrate(db, quiet)).toContain("013_platform_dedupe_idx.sql");
    const idx = await db.query<{ indexname: string }>("select indexname from pg_indexes where indexname = 'opportunities_dedupe_terminal_idx'");
    expect(idx).toHaveLength(1);
  });

  test("031: one open thesis per subject; revisions and evidence are append-only", async () => {
    const db = pgliteDb(newPglite());
    expect(await migrate(db, quiet)).toContain("031_thesis_ledger.sql");
    const view = (id: string, status: string) =>
      db.query(`insert into thesis_views (id, subject_kind, subject_key, status, stance, head_rev, created_at, updated_at) values ($1, 'asset', 'BTC', $2, 'long', 1, now(), now())`, [id, status]);
    await view("t1", "open");
    await expect(view("t2", "open")).rejects.toThrow();
    await view("t3", "invalidated");
    await view("t4", "closed");
    const rev = (n: number) => db.query(`insert into thesis_revisions (thesis_id, rev, at, author, stance, summary, reason) values ('t1', $1::int, now(), 'agent', 'long', 's', 'r')`, [n]);
    await rev(1);
    await expect(rev(1)).rejects.toThrow();
    const ev = (id: string) => db.query(`insert into thesis_evidence (id, thesis_id, kind, polarity, at, source, dedupe_key) values ($1, 't1', 'web', 'neutral', now(), '{}'::jsonb, 'k')`, [id]);
    await ev("e1");
    await expect(ev("e2")).rejects.toThrow();
    for (const table of ["thesis_revisions", "thesis_evidence"]) {
      await expect(db.query(`update ${table} set at = now()`)).rejects.toThrow(/append-only/);
      await expect(db.query(`delete from ${table}`)).rejects.toThrow(/append-only/);
      await expect(db.query(`truncate ${table}`)).rejects.toThrow(/append-only/);
    }
  });
});
