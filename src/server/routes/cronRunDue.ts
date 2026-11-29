import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { requireCronToken } from "../auth.js";
import { CRON_JOBS, dueJobs, enabledJobs, type CronJobSpec, type DueJob } from "../cron/jobs.js";
import * as db from "../db.js";

// POST /api/cron/run-due, cron token: the one URL a plain HTTP scheduler pings (.github/workflows/cron.yml, Crontap,
// cron-job.org, a systemd timer). It POSTs every manifest job (src/server/cron/jobs.ts) due in the last `window`
// minutes (?window=, default 20, 1–60) to the job's own route on this deployment, the way pg_net does for pg_cron:
// each job runs in its own request with its own time budget and lease, so the dispatcher answers in seconds.
//
// Once per slot: before sending, the dispatcher claims (job, slot) with a run lease (sync_state '_cron'/<job>, the
// acquireLease helper) that lasts until the job's next minute, so a retried or overlapping ping finds it held and skips
// it; without a database the claim lives in this process. A send that fails gives its claim back for the next ping.
// Pinged every minute, it sends each job at its own minute; pinged every 15, the quarter's jobs go one after another,
// a few seconds apart, oldest slot first.

export const RUN_DUE_WINDOW_MIN = 20;
/** How long to wait for a job's answer before leaving it running (the job's request is already sent). */
export const RUN_DUE_ACCEPT_MS = 5_000;

export interface RunDueClaim {
  acquire(job: string, holder: string, ttlMs: number): Promise<boolean>;
  release(job: string, holder: string): Promise<void>;
}

export interface RunDueDeps {
  jobs: readonly CronJobSpec[];
  claim: RunDueClaim;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  now: () => Date;
  acceptMs?: number;
}

export type RunDueResult = {
  name: string;
  path: string;
  slot: string;
  /** HTTP status if the job answered within the accept wait, "running" if it was still going, "skipped" if already claimed. */
  outcome: number | "running" | "skipped" | "failed";
  error?: string;
};

const memoryClaims = new Map<string, { holder: string; until: number }>();
const memoryClaim: RunDueClaim = {
  acquire: async (job, holder, ttlMs) => {
    const cur = memoryClaims.get(job);
    if (cur && cur.until > Date.now()) return false;
    memoryClaims.set(job, { holder, until: Date.now() + ttlMs });
    return true;
  },
  release: async (job, holder) => {
    if (memoryClaims.get(job)?.holder === holder) memoryClaims.delete(job);
  },
};
const dbClaim: RunDueClaim = {
  acquire: (job, holder, ttlMs) => db.acquireLease("_cron", job, holder, ttlMs),
  release: (job, holder) => db.releaseLease("_cron", job, holder),
};

const defaultDeps = (): RunDueDeps => ({
  jobs: enabledJobs(CRON_JOBS, process.env),
  claim: db.databaseUrl() ? dbClaim : memoryClaim,
  fetch: (url, init) => fetch(url, init),
  now: () => new Date(),
});

/** Sends one due job unless its slot is claimed already. Never throws. */
async function send(d: DueJob, origin: string, auth: Record<string, string>, deps: RunDueDeps): Promise<RunDueResult> {
  const base = { name: d.job.name, path: d.job.path, slot: d.slot.toISOString() };
  const holder = `${base.slot}/${randomUUID()}`;
  const ttl = d.next.getTime() - deps.now().getTime();
  try {
    if (ttl <= 0 || !(await deps.claim.acquire(d.job.name, holder, ttl))) return { ...base, outcome: "skipped" };
  } catch (err) {
    return { ...base, outcome: "failed", error: `claim: ${err instanceof Error ? err.message : String(err)}` };
  }
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), deps.acceptMs ?? RUN_DUE_ACCEPT_MS);
  try {
    const res = await deps.fetch(`${origin}${d.job.path}`, {
      method: d.job.method,
      headers: { ...auth, "content-type": "application/json" },
      body: "{}",
      signal: ctl.signal,
    });
    void res.body?.cancel().catch(() => {});
    return { ...base, outcome: res.status };
  } catch (err) {
    if (ctl.signal.aborted) return { ...base, outcome: "running" };
    await deps.claim.release(d.job.name, holder).catch(() => {});
    return { ...base, outcome: "failed", error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

/** Dispatches the due jobs one after another. 500 when a send failed or a job answered 5xx within the accept wait. */
export async function runDue(deps: RunDueDeps, o: { origin: string; auth: Record<string, string>; windowMin: number }) {
  const due = dueJobs(deps.jobs, deps.now(), o.windowMin);
  const results: RunDueResult[] = [];
  for (const d of due) results.push(await send(d, o.origin, o.auth, deps));
  const bad = results.filter((r) => r.outcome === "failed" || (typeof r.outcome === "number" && r.outcome >= 500));
  return { status: bad.length ? (500 as const) : (200 as const), body: { ok: bad.length === 0, at: deps.now().toISOString(), windowMin: o.windowMin, jobs: results } };
}

export function cronRunDueRoutes(deps: () => RunDueDeps = defaultDeps) {
  return new Hono().post("/run-due", requireCronToken, async (c) => {
    const w = Number(c.req.query("window") ?? RUN_DUE_WINDOW_MIN);
    const windowMin = Number.isInteger(w) && w >= 1 && w <= 60 ? w : RUN_DUE_WINDOW_MIN;
    const origin = process.env.APP_URL?.trim().replace(/\/+$/, "") || new URL(c.req.url).origin;
    // Forward the credential this request was let in with.
    const auth: Record<string, string> = {};
    const token = c.req.header("x-cron-token");
    const authorization = c.req.header("authorization");
    if (token) auth["x-cron-token"] = token;
    else if (authorization) auth.authorization = authorization;
    const { status, body } = await runDue(deps(), { origin, auth, windowMin });
    return c.json(body, status);
  });
}
