// Always-on entry (docs/SPEC.md § Platform P0.1): one Bun process serving /api/*
// (the Hono app), dist/ with SPA fallback, and the worker loops. Run with
//   bun run start
// The port is bound first and boot() (migrate, store, loops) runs behind it: a
// boot failure leaves the UI and /api/health up, with a failed `boot` loop entry.
// Env read by this process:
//   PORT                              listen port (8787)
//   DATABASE_URL                      Postgres; unset = in-memory store, no desk loops
//   MIGRATE_ON_BOOT                   1 = apply db/migrations before starting (needs DATABASE_URL)
//   WORKER_LOOPS                      all (default) | off | comma list of loop names
//   CRON_IN_PROCESS                   1 = run the manifest HTTP jobs the loops do not cover in this process (`cron` loop;
//                                     needs CRON_TOKEN; INTEL_ENABLED=false leaves out the intel jobs). docs/SELF-HOSTING.md
//   DB_POOL_MAX                       postgres.js pool size (1; use ~5 here)
//   APP_URL / DESK_APP_URL            link in Telegram alerts
//   INTEL_LLM_DAILY_USD               not read here; health LLM spend comes from the same intel accounting
//   PLATFORM_RETENTION_DAYS (14)      prune horizon for liqmap snapshots and position changes
//   PLATFORM_SCAN_RETENTION_DAYS (30) prune horizon for scan_snapshots (the stored intraday OI the replay reads)
//   PLATFORM_SCAN_INTERVAL_SEC        scanner cadence
//   PLATFORM_CRAWL_WEIGHT_PER_MIN (500), PLATFORM_CRAWL_MAX_AGE_MIN   crawler budget / freshness
//   PLATFORM_LIQMAP_COINS             liquidation-map coins
//   PLATFORM_STOPMAP_WALLETS (100), PLATFORM_STOPMAP_WEIGHT_PER_MIN (150)   stop-map wallets / weight budget
//   PLATFORM_OUTCOME_HORIZONS         outcome marking horizons
//   PLATFORM_READY_TTL_MIN, PLATFORM_COOLDOWN_MIN, PLATFORM_EDGE_MIN_N   opportunity lifecycle
//   PLATFORM_RESEARCH_SCORE, PLATFORM_PUSH_SCORE   score thresholds (research feed / Telegram push)
//   PLATFORM_COST_TOP_N               cost model top-N coins
//   MOVES_TRIAGE_DAILY (8), MOVES_AGENT_DAILY (6)   moves-agent loop: triage items and agent investigations per UTC day
// Desk loops also read DESK_WORKER_TICK_SEC and DESK_TELEGRAM_* (scripts/desk-worker.ts).
import { existsSync, statSync } from "node:fs";
import { join, normalize, resolve } from "node:path";
import { app } from "../api/index";
import { migrate } from "../db/migrate";
import { createNotifier } from "../src/server/desk/notify";
import { createAddressBuffer } from "../src/server/platform/addresses";
import { createAlerts } from "../src/server/platform/alerts";
import { bus } from "../src/server/platform/bus";
import { setPlatformContext } from "../src/server/platform/context";
import { createCrawler } from "../src/server/platform/crawler";
import { createCronLoop } from "../src/server/platform/cronLoop";
import { createLiqmapLoop } from "../src/server/platform/liqmapLoop";
import { createStopmapLoop } from "../src/server/platform/stopmapLoop";
import { createSweepLoop } from "../src/server/platform/sweepLoop";
import { createNoveltyLoop } from "../src/server/platform/noveltyLoop";
import { createOutcomesLoop, skipped as outcomesSkipped } from "../src/server/platform/outcomesLoop";
import { databaseUrl, sql, setLongRunning } from "../src/server/db";
import { defaultDeskService } from "../src/server/routes/desk";
import { PgIntelStore } from "../src/server/intel/store";
import { usageCost } from "../src/server/intel/llm";
import { createReconcileLoop } from "../src/server/platform/reconcile";
import { createScanner } from "../src/server/platform/scanner";
import { leased, setHealthExtras, parseWorkerLoops, startLoops, type LoopDef, type Loops, type RunLease } from "../src/server/platform/runtime";
import { noveltyLease, platformLease } from "../src/server/platform/tick";
import { MOVES_CRON_LEASE_MS, movesLease } from "../src/server/routes/cronMoves";
import { NOVELTY_LOOP_BUDGET_MS, NOVELTY_LOOP_LEASE_MS, NOVELTY_RESERVE_MS, PLATFORM_TICK_LEASE_MS } from "../src/server/routes/cronPlatform";
import { MemoryPlatformStore } from "../src/server/platform/store-memory";
import { PgPlatformStore, pgDb } from "../src/server/platform/store-pg";
import { retentionDays as retentionDays_, scanRetentionDays, type PlatformStore } from "../src/server/platform/store";
import { createWsIngest, MID_MAX_AGE_MS } from "../src/server/platform/ws";
import { createAgentLoop } from "../src/server/moves/agentLoop";
import { liveMark, sharedAgentDeps } from "../src/server/moves/agentRoutes";
import { getMovesService } from "../src/server/moves/service";
import { MOVES_JOB_BUDGET_MS, runMovesJob } from "../src/server/moves/jobs";
import { triageBudget } from "../src/server/moves/triage";
import { fetchCandles } from "../src/shared/hl-client";
import type { PlatformHealth } from "../src/shared/platform";

