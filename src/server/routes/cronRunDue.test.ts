import { describe, expect, test } from "bun:test";
import type { CronJobSpec } from "../cron/jobs.js";
import { cronRunDueRoutes, runDue, type RunDueClaim, type RunDueDeps } from "./cronRunDue.js";
import { app } from "../../../api/index.js";

process.env.CRON_TOKEN ??= "run-due-test-token";

const j = (name: string, cron: string): CronJobSpec => ({ name, cron, path: `/api/cron/${name}`, method: "POST", switch: "on", note: "" });
const JOBS = [j("a", "0,15,30,45 * * * *"), j("b", "14 * * * *")];

/** Run leases as acquireLease keeps them: held until expiry, keyed by job. */
function leases(clock: () => number): RunDueClaim & { held: Map<string, { holder: string; until: number }> } {
  const held = new Map<string, { holder: string; until: number }>();
  return {
    held,
    acquire: async (job, holder, ttl) => {
      const cur = held.get(job);
      if (cur && cur.until > clock()) return false;
      held.set(job, { holder, until: clock() + ttl });
      return true;
    },
    release: async (job, holder) => {
      const cur = held.get(job);
      if (cur?.holder === holder) held.set(job, { holder, until: clock() });
    },
  };
}

function setup(o: { status?: number; hang?: boolean; throwOn?: string } = {}) {
  let now = new Date("2026-11-29T10:15:10Z");
  const claim = leases(() => now.getTime());
  const sent: { url: string; headers: Record<string, string> }[] = [];
  const deps: RunDueDeps = {
    jobs: JOBS,
    claim,
    now: () => now,
    acceptMs: 20,
    fetch: (url, init) => {
      sent.push({ url, headers: init.headers as Record<string, string> });
      if (o.throwOn && url.endsWith(o.throwOn)) return Promise.reject(new Error("connect refused"));
      if (o.hang) return new Promise((_, rej) => init.signal!.addEventListener("abort", () => rej(new Error("aborted"))));
      return Promise.resolve(new Response("{}", { status: o.status ?? 200 }));
    },
  };
  const opts = { origin: "https://app.example", auth: { "x-cron-token": "tok" }, windowMin: 15 };
  return { deps, sent, claim, opts, set: (iso: string) => void (now = new Date(iso)) };
}

describe("runDue", () => {
  test("posts each due job to its route on the origin, forwarding the token, oldest slot first", async () => {
    const { deps, sent, opts } = setup();
    const r = await runDue(deps, opts);
    expect(r.status).toBe(200);
    expect(sent.map((s) => s.url)).toEqual(["https://app.example/api/cron/b", "https://app.example/api/cron/a"]);
    expect(sent[0]!.headers["x-cron-token"]).toBe("tok");
    expect(r.body.jobs.map((x) => [x.name, x.outcome])).toEqual([["b", 200], ["a", 200]]);
  });

  test("a retried ping in the same slot sends nothing; the next slot sends again", async () => {
    const { deps, sent, opts, set } = setup();
    await runDue(deps, opts);
    set("2026-11-29T10:16:00Z");
    const retry = await runDue(deps, opts);
    expect(retry.body.jobs.map((x) => x.outcome)).toEqual(["skipped", "skipped"]);
    expect(sent.length).toBe(2);
    set("2026-11-29T10:30:00Z");
    const next = await runDue(deps, opts);
    expect(next.body.jobs.map((x) => [x.name, x.outcome])).toEqual([["a", 200]]);
  });

  test("a job still running after the accept wait is left running and keeps its claim", async () => {
    const { deps, claim, opts } = setup({ hang: true });
    const r = await runDue(deps, opts);
    expect(r.status).toBe(200);
    expect(r.body.jobs.map((x) => x.outcome)).toEqual(["running", "running"]);
    expect(await claim.acquire("a", "other", 1000)).toBe(false);
  });

  test("a failed send answers 500 and gives the claim back for the next ping", async () => {
    const { deps, sent, opts } = setup({ throwOn: "/a" });
    const r = await runDue(deps, opts);
    expect(r.status).toBe(500);
    expect(r.body.jobs.find((x) => x.name === "a")).toMatchObject({ outcome: "failed", error: "connect refused" });
    deps.fetch = async (url) => (sent.push({ url, headers: {} }), new Response("{}"));
    const again = await runDue(deps, opts);
    expect(again.body.jobs.map((x) => [x.name, x.outcome])).toEqual([["b", "skipped"], ["a", 200]]);
  });

  test("a 5xx answer is reported as a failure", async () => {
    const { deps, opts } = setup({ status: 503 });
    expect((await runDue(deps, opts)).status).toBe(500);
  });
});

describe("POST /api/cron/run-due", () => {
  test("is mounted behind the cron token", async () => {
    const res = await app.request("/api/cron/run-due", { method: "POST" });
    expect(res.status).toBe(401);
  });

  test("dispatches with the caller's token and the window from the query", async () => {
    const { deps, sent } = setup();
    const route = cronRunDueRoutes(() => deps);
    const res = await route.request("https://self.example/run-due?window=1", { method: "POST", headers: { "x-cron-token": process.env.CRON_TOKEN! } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { windowMin: number };
    expect(body.windowMin).toBe(1);
    expect(sent.map((s) => s.url)).toEqual([`${process.env.APP_URL?.replace(/\/+$/, "") || "https://self.example"}/api/cron/a`]);
    expect(sent[0]!.headers["x-cron-token"]).toBe(process.env.CRON_TOKEN!);
  });
});
