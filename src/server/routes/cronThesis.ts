import { Hono } from "hono";
import { requireCronToken } from "../auth.js";
import * as db from "../db.js";
import { recheckOpenTheses, type RecheckOpenDeps } from "../thesis/recheckJob.js";
import { thesisStore } from "../thesis/store.js";
import type { LabLease } from "./cron.js";
import { runLeasedJob } from "./extremes.js";
import { defaultIntelDeps } from "./intel/index.js";

// POST /api/cron/thesis-recheck, every 15 min at :13 (db/cron/schedule.sql; the in-process cron at the same minutes),
// cron token: rechecks every open ledger thesis (thesis/recheckJob.ts) and pushes each new break once. Leased
// (sync_state '_thesis'/'recheck') with a database; without one the in-memory ledger is rechecked unleased (the
// in-process cron runs one job at a time). 200 {skipped} when leased, 500 when a thesis failed (its recheck or its
// alert's send) or on the hard stop.

const THESIS_HARD_STOP_MS = 120_000;
const THESIS_LEASE_MS = THESIS_HARD_STOP_MS + 60_000;

export interface CronThesisDeps {
  lease: LabLease;
  job: () => RecheckOpenDeps;
  hardStopMs?: number;
}

const dbLease: LabLease = {
  acquire: (holder, ttlMs) => db.acquireLease("_thesis", "recheck", holder, ttlMs),
  release: (holder) => db.releaseLease("_thesis", "recheck", holder),
};
const noLease: LabLease = { acquire: async () => true, release: async () => {} };

const defaultDeps = (): CronThesisDeps => ({
  lease: db.databaseUrl() ? dbLease : noLease,
  job: () => {
    const intel = defaultIntelDeps();
    return { store: thesisStore(), evalDeps: intel.thesis, notifier: intel.notifier, now: () => new Date() };
  },
});

export const runThesisCron = (deps: CronThesisDeps) =>
  runLeasedJob({
    tag: "thesis", hasDb: () => true, lease: deps.lease, leaseMs: THESIS_LEASE_MS, hardStopMs: deps.hardStopMs ?? THESIS_HARD_STOP_MS,
    job: async () => {
      const r = await recheckOpenTheses(deps.job());
      if (r.errors.length) throw new Error(`${r.errors.length} thesis error(s), ${r.checked} rechecked: ${r.errors[0]!.thesisId}: ${r.errors[0]!.error}`.slice(0, 500));
      return { ...r };
    },
  });

export function cronThesisRoutes(deps: () => CronThesisDeps = defaultDeps) {
  return new Hono().post("/thesis-recheck", requireCronToken, async (c) => {
    const { status, body } = await runThesisCron(deps());
    return c.json(body, status);
  });
}