const DIST = resolve(import.meta.dir, "../dist");

/** /api/* -> the Hono app (mounted at basePath /api, so the path is passed through untouched); else dist/ with SPA fallback. */
const COMPRESSIBLE = /^(application\/(json|javascript)|text\/(html|css|javascript|plain)|image\/svg\+xml)/;

/**
 * Gzips a text response for a client that accepts it. Nothing sits in front of this server to do it,
 * and the bundle and the JSON payloads shrink to about a third. Streams (SSE) and already-encoded
 * bodies pass through untouched.
 */
export function gzipped(req: Request, res: Response): Response {
  if (!res.body || res.headers.has("content-encoding") || !COMPRESSIBLE.test(res.headers.get("content-type") ?? "")) return res;
  if (!/\bgzip\b/.test(req.headers.get("accept-encoding") ?? "")) return res;
  const headers = new Headers(res.headers);
  headers.set("content-encoding", "gzip");
  headers.append("vary", "accept-encoding");
  headers.delete("content-length");
  return new Response(res.body.pipeThrough(new CompressionStream("gzip")), { status: res.status, statusText: res.statusText, headers });
}

export function createHandler(api: (req: Request) => Response | Promise<Response>, dist = DIST) {
  const serve = createUncompressedHandler(api, dist);
  return async (req: Request): Promise<Response> => gzipped(req, await serve(req));
}

function createUncompressedHandler(api: (req: Request) => Response | Promise<Response>, dist: string) {
  const index = join(dist, "index.html");
  return async (req: Request): Promise<Response> => {
    const { pathname } = new URL(req.url);
    if (pathname === "/api" || pathname.startsWith("/api/")) return api(req);
    if (req.method !== "GET" && req.method !== "HEAD") return new Response("Method Not Allowed", { status: 405 });
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return new Response("Bad Request", { status: 400 });
    }
    let file = resolve(dist, "." + normalize(decoded));
    const inside = file === dist || file.startsWith(dist + "/");
    const hit = inside && existsSync(file) && statSync(file).isFile();
    // Missing asset files are real 404s; any other path is a client route.
    if (!hit && /\.[a-z0-9]+$/i.test(pathname)) return new Response("Not Found", { status: 404 });
    if (!hit) file = index;
    if (!existsSync(file)) return new Response("Not Found", { status: 404 });
    // Vite hashes everything under /assets/; index.html must always revalidate.
    const cache = pathname.startsWith("/assets/") && file !== index ? "public, max-age=31536000, immutable" : "no-cache";
    return new Response(Bun.file(file), { headers: { "cache-control": cache } });
  };
}

