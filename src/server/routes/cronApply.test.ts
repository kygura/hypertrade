import { describe, expect, test } from "bun:test";
import type { Db } from "../platform/store-pg.js";
import { applySchedule } from "../../../db/cron/apply.js";

const SUPABASE = { extensions: ["pg_cron", "pg_net", "supabase_vault"], preload: "pg_stat_statements, pg_cron, pg_net" as string | Error };

/** A Db that records what ran; `existing` are the Vault secret names already stored, `pg` what the server offers. */
function fake(existing: string[] = [], pg = SUPABASE) {
  const calls: Array<[string, unknown[]?]> = [];
  const db: Db = {
    query: async (text, params) => {
      if (text.includes("pg_available_extensions")) return pg.extensions.map((name) => ({ name })) as never;
      if (text.includes("shared_preload_libraries")) {
        if (pg.preload instanceof Error) throw pg.preload;
        return [{ libs: pg.preload }] as never;
      }
      calls.push([text, params]);
      return (text.startsWith("select id from vault.secrets") && existing.includes(String(params![0])) ? [{ id: "00000000-0000-4000-8000-000000000001" }] : []) as never;
    },
    exec: async (text) => void calls.push([text]),
    tx: async (fn) => fn(db),
  };
  return { db, calls };
}
const ENV = { APP_URL: "https://app.example/", CRON_TOKEN: "tok-secret" };

describe("applySchedule", () => {
  test("does nothing and names what is missing without APP_URL or CRON_TOKEN", async () => {
    const { db, calls } = fake();
    expect(await applySchedule(db, { CRON_TOKEN: "t" }, "select 1")).toBe("APP_URL not set");
    expect(await applySchedule(db, {}, "select 1")).toBe("APP_URL and CRON_TOKEN not set");
    expect(calls).toEqual([]);
  });

  test("creates the secrets (origin without a trailing slash), then runs the schedule; values go as parameters only", async () => {
    const { db, calls } = fake();
    expect(await applySchedule(db, ENV, "begin;\nselect 'schedule';\ncommit;\nselect 2;")).toBeNull();
    expect(calls.map(([t]) => t)).toEqual([
      "create extension if not exists supabase_vault",
      "select id from vault.secrets where name = $1", "select vault.create_secret($1, $2)",
      "select id from vault.secrets where name = $1", "select vault.create_secret($1, $2)",
      "\nselect 'schedule';\n\nselect 2;", // the file's own begin/commit lines are dropped: it runs in the driver's transaction
    ]);
    expect(calls[2]![1]).toEqual(["https://app.example", "hypertrade_app_url"]);
    expect(calls[4]![1]).toEqual(["tok-secret", "hypertrade_cron_token"]);
    expect(calls.some(([t]) => t.includes("tok-secret"))).toBe(false);
  });

  test("on a Postgres without pg_cron, pg_net or Vault it does nothing and says which and what to use instead", async () => {
    const plain = fake([], { extensions: [], preload: "" });
    expect(await applySchedule(plain.db, ENV, "select 1")).toBe(
      'this Postgres has no pg_cron, pg_net, supabase_vault; schedule with CRON_IN_PROCESS=1 or an HTTP pinger on /api/cron/run-due instead (README "Scheduling")',
    );
    expect(plain.calls).toEqual([]);
    const noVault = fake([], { extensions: ["pg_cron", "pg_net"], preload: "pg_cron" });
    expect(await applySchedule(noVault.db, ENV, "select 1")).toMatch(/^this Postgres has no supabase_vault;/);
    const notLoaded = fake([], { extensions: SUPABASE.extensions, preload: "pg_stat_statements" });
    expect(await applySchedule(notLoaded.db, ENV, "select 1")).toMatch(/^this Postgres has no pg_cron in shared_preload_libraries;/);
    expect(notLoaded.calls).toEqual([]);
  });

  test("an unreadable shared_preload_libraries does not block the schedule", async () => {
    const { db } = fake([], { ...SUPABASE, preload: new Error("permission denied") });
    expect(await applySchedule(db, ENV, "select 1")).toBeNull();
  });

  test("an existing secret is updated in place (a rotated token)", async () => {
    const { db, calls } = fake(["hypertrade_cron_token"]);
    await applySchedule(db, ENV, "select 1");
    expect(calls.find(([t]) => t.startsWith("select vault.update_secret"))![1]).toEqual(["00000000-0000-4000-8000-000000000001", "tok-secret"]);
  });
});
