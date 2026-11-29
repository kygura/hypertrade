// The job manifest: every scheduled HTTP job as data. Three schedulers read it, and
// src/server/cron/jobs.test.ts fails when one drifts:
//   - in process (src/server/platform/cronLoop.ts, CRON_IN_PROCESS=1 on the always-on server);
//   - pg_cron (db/cron/schedule.sql, applied by `bun run db:schedule` where pg_cron, pg_net and Vault exist);
//   - any HTTP pinger on POST /api/cron/run-due (src/server/routes/cronRunDue.ts; .github/workflows/cron.yml).
// vercel.json `crons` hold the daily backstops named in `vercel` below.
// Cron expressions are UTC, five fields. No two HTTP jobs share a minute (pg_net batches same-minute calls side by side).

export type CronSwitch = "on" | "intel" | "desk";

export interface CronJobSpec {
  name: string;
  path: string;
  method: "POST";
  cron: string;
  /** "intel": off with INTEL_ENABLED=false; "desk": off with DESK_ENABLED=false (schedule.sql's switches). */
  switch: CronSwitch;
  /** The worker loop in scripts/server.ts that does this job's work; the in-process cron leaves it out. */
  loop?: string;
  /** vercel.json daily backstop schedule, if any. */
  vercel?: string;
  /** Lease and time limits the route enforces itself. */
  note: string;
}

const job = (name: string, cron: string, path: string, note: string, extra: Partial<CronJobSpec> = {}): CronJobSpec => ({
  name: `hypertrade-${name}`, path, method: "POST", cron, switch: "on", note, ...extra,
});

export const CRON_JOBS: readonly CronJobSpec[] = [
  job("collect", "0,15,30,45 * * * *", "/api/cron/collect", "hard stop 240 s; spill replay only via pg_cron", { vercel: "0 6 * * *" }),
  job("backfill", "2,17,32,47 * * * *", "/api/cron/backfill", "budget 170 s, hard stop 240 s", { vercel: "0 8 * * *" }),
  job("platform-tick", "4,19,34,49 * * * *", "/api/cron/platform-tick", "lease _platform/tick", { loop: "scanner + outcomes + prune" }),
  job("moves", "5 * * * *", "/api/cron/moves", "lease moves", { loop: "moves-runs" }),
  job("seed-snapshots", "6,21,36,51 * * * *", "/api/cron/seed-snapshots", "no-op without COINALYZE_API_KEY"),
  job("moves-agent", "7,22,37,52 * * * *", "/api/cron/moves-agent", "lease moves-agent", { loop: "moves-agent" }),
  job("seed-deep", "41 3 * * *", "/api/cron/seed-snapshots/deep", "14-day pass", { loop: "scanner (5-min rows)" }),
  job("extremes", "8,23,38,53 * * * *", "/api/cron/extremes", "leased, hard-stopped"),
  job("desk-tick", "9,24,39,54 * * * *", "/api/desk/tick", "desk tick", { switch: "desk", loop: "desk" }),
  job("novelty", "10,40 * * * *", "/api/cron/novelty", "lease _platform/novelty, hard stop 240 s", { loop: "novelty" }),
  job("intel-ingest", "12,27,42,57 * * * *", "/api/cron/intel/ingest", "per-job lease", { switch: "intel" }),
  job("thesis-recheck", "13,28,43,58 * * * *", "/api/cron/thesis-recheck", "lease _thesis/recheck, hard stop 120 s"),
  job("intel-brief", "14 * * * *", "/api/cron/intel/brief", "throttled to INTEL_BRIEF_HOURS", { switch: "intel" }),
  job("lab-collect", "26 * * * *", "/api/cron/lab-collect", "lease _lab/_lease, budget 200 s", { vercel: "30 6 * * *" }),
  job("intel-graph", "29 * * * *", "/api/cron/intel/graph", "throttled to daily", { switch: "intel" }),
  job("intel-watch", "44 * * * *", "/api/cron/intel/watch", "per-job lease", { switch: "intel" }),
];

/** The jobs a deployment runs: INTEL_ENABLED=false / DESK_ENABLED=false switch theirs off (default on, as in schedule.sql). */
export function enabledJobs(jobs: readonly CronJobSpec[], env: Record<string, string | undefined>): CronJobSpec[] {
  const off = (v: string | undefined) => v?.trim().toLowerCase() === "false";
  return jobs.filter((j) => (j.switch === "intel" ? !off(env.INTEL_ENABLED) : j.switch === "desk" ? !off(env.DESK_ENABLED) : true));
}

const FIELDS: [number, number][] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];

/** Values a cron field matches: `*`, `a`, `a-b`, any of them `/step`, comma lists. Throws on a bad field. */
function field(f: string, [lo, hi]: [number, number]): Set<number> {
  const out = new Set<number>();
  for (const part of f.split(",")) {
    const m = part.match(/^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/);
    if (!m) throw new Error(`bad cron field ${f}`);
    const from = m[1] === "*" ? lo : Number(m[2]);
    const to = m[1] === "*" ? hi : m[3] != null ? Number(m[3]) : m[4] != null ? hi : from;
    const step = m[4] != null ? Number(m[4]) : 1;
    if (from < lo || to > hi || from > to || step < 1) throw new Error(`bad cron field ${f}`);
    for (let v = from; v <= to; v += step) out.add(v === 7 && hi === 7 ? 0 : v);
  }
  return out;
}

/** True when `expr` fires at the UTC minute of `t`. Day of month and day of week OR when both are restricted, as in cron. */
export function cronMatches(expr: string, t: Date): boolean {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) throw new Error(`bad cron expression ${expr}`);
  const [min, hour, dom, mon, dow] = f.map((x, i) => field(x, FIELDS[i]!));
  if (!min!.has(t.getUTCMinutes()) || !hour!.has(t.getUTCHours()) || !mon!.has(t.getUTCMonth() + 1)) return false;
  const d = dom!.has(t.getUTCDate());
  const w = dow!.has(t.getUTCDay());
  return f[2] !== "*" && f[4] !== "*" ? d || w : d && w;
}

const MIN = 60_000;
const floorMin = (ms: number) => Math.floor(ms / MIN) * MIN;

/** The first minute after `t` that `expr` fires at (searches up to 8 days; every manifest cadence is daily or finer). */
export function nextFire(expr: string, t: Date): Date | null {
  for (let m = floorMin(t.getTime()) + MIN, end = m + 8 * 1440 * MIN; m < end; m += MIN) if (cronMatches(expr, new Date(m))) return new Date(m);
  return null;
}

export interface DueJob {
  job: CronJobSpec;
  /** The latest minute in the window the job fires at: what a run now stands for. */
  slot: Date;
  /** The job's next minute after `slot`; a claim on `slot` lasts until then. */
  next: Date;
}

/**
 * The jobs due in the window of `windowMin` minutes ending at `now` (the current minute included), each once however
 * many of its minutes fall inside, oldest slot first. Pure: what was already run is the caller's claim (cronRunDue.ts).
 */
export function dueJobs(jobs: readonly CronJobSpec[], now: Date, windowMin: number): DueJob[] {
  const end = floorMin(now.getTime());
  const out: DueJob[] = [];
  for (const job of jobs) {
    for (let m = end; m > end - windowMin * MIN; m -= MIN) {
      if (!cronMatches(job.cron, new Date(m))) continue;
      const next = nextFire(job.cron, new Date(m));
      if (next) out.push({ job, slot: new Date(m), next });
      break;
    }
  }
  return out.sort((a, b) => a.slot.getTime() - b.slot.getTime());
}