/** Last good value of a slow health probe, refreshed at most every ttlMs, each try capped at 2 s; `fallback` until one succeeds. */
function cached<T>(ttlMs: number, fn: () => Promise<T>, fallback: T): () => Promise<T> {
  let at = -Infinity;
  let v = fallback;
  return async () => {
    if (Date.now() - at < ttlMs) return v;
    at = Date.now();
    try {
      v = await Promise.race([fn(), new Promise<never>((_, rej) => setTimeout(() => rej(new Error("probe timeout")), 2_000).unref())]);
    } catch {}
    return v;
  };
}

function noveltyDef(loop: ReturnType<typeof createNoveltyLoop>): LoopDef {
  const run = async () => void (await loop.run({ deadline: Date.now() + NOVELTY_LOOP_BUDGET_MS, reserveMs: NOVELTY_RESERVE_MS }));
  return leased({ ...loop.def, run }, noveltyLease, NOVELTY_LOOP_LEASE_MS);
}

async function boot() {
  setLongRunning(true);
  const dbUrl = databaseUrl();
  if (process.env.MIGRATE_ON_BOOT === "1") {
    if (!dbUrl) throw new Error("MIGRATE_ON_BOOT=1 needs DATABASE_URL");
    await migrate(pgDb());
  }
  const storeKind: PlatformHealth["store"] = dbUrl ? "pg" : "memory";
  const store: PlatformStore = dbUrl ? new PgPlatformStore() : new MemoryPlatformStore();

  const addresses = createAddressBuffer(store);
  const ws = createWsIngest({ onAddresses: (a, t) => addresses.add(a, t) });
  const [retentionDays, scanDays] = [retentionDays_(), scanRetentionDays()];

  // Cold start: intel_snapshots (15-min rows from /cron/collect) fills the ring until scan_snapshots has 24 h of its own.
  const seedFrom = dbUrl
    ? async (since: string) =>
        (await sql()`select asset, ts, price, vol24h, funding, oi_usd from intel_snapshots where ts >= ${since} order by ts`).map((r: any) => ({
          coin: String(r.asset), ts: new Date(r.ts).toISOString(), inputs: { mark: r.price, oiUsd: r.oi_usd, funding: r.funding, dayNtlVlm: r.vol24h },
        }))
    : undefined;
  const scanner = createScanner({ store, seedFrom });
  const crawler = createCrawler({ store });
  const liqmap = createLiqmapLoop({ store });
  // A ws mid older than MID_MAX_AGE_MS is not a price; the outcomes loop then falls back to the last scan's mark.
  const outcomes = createOutcomesLoop({ store, mid: (c) => ((ws.midAgeMs(c) ?? Infinity) <= MID_MAX_AGE_MS ? ws.mid(c) : null), scanMark: scanner.latestMark,
    fillPx: dbUrl
      ? async (id) => {
          if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
          const [r] = await sql()`select px from desk_paper_fills where proposal_id = ${id} order by ts asc limit 1`;
          return r ? Number(r.px) : null;
        }
      : undefined,
  });
  // Agent watch (docs/SPEC.md § Moves): triage, grade records, auto-investigate under MOVES_AGENT_DAILY, every minute.
  // The same pass the moves-agent job runs on Vercel (moves/jobs.ts), over the in-process moves service. Shares the
  // routes' agent deps (same in-flight set, LLM caps) and this process's store.
  const movesAgent = createAgentLoop({
    store,
    moves: getMovesService(),
    agent: sharedAgentDeps(),
    budget: triageBudget(),
    mark: async (coin) => scanner.latestMark(coin) ?? (await liveMark(coin)),
    candles: (coin, s, e) => fetchCandles(coin, "1h", s, e),
  });
  const alerts = createAlerts({ store, notifier: createNotifier(), wsAgeSec: () => ws.lastMessageAgeSec(), appUrl: (process.env.APP_URL ?? process.env.DESK_APP_URL)?.trim() });

  // With a database the cron routes (platform-tick, novelty, moves, moves-agent) can run the same work at the same moment:
  // each of these loops takes its route's lease and skips a beat while the route holds it. Memory mode has no routes' lease.
  const withLease = (def: LoopDef, lease: RunLease, ttlMs: number) => (dbUrl ? leased(def, lease, ttlMs) : def);
  // ponytail: the moves-agent beat has no deadline; an investigation that outlasts MOVES_CRON_LEASE_MS can overlap the cron job. Add one if that shows up.
  const defs: LoopDef[] = [
    // ws.tick opens/maintains the socket and refreshes the universe hourly; throws if the feed goes silent.
    { name: "ws", intervalSec: 30, run: () => ws.tick() },
    { name: "prune", intervalSec: 3600, run: async () => void (await store.pruneHistory(new Date(Date.now() - retentionDays * 86_400_000).toISOString(), new Date(Date.now() - scanDays * 86_400_000).toISOString())) },
    withLease(scanner.def, platformLease, PLATFORM_TICK_LEASE_MS),
    crawler.def,
    liqmap.def,
    // Crawled wallets' resting stop orders on the liqmap grid, every 15 min under its own weight share.
    createStopmapLoop({ store }).def,
    // Liquidity sweeps at each 4h close against the liqmap snapshots above (docs/fallback-routine.md § liquidity_sweep).
    createSweepLoop({ store, notify: alerts.info }).def,
    outcomes.def,
    alerts.def,
    withLease(movesAgent.def, movesLease("moves-agent"), MOVES_CRON_LEASE_MS),
    // The in-process moves runs, stored as the hourly moves job stores them (026), so the serverless API reads the same.
    withLease(
      { name: "moves-runs", intervalSec: 600, run: async () => void (await runMovesJob({ service: getMovesService(), store, now: Date.now, deadline: Date.now() + MOVES_JOB_BUDGET_MS })) },
      movesLease("moves"),
      MOVES_CRON_LEASE_MS,
    ),
    // Daily inputs live in Postgres (candles, funding, observations): no database, no novelty loop. A beat stops starting
    // coins at its deadline, inside its lease, and the next beat (or POST /api/cron/novelty) resumes from stored progress.
    ...(dbUrl ? [noveltyDef(createNoveltyLoop({ store, notify: alerts.novel, nearMiss: scanner.nearMiss }))] : []),
    // The manifest jobs (src/server/cron/jobs.ts) the loops above do not cover (collect, backfill, extremes, lab, intel), in process.
    ...(process.env.CRON_IN_PROCESS === "1"
      ? [createCronLoop({ fetch: app.fetch, token: process.env.CRON_TOKEN?.trim() ?? "", intel: process.env.INTEL_ENABLED?.trim() !== "false" }).def]
      : []),
  ];
  const selected = parseWorkerLoops(process.env.WORKER_LOOPS);
  const wants = (n: string) => selected === "all" || selected.has(n);
  const unsubAlerts = wants("alerts") ? alerts.subscribe(bus) : () => {};
  // Desk loops need the Postgres-backed desk store; in memory mode they would only fail.
  if (dbUrl) defs.push(createReconcileLoop({ store, desk: defaultDeskService, now: () => new Date() }));
  if (dbUrl && (wants("desk") || wants("telegram"))) {
    // Dynamic: importing desk-worker builds the desk service, which only the worker needs.
    const desk = await import("./desk-worker");
    if (wants("desk")) defs.push({ name: "desk", intervalSec: desk.deskTickSec, run: desk.deskTickOnce });
    const poll = wants("telegram") ? await desk.createTelegramPoll() : null;
    // A getUpdates long-poll takes up to 25 s, so the beat is judged against 60 s.
    if (poll) defs.push({ name: "telegram", intervalSec: 0, expectedIntervalSec: 60, run: poll });
  }

  const loops: Loops = startLoops(defs, { only: selected });
  const shutdown = async () => {
    unsubAlerts();
    setPlatformContext(null);
    ws.stop();
    await Promise.all([loops.stop(), addresses.stop()]);
  };
  // Loops are already running: if the rest of boot throws, stop them rather than orphan them behind a "boot failed" health.
  return orStop(() => {
    const addressCount = cached(30_000, () => store.addressCount(), 0);
    const intel = dbUrl ? new PgIntelStore() : null;
    const llmSpend = cached<number | null>(60_000, async () => {
      const n = new Date();
      const dayStart = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate()));
      return (await intel!.usageSince(dayStart)).reduce<number>((sum, u) => sum + usageCost(u), 0);
    }, null);
    setHealthExtras(async () => ({
      store: storeKind,
      loops: loops.health(),
      ws: { state: wants("ws") ? ws.state : "off", lastMessageAgeSec: ws.lastMessageAgeSec() },
      scanHistoryMin: scanner.historyMin(),
      scanAgeSec: scanner.lastScanAt() ? (Date.now() - scanner.lastScanAt()!.getTime()) / 1000 : null,
      crawler: { pollsPerMin: crawler.pollsPerMin(), addresses: await addressCount() },
      llmSpendUsdToday: intel ? await llmSpend() : null,
      outcomesSkipped: outcomesSkipped(),
    }));
    setPlatformContext({
      store,
      midAge: (coin, now) => { const ms = ws.midAgeMs(coin, now); return ms == null ? null : ms / 1000; },
      mid: (coin) => ws.mid(coin),
      lastScanAt: async () => scanner.lastScanAt(),
      nearMisses: async () => scanner.nearMisses(),
      scanIntervalSec: scanner.intervalSec,
    });
    bus.subscribe("ws", ({ state }) => console.log(new Date().toISOString(), "[ws]", state));
    return shutdown;
  }, shutdown);
}

