import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CRON_JOBS, cronMatches, dueJobs, enabledJobs, nextFire, type CronJobSpec } from "./jobs";

// The manifest is the one job list; schedule.sql (pg_cron) and vercel.json (daily backstops) are kept as files and must
// say exactly what it says. cronLoop.test.ts checks the in-process adapter; run-due reads the manifest directly.

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
const sql = read("../../../db/cron/schedule.sql").replace(/--[^\n]*/g, "");
const rows = [...sql.matchAll(/\(\s*'(hypertrade-[^']*)'\s*,\s*'([^']*)'\s*,\s*'(\/api\/[^']*)'\s*,\s*'([^']*)'\s*\)/g)].map(
  ([, name, cron, path, sw]) => ({ name, cron, path, switch: sw }),
);
const vercel = JSON.parse(read("../../../vercel.json")) as { crons: { path: string; schedule: string }[] };

describe("job manifest parity", () => {
  test("db/cron/schedule.sql has exactly the manifest's jobs (name, cron, path, switch)", () => {
    const fromManifest = CRON_JOBS.map(({ name, cron, path, switch: sw }) => ({ name, cron, path, switch: sw }));
    const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
    expect(rows.sort(byName)).toEqual(fromManifest.sort(byName));
  });

  test("vercel.json crons are the manifest's daily backstops", () => {
    const fromManifest = CRON_JOBS.flatMap((j) => (j.vercel ? [{ path: j.path, schedule: j.vercel }] : []));
    const byPath = (a: { path: string }, b: { path: string }) => a.path.localeCompare(b.path);
    expect([...vercel.crons].sort(byPath)).toEqual(fromManifest.sort(byPath));
  });

  test("every job is POST, uniquely named, and parses", () => {
    expect(new Set(CRON_JOBS.map((j) => j.name)).size).toBe(CRON_JOBS.length);
    for (const j of CRON_JOBS) {
      expect(j.method).toBe("POST");
      expect(nextFire(j.cron, new Date("2026-11-29T00:00:00Z"))).not.toBeNull();
    }
  });
});

describe("cronMatches / nextFire", () => {
  test.each([
    ["0,15,30,45 * * * *", "2026-11-29T10:15:00Z", true],
    ["0,15,30,45 * * * *", "2026-11-29T10:16:00Z", false],
    ["41 3 * * *", "2026-11-29T03:41:59Z", true],
    ["41 3 * * *", "2026-11-29T04:41:00Z", false],
    ["*/20 9-17 * * 1-5", "2026-11-30T09:40:00Z", true], // Monday
    ["*/20 9-17 * * 1-5", "2026-11-29T09:40:00Z", false], // Sunday
    ["0 0 1 * 0", "2026-11-29T00:00:00Z", true], // dom or dow when both are restricted
    ["0 0 * * 7", "2026-11-29T00:00:00Z", true], // 7 is Sunday
  ])("%s at %s → %p", (expr, iso, want) => expect(cronMatches(expr, new Date(iso))).toBe(want));

  test("rejects malformed expressions", () => {
    for (const bad of ["* * * *", "60 * * * *", "*/0 * * * *", "a * * * *"]) expect(() => cronMatches(bad, new Date())).toThrow();
  });

  test("next fire is the first matching minute strictly after", () => {
    expect(nextFire("0,15,30,45 * * * *", new Date("2026-11-29T10:15:00Z"))?.toISOString()).toBe("2026-11-29T10:30:00.000Z");
    expect(nextFire("41 3 * * *", new Date("2026-11-29T03:41:00Z"))?.toISOString()).toBe("2026-11-30T03:41:00.000Z");
  });
});

describe("dueJobs", () => {
  const j = (name: string, cron: string): CronJobSpec => ({ name, cron, path: `/api/cron/${name}`, method: "POST", switch: "on", note: "" });
  const quarter = j("quarter", "0,15,30,45 * * * *");
  const hourly = j("hourly", "14 * * * *");
  const daily = j("daily", "41 3 * * *");
  const jobs = [quarter, hourly, daily];
  const due = (iso: string, window: number) => dueJobs(jobs, new Date(iso), window).map((d) => `${d.job.name}@${d.slot.toISOString().slice(11, 16)}>${d.next.toISOString().slice(11, 16)}`);

  test.each<[string, string, number, string[]]>([
    ["per-minute ping on a quarter minute", "2026-11-29T10:15:20Z", 1, ["quarter@10:15>10:30"]],
    ["per-minute ping off schedule", "2026-11-29T10:16:00Z", 1, []],
    ["per-minute ping on the hourly minute", "2026-11-29T10:14:00Z", 1, ["hourly@10:14>11:14"]],
    ["15-min ping: the quarter's jobs, oldest first", "2026-11-29T10:15:00Z", 15, ["hourly@10:14>11:14", "quarter@10:15>10:30"]],
    ["20-min window holds two quarter minutes: one run, latest slot", "2026-11-29T10:30:00Z", 20, ["hourly@10:14>11:14", "quarter@10:30>10:45"]],
    ["window covers the current minute and the 14 before it", "2026-11-29T10:29:00Z", 15, ["quarter@10:15>10:30"]],
    ["one minute shorter misses the slot", "2026-11-29T10:29:00Z", 14, []],
    ["daily job inside the window", "2026-11-29T03:45:00Z", 15, ["daily@03:41>03:41", "quarter@03:45>04:00"]],
    ["daily job outside the window", "2026-11-29T04:00:00Z", 15, ["quarter@04:00>04:15"]],
  ])("%s", (_, iso, window, want) => expect(due(iso, window)).toEqual(want));

  test("a job runs at most once per window however many of its minutes fall inside", () => {
    const d = dueJobs([j("every", "* * * * *")], new Date("2026-11-29T10:30:00Z"), 60);
    expect(d.length).toBe(1);
    expect(d[0]!.slot.toISOString()).toBe("2026-11-29T10:30:00.000Z");
  });

  test("INTEL_ENABLED=false and DESK_ENABLED=false switch their jobs off; default on", () => {
    expect(enabledJobs(CRON_JOBS, {}).length).toBe(CRON_JOBS.length);
    const off = enabledJobs(CRON_JOBS, { INTEL_ENABLED: "false", DESK_ENABLED: "false" });
    expect(off.some((x) => x.switch !== "on")).toBe(false);
    expect(off.length).toBe(CRON_JOBS.filter((x) => x.switch === "on").length);
  });
});