/** Runs `fn`; if it throws, runs `cleanup` (errors swallowed) and rethrows. */
export function orStop<T>(fn: () => T, cleanup: () => Promise<void>): Promise<T> {
  return Promise.resolve().then(fn).catch(async (err) => {
    await cleanup().catch(() => {});
    throw err;
  });
}

/** Binds the port first, then boots in the background; a boot failure shows up in /api/health as a failed `boot` loop. */
export function start({ port, boot: bootFn = boot, api = app.fetch, dist = DIST }: { port: number; boot?: () => Promise<() => Promise<void>>; api?: (req: Request) => Response | Promise<Response>; dist?: string }) {
  const server = Bun.serve({
    port,
    fetch: createHandler(api, dist),
    // Bun closes a silent connection after 10 s by default; the cron routes run up to ~200 s.
    idleTimeout: 255,
  });
  let stopBoot = async () => {};
  const booted = bootFn().then(
    (stop) => void (stopBoot = stop),
    (err) => {
      const error = err instanceof Error ? err.message : String(err);
      console.error("boot failed; serving degraded:", err);
      // Full non-redacted shape, so the cockpit shows the failed `boot` loop instead of gray items.
      setHealthExtras(() => ({
        store: databaseUrl() ? "pg" : "memory",
        loops: [{ name: "boot", lastBeatAt: null, expectedIntervalSec: 1, ok: false, error }],
        ws: { state: "off", lastMessageAgeSec: null },
        scanAgeSec: null,
        crawler: { pollsPerMin: 0, addresses: 0 },
        llmSpendUsdToday: null,
      }));
    },
  );
  return { server, booted, stop: async () => (await booted, await stopBoot().catch((err) => console.error("shutdown:", err)), await server.stop()) };
}

if (import.meta.main) {
  const { server, stop } = start({ port: Number(process.env.PORT) || 8787 });
  console.log(`server listening on :${server.port}`);
  let closing = false;
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, async () => {
      if (closing) return;
      closing = true;
      console.log(`${sig}: shutting down`);
      setTimeout(() => process.exit(1), 10_000).unref();
      await stop().catch((err) => console.error("shutdown:", err));
      process.exit(0);
    });
  }
}
