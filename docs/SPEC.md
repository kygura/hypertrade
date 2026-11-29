# HYPERTRADE — Personal Market Terminal

A single deployable web application merging three prior projects (`../hyperion`, `../marketwatch`, `../marketstate`) into one personal tool, usable on laptop and mobile, deployed on Vercel.

## Purpose

Hypertrade spends one trader's attention well. Agents watch the whole market, the trader sees a short queue of what deserves a look, and everything that makes a claim gets graded afterwards.

A screen belongs only if it (1) puts something in the queue, (2) helps decide on a queue item, or (3) grades a decision. Hypertrade is not a data terminal, a query tool, or a host for an external strategy engine. Branches and portfolio simulation are kept as part of deciding. Screens that fit none of the three are hidden from the nav and due for deletion (docs/TASKS.md).

## Product pillars

1. **Research terminal** (the goal, docs/RESEARCH.md) — when something is happening on a Hyperliquid market now, show what happened historically when the same condition fired, with honest statistics, in one click. The Research board (`/board`) shows live signals from four sources (novelty, catalogued Lab rules firing, scanner setups, radar calls), each shown as a fact with its evidence (n, weeks, expectancy and its upper bound, verdict), never as a verdict of its own. A signal with a Lab rule opens its event study (`/lab/study`); a study runs on request and counts as a trial. The trading surface (feed, order, desk) stays and stays thin; nothing nags.

The pillars below support it:

2. **Assets & Branches** — track a portfolio of crypto assets and simulate alternate allocation strategies ("branches"). A branch is a named, editable allocation strategy (e.g. "60/40 ETH-stables, rebalance monthly") evaluated against real historical price data and projectable forward under speculative scenarios.
3. **Backfill & Speculation** — historical price data is backfilled (CoinGecko daily OHLC, Hyperliquid candles) so branches show *what would have happened*, and forward projections show *what could happen* under user-set scenario assumptions (asset return/vol assumptions, rotation events).
4. **Sector Intelligence** — an autonomous layer tracking perp mechanics (open interest, aggregate funding skew, premium) plus a sector/narrative mindshare map. Sector taxonomy is NOT hardcoded: it is produced and re-defined by the cloud routine (see Routine Contract) and enriched server-side with quantitative per-sector metrics from Hyperliquid data. Goal: visualize where mindshare/liquidity is rotating before price follows.
5. **MarketState Briefing** — the existing marketstate Claude routine, upgraded: runs in the user's Anthropic cloud environment (managed from Claude Desktop), commits its output to this repo, and is triggerable from the app. The app renders the latest briefing and its history.

## Runtime shape (decided — do not relitigate)

> **Amendment, 2026-10-16 (phase 8).** Hosting, Backend and Scheduling below describe the Vercel deployment, which still works (`api/index.ts`, `vercel.json`; `.github/workflows/platform-tick.yml` runs the platform loops once an hour against Postgres). The upgrade path is one always-on Bun service on Railway that serves `dist/` and `/api/*` from one origin with the worker loops in the same process (§ Platform P0.1–P0.3; README "Railway"). Cron-shaped jobs stay on GitHub Actions and target whichever origin `APP_URL` names. Auth, Frontend, Database, LLM and Package manager are the same on both.

- **Hosting**: Vercel. Git-connected; pushes to the repo redeploy the app. Routine outputs are committed files, so a routine run = fresh deploy with fresh data.
- **Frontend**: React 19 + Vite + TypeScript + Tailwind CSS v4 (CSS-native `@theme`, no tailwind.config). Recharts for charts (lightweight-charts for the markets drill-in chart). React Router. Looks are themes (`src/ui/themes/`): `hyperdash` is the default, `tradexyz` and `hyperion` (the unscoped token defaults in `index.css`: Geist Mono via the `geist` package, self-hosted) are switchable from the top bar and the choice persists per browser; docs/design/README.md and `src/ui/themes/README.md` hold the contract.
- **Backend**: Hono on Vercel Functions — one catch-all function at `api/index.ts` serving `/api/*`. Runtime: Node (Vercel default), code written to also run under `bun dev` locally.
- **Database**: Supabase Postgres (hosted; serverless has no disk). Accessed from API routes via `postgres` (postgres.js) with `DATABASE_URL`. No Supabase client SDK needed — plain SQL through a thin data layer.
- **Scheduling**: Vercel cron cannot run sub-daily on Hobby, so collection is an authenticated endpoint `POST /api/cron/collect` (header `x-cron-token: $CRON_TOKEN`) triggered by a GitHub Actions workflow on `schedule` (every 15 min) living in this repo (`.github/workflows/collect.yml`). A daily Vercel cron entry hits the same endpoint as fallback.
- **LLM**: routine work (briefings, sector maps) still happens in the user's cloud Claude routine, which writes results into `data/` and pushes. One exception, decided by the operator in phase 2: the **Analyst** (`/analyst`, `POST /api/analyst/query`) makes server-side LLM calls to answer natural-language questions over the app's data and the web. Its tools currently only read (briefings, sectors, metrics, series, Hyperliquid markets, engine strategies and decisions, the Lab's read-only tools). Jev stays the only model inside the Hyperion engine's loop (hyperion `docs/jev/SPEC.md`). **Intel** (phase 5, § Intel) is the third: code detects and computes, the LLM extracts structure from text and narrates what changed. The **Desk** (phase 3, below) is the second LLM surface and the first that acts: its agents propose trades into its own paper book through a deterministic governor. Any number of providers can be configured at once — `anthropic` (Messages API with streaming, client tools, Anthropic's server-side web search and refusal fallbacks; catalog: Fable 5.1 / Opus 5.5 / Sonnet 5.5 / Haiku 4.5, `src/server/llm/catalog.ts`), the vendor presets `openai`, `google` (Gemini), `xai`, `deepseek`, `moonshot` (Kimi), `qwen` and `openrouter` (`src/server/llm/presets.ts`: Chat Completions with per-model reasoning controls; no web search), and the generic `openai-compatible` slot for any other `/chat/completions` endpoint — with `ANALYST_PROVIDER` (default `anthropic`) naming the server default; `POST /api/analyst/query` accepts an optional `provider`/`model`/`effort` per question, validated against `GET /api/analyst/models`'s catalog (400 with the offending field on a bad choice). A model/provider selector in the page header lets the operator pick per question; see README.md "Analyst" for the full env var precedence. Keys never leave the server. Bounds: 8 tool rounds, 90 s per question.
- **Auth**: single password (env `APP_PASSWORD`), login form → HMAC-signed session cookie (`SESSION_SECRET`), 30-day expiry, middleware guards all `/api/*` except `/api/health`, `/api/auth/login` and `/api/auth/logout`. `/api/cron/*` and `POST /api/desk/tick` take `x-cron-token` instead, `POST /api/desk/telegram` takes Telegram's secret header, `/api/lab/*` and `/api/mcp` also accept a `LAB_API_TOKEN` bearer, and GETs under metrics, sectors, marketstate and intel accept the same bearer (`src/server/auth.ts`). The UI redirects to `/login` on any 401. Optional `PUBLIC_MODE=1` opens GET/HEAD on every path except `/api/engine/*`, `/api/mcp` and `/api/radar` to guests (showcase mode); writes still need the session, and `/api/auth/me` returns `{ ok, guest }` so the topbar swaps LOGOUT for LOGIN.
- **Package manager**: bun. Single package (no workspaces): Vite app at repo root, `api/` for the function, `src/` for frontend, `src/shared/` for code imported by both sides.

## Directory layout (pinned — workers must follow)

```
app/
  api/index.ts            # Hono app, exported for Vercel; all routes under src/server/
  src/
    server/               # route handlers, auth, collectors, db access (imported by api/index.ts)
      db.ts               # postgres.js client + query helpers
      auth.ts             # login, session HMAC, middleware
      collectors/         # hyperliquid.ts, cryptoContext.ts, fred.ts (ported), elfa.ts (optional, keyed)
      routes/             # one Hono router per /api/* family; intel/ is a folder (see API surface)
      sim/                # branch simulation engine
      platform/ intel/ desk/ lab/ llm/ mcp/ routine/ setups/ market/   # feature modules, one section each below
    shared/               # isomorphic: types.ts, schemas.ts (zod), stats.ts, baseline.ts, format.ts, hl-client.ts
    ui/                   # React app: main.tsx, App.tsx (route table), pages/, components/, lib/, themes/, index.css (design tokens)
  data/
    marketstate/          # routine-written: latest.json + YYYY-MM-DD.json history
    sectors/              # routine-written: latest.json + YYYY-MM-DD.json history
  db/migrations/          # 001_init.sql ... (applied to Supabase)
  .github/workflows/collect.yml
  vercel.json             # rewrites: /api/* -> function; daily cron fallback
  scripts/server.ts       # always-on entry (Bun.serve + worker loops); tui/ is a separate package
  docs/SPEC.md docs/design/README.md docs/TASKS.md docs/CONSOLIDATION.md README.md .env.example
```

## Data model (Postgres)

Ported from marketwatch's "everything is a series" design:

- `series(id text primary key, source text, units text, description text)`
- `observations(series_id text references series, ts timestamptz, value double precision, primary key(series_id, ts))`
- `collector_runs(id bigserial primary key, collector text, started_at timestamptz, finished_at timestamptz, ok boolean, error text)`
- `candles(coin text, tf text, ts timestamptz, o double precision, h double precision, l double precision, c double precision, v double precision, src text, primary key(coin, tf, ts))` — chart and simulator history at every timeframe (`1m 5m 15m 1h 4h 1d 1w 1M`); `src` is the venue (`hl`, `binance`, `bitstamp`)
- `sync_state(coin text, series text, hl_floor timestamptz, ext jsonb, synced_at timestamptz, accessed_at timestamptz, error text, primary key(coin, series))` — per-series sync bookkeeping (series = a timeframe or `funding`)
- `funding(coin text, ts timestamptz, rate double precision, premium double precision, primary key(coin, ts))` — hourly Hyperliquid funding settlements
- `branches(id uuid primary key default gen_random_uuid(), name text not null, config jsonb not null, created_at timestamptz default now(), updated_at timestamptz default now())`
- `branch_results(branch_id uuid references branches on delete cascade, computed_at timestamptz, result jsonb, primary key(branch_id))` — latest simulation output cache

Series naming: `hl.total_oi_usd`, `hl.funding_skew`, `hl.premium.<coin>`, `hl.oi.<coin>` (top 20 by OI plus core, branch and recently charted coins — the chart's OI history), `hl.funding.<coin>`, `cg.total_mcap_usd`, `cg.btc_dominance`, `fng.value`, `llama.stablecoin_cap_usd`, `fred.<SERIES_ID>` (keyless fredgraph CSV; the first run backfills 400 days, later runs a 14-day window at most every 6 h, `skipped:throttled` in between), `elfa.mentions_24h.<coin>`, `elfa.share_24h.<coin>`, `elfa.mentions_chg_24h.<coin>`, `elfa.mentions_24h_total` (elfa optional, same `skipped:no-key` pattern for `ELFA_API_KEY`; self-throttled to `ELFA_MIN_INTERVAL_HOURS`, see README "Social attention").

## Branch model (`branches.config` jsonb)

```jsonc
{
  "description": "optional prose",
  "startDate": "2024-01-01",
  "endDate": "2025-12-31",            // optional; last day of the replay, default today
  "initialCapitalUsd": 10000,
  "allocations": [{ "coin": "ETH", "weightPct": 60 }, { "coin": "USDC", "weightPct": 40 }],
  "rebalance": "none" | "monthly" | "weekly" | "threshold5pct",
  "costs": { "feeBps": 4.5, "fundingAprPct": 10 },   // optional; fee on every traded notional, funding daily on perp notional
  "cashflow": { "amountUsd": 500, "every": "monthly" }, // optional; negative = withdrawal
  "rollingWindowDays": 365,           // optional; default 365/90/30 (longest that fits twice), 0 = off
  "schedule": [                       // optional dated moves, applied in date order (max 12)
    { "date": "2025-03-01", "until": "2025-04-30", "at": "low", "ref": "BTC", "note": "buy the low",
      "allocations": [{ "coin": "BTC", "weightPct": 40, "leverage": 3 }, { "coin": "USDC", "weightPct": 60 }] },
    { "date": "2025-09-15", "allocations": [{ "coin": "USDC", "weightPct": 100 }] }
  ],
  "scenario": {                       // optional forward projection
    "horizonDays": 180,
    "assumptions": [{ "coin": "ETH", "annualReturnPct": 40, "annualVolPct": 70 }],
    "paths": 200,                     // monte carlo paths; median, p10/p90 and p25/p75 bands reported
    "method": "gbm" | "bootstrap",    // optional, default gbm
    "blockDays": 10,                  // bootstrap block length
    "targetUsd": 50000                // optional; share of paths ending at or above it
  }
}
```

Simulation engine (`src/server/sim/`): daily resolution over `candles` (backfilled on demand by the chart sync engine, `src/server/market/candleSync.ts`: Hyperliquid daily bars, then Binance spot and Bitstamp below HL's listing), computes equity curve, max drawdown, CAGR, vs-HODL-BTC and vs-100%-USDC benchmarks; forward monte-carlo when `scenario` present. Results cached in `branch_results`, recomputed on config change or explicit refresh. USDC/USDT are constant-$1 assets.

Backtest and wealth additions (all optional; a config without them simulates exactly as before):

- **Costs.** `feeBps` is charged on traded notional: the entry, the turnover back to target on a rebalance, each DCA buy, the invested part of a deposit and what a withdrawal sells (stables are cash, never a trade). `fundingAprPct` accrues daily on each perp leg's open notional out of its margin (longs pay a positive rate, shorts receive). No slippage model.
- **Cash flows.** `cashflow` adds money at the target weights (perp legs realize and re-enter) or withdraws the same fraction of every holding, on the rebalance bucket boundaries; a withdrawal larger than the pot empties it. The BTC/USDC benchmarks get the same flows and fee rate, so VS BTC compares like with like.
- **Stats.** Growth stats are time-weighted (a unit index with flows taken out): `twrPct`, CAGR, max drawdown, vol, Sharpe, Sortino (365-day year, zero risk-free rate), Calmar, longest drawdown in days, plus `feesUsd`, `fundingUsd`, `netFlowUsd`, calendar-month returns, and `twr` (the index scaled to starting capital, only with a cashflow). Without a cashflow, CAGR and max drawdown are the same numbers as before.
- **Rolling starts.** The same config re-run from every 7th day of the grid (wider when more than 260 starts), each held `rollingWindowDays`; per start the time-weighted return, VS BTC and max drawdown, and a summary (median, p10/p90, worst, best, share positive, share beating BTC). Windows overlap, so starts are not independent.
- **Scheduled moves.** At a move's daily close the whole portfolio is closed (perp legs realize) and re-opened at its `allocations`, weights as percent of the value at that moment; `allocations` hold from `startDate` until the first move. A plain move fills on the first day at or after `date`; with `until` it fills on the day in the window where `ref` (default BTC) closes lowest (`at` "low", default) or highest: hindsight timing, reported as such in the warnings. A move pays `feeBps` on the change in signed notional per coin, so keeping a position costs nothing. Rebalance and DCA keep running between moves. Rolling starts are off for a scheduled branch (its dates are fixed); `gbm` uses the last move's allocations, `bootstrap` resamples the whole history. The result carries `moves` (step, fill date, value after). `endDate` stops the replay; a move after it is not filled.
- **Projection.** `gbm` blends the typed assumptions into one asset (unlevered long-only only). `bootstrap` strings together random `blockDays` blocks of the branch's own simulated daily returns, so fees, funding and perp legs carry over; it needs 60 days of history, else the projection is skipped with a `notes` entry. Both continue the cashflow (no fees forward) and report a summary: put in by the horizon, p10/median/p90 end values, share ending below what was put in, share at or above `targetUsd`, share that ran out (withdrawals).

## Routine Contract (summary; the full ROUTINE.md runbook was removed on 2026-11-14)

The cloud routine (managed on Claude Desktop, executed in Anthropic's cloud env, checked out on this repo) runs every 4 h. Each run scans the top Hyperliquid perps on 4h/1d/1w, names the imbalances and writes conditional setups through code's gate (`data/board/`, `data/setups/`; pipeline in `docs/fallback-routine.md`). On the first run of each day it is also asked to:

1. Read `data/` history and live sources (it has web access + this repo's marketstate prompt corpus).
2. Write `data/marketstate/latest.json` + dated copy — schema:
   `{ generated_at, headline, tldr, domains: [{ domain, summary, signals: [{label, value, direction}] }], thesis: { observe, infer, forecast }, risks: [string] }`
   (structure derived from marketstate's 8-message DESIGN.md; hedged-vocabulary rules carried into the runbook verbatim.)
3. Write `data/sectors/latest.json` + dated copy — schema:
   `{ generated_at, sectors: [{ id, label, mindshare_score /*0-1*/, momentum /*-1..1*/, rationale, tokens: [string], sources: [string] }], rotations: [{ from, to, confidence, trigger, note }] }`
   Sector list is the routine's own judgment each run — emergent taxonomy, not fixed.
4. Commit and push. A push that changes more than `data/setups` and `data/board` redeploys Vercel.

App-side: `data/**/*.json` files are bundled at build time via static imports — `latest.json` directly, history through routine-maintained `data/*/index.ts` static-import index files (Vercel's bundler ships no directory scans) — no runtime GitHub fetching. "Trigger routine" button → `POST /api/routines/trigger` → if `ROUTINE_WEBHOOK_URL` set, POST `{source:"hypertrade", requested_at}` to it (user wires the webhook to their cloud routine launcher); always records the request; UI shows last trigger + last `generated_at` so staleness is visible.

## API surface

- `POST /api/auth/login` `{password}` → sets cookie; `POST /api/auth/logout`; `GET /api/auth/me` (session probe)
- `GET /api/health` (public; loop, WS and scan detail only with a session, § Platform P2)
- `GET|POST /api/cron/collect` (x-cron-token) — runs all collectors, writes observations. The other cron routes (`lab-collect`, `backfill`, `intel/*`) take GET or POST with the same token.
- `POST /api/cron/moves`, `POST /api/cron/moves-agent` (x-cron-token, or `Authorization: Bearer $CRON_SECRET`) — the moves run stored per window, and the triage, grading and at most one investigation from the stored run; leased (`{ok, skipped: "leased"}`), answer by 240 s with JSON facts, 503 without a database (§ Moves M3, M4)
- `POST /api/cron/platform-tick` (x-cron-token, or `Authorization: Bearer $CRON_SECRET`) — one platform tick: scanner, outcomes, prune (novelty excluded); leased (`{ok, skipped: "leased"}` when another tick runs), no step starts after 200 s, answers by 240 s; JSON facts per step (ms, skipped with reason) plus snapshot rows, candidates, opportunities upserted/created; 503 without a database, 500 on a failed step (§ Platform)
- `POST /api/cron/novelty` (x-cron-token, or `Authorization: Bearer $CRON_SECRET`) — the novelty pass (§ Platform, `platform/noveltyLoop.ts`) as a bounded, resumable job: its own lease (`_platform`/`novelty`, `{ok, skipped: "leased"}`), no coin starts with under 45 s of a 200 s budget, answers by 240 s; progress (coins checked per bar of the 3-bar window, pushes spent, resume cursor) is stored in `sync_state` (`_platform`/`novelty-progress`) and the next call resumes. Answer: `{ok, pass, universe, checked, remaining, done, stopped, journalled, pushed, delivered, ms}`; a full daily pass takes several calls, later calls only retry undelivered pushes. 503 without a database, 500 on an error or hard stop
- `GET /api/metrics/summary` — latest value + delta + mean30/90 + z30 per series (SQL windows; z30 = (latest − mean30) / population stddev over the 30-window, null when fewer than 5 observations)
- `GET /api/metrics/series/:id?from&to&buckets` — downsampled observations
- `GET /api/hl/markets` — live pass-through snapshot of Hyperliquid universe (price/OI/funding), short in-memory cache. `?scope=all` adds every HIP-3 builder dex (stocks, commodities, indices, FX, rates); each row carries `dex`, `assetClass` and `maxLeverage`, and `failedDexes` names any dex whose snapshot failed
- `GET/POST /api/branches`, `GET/PUT/DELETE /api/branches/:id`, `POST /api/branches/:id/run` → simulation result
- `GET /api/candles/:coin?tf&before&limit` — one page of chart bars (`tf` ∈ `1m 5m 15m 1h 4h 1d 1w 1M`, default 1d; latest page when `before` omitted; `limit` ≤ 5000, default 1500) with funding/premium/OI joined per bar; syncs the head and backfills older layers on miss → `{coin, tf, bars: [{t,o,h,l,c,v,src,f,p,oi}], hasMore, error, funding: {from, complete}, oi: {from}}`; a coin the readable universe lacks → 404 `{ "error": "unknown coin" }`
- `GET /api/perp/:coin` — live asset context (mark/oracle/mid/premium/funding/OI/volume/impact prices/max leverage), cross-venue predicted funding, OI-cap flag, 24h/7d/30d funding averages, 24h/7d OI change; unknown coin → 404 as for candles
- `POST /api/cron/backfill` (x-cron-token) — keeps core, branch and recently charted coins warm: daily history, a head sync of every timeframe, funding pages; prunes 1m (30d) / 5m (120d); deadline-bounded
- `GET /api/sectors` / `GET /api/marketstate` — serve latest committed data + quant enrichment (sectors joined with live per-token OI/funding aggregates); `GET /api/marketstate/history/:date` serves a dated briefing (404 when absent)
- `GET /api/cycles?coin&tf` — BTC/ETH cycle view (`/cycles` below)
- `GET /api/vector` → `VectorResponse` (`src/shared/vector.ts`): the BTC Vector ported from hl-cycles (MODEL §8 there): four-state regime with conditions and flips, Market Compass lenses, key levels, brief, gauges, macro strip and the latest daily close (`price`). Daily sources load independently (each refreshed at most every 6 h; bitcoin-data.com at most once per UTC day) and report `sources[name] = {lastOk, lastError}`; a failing source nulls its own inputs, never the route
- `POST /api/routines/trigger`
- `GET /api/research/board` → `{asOf, signals, sources, pulse}`: live signals with their Lab rule, the side it tests, its scope (coin or universe) and today's cached study when someone ran it; each source loads on its own and reports `unavailable` with a reason; an `ok` source may carry a `note` (the `opportunity` source says when the scanner stored under 96 ticks in 24 h, so no setup can fire). `GET /api/research/setups/replay?source=candles|snapshots` → `{state, reason?, asOf, source, window, coins, grid, horizons, assumptions, setups}`: the shipped intraday setups replayed over HL 15-min candles or stored scan snapshots, graded like the ledger (`groupStats`), computed in the background and memoised (`pending` until the first run lands); not a Lab trial (docs/RESEARCH.md S5). `POST /api/research/study` `{rule, coin?, stopAtr, targetAtr}` (the board sends `boardStudy(signal)`) → `{studyId, cached, summary, study}`: runs `lab_event_study` on request (a trial), cached in process by rule, scope and UTC day; nothing pre-computes studies. `GET /api/radar` (session only, not guest-readable) → the radar's latest note (`truncated` flag), at most 50 calls and the scorecard from `data/radar/` (`unavailable` with a reason when absent). Contracts in `src/shared/research.ts`; docs/RESEARCH.md.
- `GET /api/queue` → `QueueResponse` (`src/shared/queue.ts`; § Queue): today's merged list, one item per coin, with per-source status, the cap and the agent-run counts. Guest-readable in PUBLIC_MODE (a guest gets no radar and no agent record). `POST /api/queue/:id/dismiss` → `{id, dismissedAt}`: hides the coin for the UTC day and dismisses its triage item too; `id` is `${day}:${coin}` and must be today's (400 `{error, field: "id"}` otherwise; 503 without a store).
- `GET /api/moves?window=4h|24h|72h` (default 24h) → `MovesResponse`: per coin, the move over the window split into BTC beta, ETH-ex-BTC beta, sector-ex-majors beta and a residual (residual z, R², n, estimation window), with positioning and crowding checks, liquidation proximity, attention facts and the ENTER/FADE condition checklists; `state` `pending` (with `progress`) while the first hourly run loads, `unavailable` with the reason on a serverless runtime; every layer (`beta`, `flow`, `attention`, `liq`, `agents`) carries `ok | partial | unavailable` and a reason. `GET /api/moves/:coin?window=` → `MoveDetail` (the row plus the cumulative series, headlines and the latest agent record), computed inline so it also answers on Vercel; 404 for a coin that is not a listed main-dex perp. The agent watch: `GET /api/moves/triage` → `TriageResponse`, `GET /api/moves/records?coin=&status=` → `AgentRecordsResponse`, `GET /api/moves/records/stats` → `AgentStatsResponse`, `POST /api/moves/triage/:id/dismiss`, `POST /api/moves/:coin/investigate?window=` → `AgentRecord` (409 one in flight, 429 cap, 503 no provider), `POST /api/moves/:coin/proposal` (`AgentProposal` body) → `AgentRecord` (the routine's investigation, § M4). GETs are guest-readable in PUBLIC_MODE; a guest gets the numbers but no headlines and no agent records. 400 `{error, field}` on a bad query. Contracts in `src/shared/moves.ts` and `src/shared/agentRecords.ts`; § Moves.
- `/api/platform/*` (§ Platform P2), `/api/intel/*` (§ Intel I2, Flow F1, Scout S1, Narratives N1), `/api/desk/*` (§ Desk), `/api/lab/*` and `/api/mcp` (§ Lab)
- `/api/engine/*` — authenticated proxy to the Hyperion strategy core (`${ENGINE_URL}/api/strategy/*`, bearer `ENGINE_TOKEN`); 503 `engine not configured`, 502 `engine unreachable` / `engine timeout`
- `POST /api/analyst/query` `{question, history?, provider?, model?, effort?}` → `text/event-stream` with events `text {delta}`, `reasoning {delta}`, `tool_call {id, name, input, server}`, `tool_result {id, name, ok, summary}`, `citations {citations}`, `error {error}`, `done {usage, model, provider, label?, rounds, stop, effort?}`; `GET /api/analyst/status` → provider, label, model, web search availability, tool list; `GET /api/analyst/models` → `{default: {provider, model}, providers: [{id, label, blurb, available, reason?, webSearch, models: [{id, label, note, tier, effort, efforts?, defaultEffort?}]}]}`, always 200. Server default unconfigured → falls back to the first ready provider; nothing configured → 503 `{ "error": "analyst not configured" }`; an explicit but invalid/unavailable `provider`/`model`/`effort` choice → 400 `{ error, field }`. At the daily LLM cap (`INTEL_LLM_DAILY_CAP`, `INTEL_LLM_DAILY_USD`, shared with Intel) the query answers 429 before any provider call; `POST /api/desk/ask` and `POST /api/desk/review` check the same cap. Every desk run checks it in `runDesk` itself and is billed to it before the run is stored. A watch tick whose trigger would have woken the team while the cap is spent runs no cycle and raises one `Desk cycles skipped: LLM cap spent` alert per UTC day.

## UI views (design pass produces docs/design/README.md; implementation follows it)

- `/login` — password gate
- `/` — no page (docs/RESEARCH.md "Nav", 2026-11-11): redirects to the landing `/queue`. Landing rules (`rootRedirect`, `src/ui/lib/research.ts`): `?review=1` → `/terminal?review=1`; an old Cockpit query (`id`, `status`, `tier`, `liqh`, `liq`) → `/feed` with the query intact; an old board link `/?coin=…` → `/board?coin=…`. The post-login default and unknown paths also go to `/queue`.
- `/queue` **QUEUE** (QUEUE · QUEUE, the landing; § Queue) — the day's short list of what deserves a look: a header line (`QUEUE · 5 listed of 8 · 2 weaker over cap`), one chip per source with its count (a source that failed is one quiet line with its reason), the new items, then a collapsed `dismissed / acted` group. A row is the coin, its source labels (MOVES, SETUP, RADAR, NOVEL, RULE, DEF), side, age in the queue, the facts-only reason, the agent-record chip and DISMISS. Desktop shows the selected coin's decision pane on the right (`?coin=`); on a phone a tap opens `/coin/:coin`. Polls every 60 s. Nothing on it approves or places an order.
- `/coin/:coin` **COIN** (QUEUE family; the decide page) — IN QUEUE (the item's parts with their drill-ins, or `not in today's queue`), the action row (INVESTIGATE while no agent record exists, ASK, SIMULATE, ORDER, EVIDENCE, MOVES), the SETUP block when a ready opportunity exists (its ticket facts and invalidation, APPROVE and REJECT with the feed's gates: the server freshness gate, then the governor preview; APPROVE opens the ticket dialog and only CONFIRM posts), WHY IT MOVED (attribution, or the price chart with `?chart=price&tf=`), the agent record with its falsifier, PRICED IN (positioning, liquidation proximity; the liquidation map is not on this page), attention, ENTER / FADE. `?window=4h|24h|72h`. A layer the coin lacks (a HIP-3 market such as `xyz:TSLA`, a failing source) is one quiet reason line in place. The action row never approves or places an order.
- `/board` **Research board** (RESEARCH · BOARD; docs/RESEARCH.md "Board"): source chips, the signal list with each row's evidence cell (cached study, STUDY in place, an opportunity's ledger record, a radar call's scorecard row, or a muted `no record yet` / `no graded calls yet`), PULSE summary and RADAR. `?coin=X` filters it (EVIDENCE links from the Cockpit detail and `/asset/:coin`). 
- `/feed` **Cockpit** (TRADE · FEED, § Platform P3): ranked opportunity feed, liquidation map, detail with APPROVE/REJECT, system-health strip, desk kill switch. APPROVE is disabled, with the reason shown, while the server's freshness gate would refuse it (`canApprove` / `approveBlockedReason` on the detail) or the browser's live price is stale.
- `/terminal` **Terminal** (TRADE · CHANGES, § Intel) — what changed since the last look against the operator's positions and watchlist, news mapped to positions, catalysts, exposure, flow heatmap, research. `/asset/:coin` is its per-coin drill-in. Sibling routes `/watch`, `/journal`, `/theses`, `/query`, `/order` and `/desk` share one sticky sub-tab strip with `/feed` and `/terminal` (`TerminalTabs`, a `SectionTabs`; order is Intel to Act: CHANGES, WATCH, JOURNAL, THESES, QUERY, FEED, ORDER, DESK); the shell's TRADE cell is active on all of them. Cockpit feed items and Terminal change items stay separate lists (different status machines); the family shares the tab bar, the coin drill and the action path.
- `/overview` — no page: redirects to `/markets`. The key metrics strip (`MetricsStrip`: total OI, funding skew, fear/greed, BTC dominance, stablecoin cap) lives in the MARKET header, under `MarketTabs`, on every MARKET route except `/queue` and `/coin/:coin`.
- `/moves` **MOVES** (QUEUE · MOVES, the second tab of the first family; § Moves) — the factor strip, the moves table ranked by |residual z| and the selected coin's attribution, agent record, positioning, liquidation proximity, attention and condition checks. `?window=4h|24h|72h`, `?coin=`, `?sector=`. Explained after the fact; nothing on it approves or places an order.
- **QUEUE** family (`MarketTabs`: QUEUE, MOVES, HTF; MARKETS, SECTORS, STATE and CYCLES are hidden from the row since 2026-11-11, routes kept) — `/queue`, `/coin/:coin`, `/moves`, `/markets`, `/sectors`, `/state`, `/cycles`, `/htf` and their drills, one shell cell, the first and the landing. ASK is not a cell: a header button opens a drawer over the current screen (docs/RESEARCH.md "Nav"); it knows the coin in view and, when that coin is in the queue, the item's facts, and shares the `/analyst` ASK thread.
- **RESEARCH** family (`LabTabs`, workflow order: BOARD, STUDY, RULES (the catalogue), BRANCHES; SEARCH, RUNS and PULSE are hidden from the row, routes kept, SEARCH and RUNS linked from the RULES page) — `/board`, `/lab/*` and `/branches`, one shell cell.
- `/branches` — list + create; `/branches/:id` — back link `← BRANCHES`; editor (allocation table, DCA, rebalance, costs, cash flow, rolling window, scenario) + equity curve vs benchmarks + forward projection fan with its odds + drawdown (time-weighted) + stats + rolling starts + monthly returns
- `/sectors` — mindshare treemap/grid of routine-defined sectors sized by mindshare, colored by momentum; rotations list; per-sector drill-in with token-level OI/funding. One selection drives both the narratives panel and the sector drill-in
- `/state` — full MarketState briefing (domains, thesis with Observe/Infer/Forecast, risks) + history browser + trigger button
- `/markets` — hidden from the nav, still renders: Hyperliquid universe table (price, 24h, OI, funding). `/markets/:coin` is a redirect to `/coin/:coin?chart=price` (plus `&tf=` when given); the live perp context, the multi-timeframe chart (1m–1M, stitched deep history, funding/OI/premium panes) and cross-venue funding are the coin page's PRICE view.
- `/cycles`, `/cycles/eth` — **CYCLES**: the BTC and ETH cycle view ported from hl-cycles (daily/weekly log chart over HTF phase bands — accumulation, expansion, euphoria, distribution, markdown, capitulation — with SMA200, halvings and past bull-run onsets) plus a next-bull-run estimate: four timing methods (run-to-run rhythm, halving offset, bear-market low, previous top) projected from past run starts — dated by breakout (start of the final doubling into euphoria: Oct 2016, Oct 2020, Oct 2023; default) or by euphoria onset (toggle) — pooled into a central month, core and full window drawn past the last bar; cycle analogs indexed to each top; "higher highs on lower heat" (all-time-high legs, split by 20% pullbacks, that peaked on at least 0.05 less heat than the leg before within one cycle) as chart markers and a table; past runs table. `GET /api/cycles?coin=BTC|ETH&tf=1d|1w` (`src/server/routes/cycles.ts`, model in `src/shared/cycles.ts` + `cycleForecast.ts`) runs on stored 1d candles, topped up from Bitstamp when storage doesn't reach far enough back and from Coin Metrics' daily reference price (close only) below the oldest venue bar (ETH before Aug 2017). ETH is read on BTC's halving clock.
- `/htf` — **HTF** (HTF view; `/vector` redirects here): the BTC Vector regime screen ported from hl-cycles: regime word and BTC/cash allocation with confirm/invalidate triggers, four gauges (risk, momentum, fundamentals, flows: today, last week, 52w average), regime-coloured daily log chart with numbered flips and optional key levels, the 7-lens market compass, cost-basis levels as a price ladder, the brief, macro context and source health. `GET /api/vector` → `VectorResponse` (`src/shared/vector.ts`); shown stale when the server says so or `asOf` is older than 3 days.
- `/strategies`, `/strategies/:id`, `/decisions`, `/decisions/:id`, `/governor` — the **ENGINE** console: companion to the Hyperion operator terminal for the Jev-driven strategy runtime (configure, dry-run, approve/reject proposals, governor and kill switch, venues). The engine kill switch is a separate one-way typed-word action on `/governor`.
- `/desk` — **DESK** (TRADE · DESK): agentic portfolio desk (§ Desk). Header strip (venue, equity, day PnL, model, approval mode, kill switch: typed-word dialog shared with the Cockpit via `useDeskKill` / `KillSwitchDialog`), ask panel with agent lanes per run (PM + specialists, tool chips, reports) and the streamed answer, runs history with replay, proposals queue (approve opens a confirm dialog; reject is a plain click; governor verdict, sizing), book (paper + watched HL account, close), alerts feed.
- `/analyst` — **ANALYST** and, in SIMULATE mode, **PATHS** (semantic simulation chat, see § Paths and docs/design/chat.md). ANALYST: thread + rail workspace (docs/design/README.md §10.8). Model/provider selector in the header (`ModelSelector`, popover desktop / bottom sheet mobile, persisted per-browser, per-model effort levels), streamed markdown answers with the model's reasoning (when exposed), a tool timeline, citations, usage, copy / ask again; rail with the prompt library, provider setup status and the tool list; session persisted per browser; OfflineBlock when no provider is configured (503) or unreachable (502/network).

- `/lab/study`, `/lab/search`, `/lab/runs`, `/lab/runs/:runId`, `/lab/catalogue`, `/lab/pulse`, `/lab/rules/:id` — **LAB** (§ Lab); `/lab/study?rule=…&coin=…` is the event study of one rule; `/lab` redirects to `/lab/search`. Any unknown path redirects to `/queue`.

Nav: three shell cells (QUEUE, RESEARCH, TRADE; QUEUE is the landing; docs/RESEARCH.md "Nav"), under the nine-cell ceiling in docs/design/README.md §5.2. TRADE shows DESK, ORDER, JOURNAL; FEED, CHANGES, WATCH, THESES and QUERY are hidden from the row, routes kept. ASK is a top-bar button that opens a drawer (its "open full page" link goes to `/analyst`); the ENGINE console has no entry point. Each family switches through a `SectionTabs` row; docs/design/README.md §5 holds the rule for adding a cell.

Confirmation levels: (1) plain click for reversible or read-only actions; (2) a confirm dialog (`ConfirmDialog`; the Cockpit's `TicketDialog` on the shared `DialogShell`) for anything that places, approves or cancels an order (Desk APPROVE, Cockpit APPROVE, `/order` place, engine decision approve); (3) a typed word for kill switches only (desk KILL, engine KILL). Resuming entries is Level 2.

Design language: dark-only, zero radius, dense terminal aesthetic, driven by tokens (the Hyperion defaults, overridden per theme; default theme `hyperdash`), and it MUST work on mobile — docs/design/README.md is the contract.

## Desk (phase 3)

An agentic portfolio desk inside the app: a PM agent runs a roster of specialist agents (flows, macro/fiscal, news, on-chain, risk, narratives) and can spawn ad-hoc ones, answers operator questions ("is this rally a bull trap or genuine flow, does macro and fiscal policy support it"), and in autonomous cycles proposes entries, exits and alerts. Code: `src/server/desk/`, `src/server/routes/desk.ts`, `src/ui/pages/Desk.tsx`, `scripts/desk-worker.ts`; README.md "Desk" has the detail.

- **Models**: Anthropic-first. With an Anthropic key the PM runs Claude Opus 5.5 and scouts Claude Sonnet 5.5 (Claude models in `DESK_ANALYST_MODEL` / `DESK_SCOUT_MODEL` override), regardless of `ANALYST_PROVIDER` / `DESK_SCOUT_PROVIDER`; `DESK_ANTHROPIC_FIRST=false` turns this off. Without an Anthropic key the PM (and `/analyst`) run on `DESK_ANALYST_MODEL` (any vendor) and scouts on the same provider unless `DESK_SCOUT_PROVIDER` / `DESK_SCOUT_MODEL` override them. PM effort high, scouts medium.
- **Governor** (`governor.ts`): every proposal is sized and checked by deterministic rules; re-checked at execution. Agents never set size.
- **Venue**: a paper book (`paper.ts`, default) or Hyperliquid **testnet** (`hl/broker.ts`, `DESK_VENUE=hl-testnet`): entries as one signed `normalTpsl` action (IOC entry + reduce-only stop and take-profit on the exchange), flattened if the stop is rejected; the governor uses the venue's marks and equity. Mainnet is refused. Or a Propr challenge or funded account (`propr/`, `DESK_VENUE=propr`, docs/PROPR.md): a dry run unless `PROPR_LIVE=true`, approval always manual, entries laddered toward the stop with a reduce-only stop and target per rung at the trade's cross leverage (1x to the coin's maximum), behind the governor and then Propr's firm rules; the watch tick cancels stale or finished rungs and flags unprotected positions. A Hyperliquid address can be watched read-only (`DESK_WATCH_ADDRESS`).
- **Approval**: `auto` (governor-passed entries execute) or `manual` (entries queue for the operator; Telegram buttons or the page). Exits never wait. Kill switch blocks entries.
- **Watch tick** (`watch.ts`): paper stops/targets, day-loss limit, deterministic triggers with alerts and cooldowns over held coins plus the monitoring watchlist (below: `intel_watchlist`, else `DESK_WATCHLIST`), resolved every tick; a coin with no stored marks is recorded first and evaluated from the next tick; wakes the team within a daily cap. From `collect.yml` (`desk` job, `vars.DESK_ENABLED`) or the worker.
- **Data** (`db/migrations/003_desk.sql`): `desk_runs`, `desk_events`, `desk_proposals`, `desk_paper_positions`, `desk_paper_fills`, `desk_alerts`, `desk_state`.
- **One order path.** Every UI order reaches the venue through the governor and `DeskService.fillOpen`. Cockpit APPROVE (`POST /api/platform/opportunities/:id/approve`) calls `placeOperatorOrder`: the operator preview and the submit under one lock (`previewOperatorOrder` then `submitOperatorOrderNow`, the preview hash checked and consumed, governor re-run on fresh marks). `/order` (`POST /api/intel/order/preview`, then `/confirm`) runs the same two steps with the operator's confirm in between (`previewOperatorOrder`, `submitOperatorOrder`). Desk APPROVE of a queued proposal (`POST /api/desk/proposals/:id/approve`) is `DeskService.approve`, which re-checks the proposal against the live mark and fills through the same `fillOpen`; it has no preview step because the proposal was already sized and checked when queued. The read-only `assessOperatorOrder` (Cockpit risk readout) writes no preview key. All three are Level 2 in the UI.
- **API**: `POST /api/desk/ask` and `/review` (SSE of run events), `GET /status /portfolio /runs /runs/:id /proposals /alerts`, `POST /proposals/:id/approve|reject /exit /kill /paper/reset`, `PUT /approval`, `PUT /settings` (review interval override), `POST /tick` (x-cron-token), `POST /telegram` (Telegram secret header).

## Lab (heuristic research)

Pillar: find simple, human-readable trading rules ("when `cm:CapMVRVCur` z(90) < −1.1 and `ht:funding` ≥ 0, go long BTC"), score them net of fee, slippage and funding, validate them walk-forward and on a one-shot holdout, and track the saved ones live. Full spec and tool contract: docs/LAB.md (it wins on any detail). Code: `src/server/lab/`, `src/server/mcp/`, `src/server/routes/lab.ts`, `src/ui/pages/Lab.tsx`.

- **Tools**: one registry (`src/server/lab/tools.ts`) serves REST, MCP (HTTP and stdio), the CLI and the UI. The Analyst also gets its read-only tools (no `lab_search`, save or remove).
- **API**: `GET /api/lab/tools`, `POST /api/lab/tools/:name` → `{ok, result}` / `{ok: false, error, field?}`; `/api/mcp` is MCP over HTTP. Both accept the session cookie or `Authorization: Bearer <LAB_API_TOKEN>` (the token is valid on those paths only).
- **Route**: `/lab` — see docs/LAB.md and docs/design/README.md §10.9.
- **Data** (`db/migrations/004_lab.sql`): `lab_runs` (stored searches), `lab_rules` (the catalogue: rule, evaluation at save, archived_at). Collected history the lab reads lives in `observations` under `lab.*` series ids, written by `POST /api/cron/lab-collect` (own route and workflow job, lease-guarded against overlapping runs; daily Vercel cron fallback) and by `bun run lab sync --local`.
- **Honesty**: rank by walk-forward; the holdout never selects. Results are historical research.

## Paths — semantic simulation chat (phase 4)

The operator types a loose intention in chat — "what if I'd put 30% of my stack into SOL perps at 3x and DCA'd ETH weekly since January", "start with $2.5M in cash in 2025, buy BTC/ETH/HYPE at the March–April bottom with 2–3x, scale out over the summer and into October", "hedge my ETH with a short BTC position", "compare 60/40 ETH/USDC against 100% BTC since 2023" — and gets back simulated wealth paths: one or more branches, each with an equity curve against the BTC/USDC benchmarks, a drawdown, stats, and (for unlevered long-only branches with a scenario) a Monte Carlo fan. Any path can be saved as a regular branch with one click, or forked by a follow-up message. It is a **mode of the Analyst** (`/analyst`, toggle `ASK | SIMULATE`), not a new page; split it out only if it grows.

### Flow

```
chat text ──LLM (sim mode)──► simulate_paths tool call (JSON)
          ──zod (SimIntentSchema)──► SimIntent
          ──middleware adapter runIntent()──► normalized BranchConfigs + warnings
          ──runBranchConfig() (backfill → candles → simulate → montecarlo)──► results
          ──SSE `sim_result` event──► PathCard(s) in the thread
          ──compact stats as the tool result──► LLM narrates (hedged, with caveats)
SAVE AS BRANCH (user click) ──► existing POST /api/branches
```

### Decisions (pinned — do not relitigate)

1. **One engine.** `BranchConfigSchema` is extended additively; every new field is optional and the old shape still parses and simulates bit-for-bit identically (existing engine tests stay green unchanged). A saved intent is just a branch, so `/branches/:id` renders it.
   - `allocations[].side`: `"long" | "short"`, default `"long"`. `allocations[].leverage`: number, 1–50, default 1. An allocation with `side: "short"` or `leverage > 1` is a **perp leg**; stablecoins can be neither.
   - Perp leg accounting (engine-internal state per leg: `margin`, `entryPx`, `side`, `leverage`): `notional = margin × leverage`; `pnl = sign × notional × (px / entryPx − 1)`; leg value = `max(0, margin + pnl)`. **Liquidation**: when `margin + pnl ≤ 0` the leg is zeroed and stays zero (no re-entry until the next rebalance re-funds it from the rest of the portfolio). The check uses the day's **low for longs / high for shorts** when the candle carries `l`/`h` (DailyClose gets optional `l`, `h`), else the close. `// ponytail:` ceilings, stated in code and surfaced as warnings: no maintenance margin (liquidation at 100% margin loss), no funding payments, no fees/slippage.
   - Spot legs (long, leverage 1) keep the existing `qty` accounting. Portfolio value = Σ spot value + Σ stables + Σ perp leg value — never notional.
   - Rebalance with perp legs: realize each leg's PnL, set its margin to `weight × portfolio value`, re-enter at the current price.
   - `dca`: optional array `[{ coin, amountUsd, every: "weekly" | "monthly" }]`. Self-financing: each period (same bucket boundaries as the rebalance rules) it moves `amountUsd` from the portfolio's stablecoin sleeve (USDC, then USDT) into spot `coin`; when the sleeve is exhausted, it buys with what is left and then stops. No external cash is ever added, so CAGR stays honest. DCA into a coin that is not in `allocations` is allowed (the coin is held as a spot position from its first buy). A branch with `dca` should use `rebalance: "none"` (a rebalance undoes the DCA) — the adapter forces it and warns.
   - Discrete open/close dates per position are **out of v1** (`startDate` covers "since January").
2. **Chat backend = `mode: "sim"` on the Analyst route.** `POST /api/analyst/query` accepts `mode?: "ask" | "sim"` (default `ask`, unchanged behaviour). Sim mode reuses provider/model/effort choice and validation, SSE, the 90 s/8-round bounds and the abort handling; it swaps the system prompt (sim prompt, `src/server/llm/sim.ts`) and the tool set (the existing read-only market tools + `simulate_paths`). `runAnalyst` gains optional `system`, `tools` and `runTool` overrides; the analyst default path is untouched. A new event `sim_result` joins the `AnalystEvent` union.
3. **Intent shape** (`src/shared/intent.ts`, zod, the trust-boundary validator — the tool's hand-written JSON schema is only a hint to the model, zod is the authority; unknown keys rejected with `.strict()`):
   ```jsonc
   {
     "title": "SOL 3x perp + weekly ETH DCA since Jan",   // 1..120 chars
     "assumptions": ["stack assumed $10,000 (not stated)", "DCA $250/week funded from the USDC sleeve"],  // 0..12, what the model inferred from loose wording
     "branches": [                                       // 1..4 alternative paths, compared side by side
       { "name": "30% SOL 3x + ETH DCA", "config": { /* extended BranchConfig */ } }
     ]
   }
   ```
4. **Middleware adapter** — `src/server/sim/intent.ts`, `runIntent(intent, deps) → SimRunResult`. One deep module, the seam every test goes through; deterministic, no LLM, no network in tests (`deps` = `{ backfill(config), loadCandles(config), now(), maxLeverage?(coin) }`). Per branch it:
   - re-validates with zod (input may come from any caller);
   - normalizes weights that do not sum to 100 (scale proportionally, warn); coins uppercased; unknown coin / no candle data → that branch fails with a per-branch error, the others still run;
   - clamps leverage to the coin's Hyperliquid max leverage when `maxLeverage` is provided (warn), else the schema's 50;
   - forces `rebalance: "none"` when `dca` is present (warn);
   - **listing clamp**: moves `startDate` to the latest first-candle date across the branch's non-stable coins when the requested start precedes it (warn) — the engine's flat backward extrapolation would otherwise flatter CAGR;
   - drops a `gbm` `scenario` for branches with any perp leg (warn: "projection skipped …"); a `bootstrap` scenario is kept; otherwise runs `runMonteCarlo` exactly as `/branches/:id/run` does;
   - attaches engine-generated caveats (perp legs → "no funding, no fees, liquidation on daily lows/highs only"); the LLM never authors these.
   - Output per branch: `{ name, config (normalized), result?: BranchResult & { montecarlo? }, warnings: string[], error?: string }`.
   - The simulate step is shared with the branches route: `src/server/sim/run.ts` `runBranchConfig(config, deps)` (backfill → load candles incl. l/h → simulate → montecarlo) replaces the inline code in `routes/branches.ts` `POST /:id/run` (same responses, same caching).
5. **Trust boundary.** LLM output is untrusted input: it only ever reaches `runIntent` through zod. The sim tool set has no write tool — no DB writes, no Desk, no paper or testnet order, no governor call. Saving a branch is a user click on the card that calls the existing `POST /api/branches` (its own zod validation). The Desk bridge ("paper this leg") is **out of v1**. `simulate_paths` runs under its own deadline (`withDeadline`, 40 s) and returns `{error}` to the model on timeout or missing data rather than eating the whole 90 s question budget.
6. **"My stack"**: there is no reliable holdings source (the Desk's paper book is the desk's, not the operator's). Default `initialCapitalUsd` 10 000 unless the user states an amount; implicit holdings ("hedge my ETH") become explicit allocations. Every such inference goes in `assumptions` — the sim prompt requires it, and the card renders them.
7. **Tool result to the model** is compact (per branch: name, final value, total return, CAGR, max DD, vs BTC, warnings, error) — never the equity arrays. The full result goes only to the UI via `sim_result {id, intent, branches}`.
8. **Forks**: in sim mode, prior assistant turns sent back as `history` carry a compact trailer with each path's normalized config JSON, so "same but 5x" / "now without the DCA" modifies the previous intent instead of re-guessing it.
9. **Sim prompt rules**: the same hedge vocabulary as the Analyst (`system.ts`); results are historical simulation, not a forecast; always call `simulate_paths` before quoting numbers; prefer 2–3 contrasting branches when the intention is open-ended ("hedge my ETH" → unhedged vs 50% hedge vs full hedge); ask a one-line clarifying question only when no reasonable default exists.

### API delta

- `POST /api/analyst/query` body gains `mode?: "ask" | "sim"`. New SSE event (sim mode only): `sim_result {id, intent: SimIntent, branches: [{name, config, result?, warnings, error?}]}`, emitted once per `simulate_paths` call, before that call's `tool_result`.
- `GET /api/analyst/status` unchanged. No new routes.

### UI delta

`/analyst` gains a mode `Segmented` (`ASK | SIMULATE`), sim example prompts in the rail, and **PathCard** results inline in the thread (one card per `sim_result`, branches compared within it): equity vs benchmarks (existing `EquityChart`, fan when present), drawdown, stats, assumptions and warnings visible (a path without visible assumptions is forbidden, principle 6), `SAVE AS BRANCH` per branch (→ `/branches/:id` link once saved) and `FORK` (prefills the composer). Layout, states and mobile behaviour: **docs/design/chat.md** (binding for this feature, extends docs/design/README.md). `/branches/:id` shows and preserves the new fields (side, leverage, DCA) so a saved path round-trips through the editor.

### Done

- `bun test` green, including: engine tests for short/levered/liquidated/DCA cases with hand-computed fixtures; adapter tests with fixture intents (normalization, listing clamp, leverage clamp, DCA→rebalance none, per-branch error isolation, scenario skip on perp legs); sim-mode loop tests with a fake provider (tool call → zod reject → error result; valid call → `sim_result` event + compact tool result; analyst default mode unchanged).
- `bun run typecheck` and `bun run build` green.
- With a provider configured and candles reachable, typing the example intents in `/analyst` SIMULATE mode renders PathCards; `SAVE AS BRANCH` creates a branch that opens and re-runs in `/branches/:id`.

## Intel — LLM trading tools (phase 5)

Source brief: "LLM Trading Tools — Spec" v0.1 (2026-10-13), all eight modules. This section is the binding version for hypertrade; where it differs from the brief, this section wins. Layout and states: **docs/design/terminal.md** (binding for this feature, extends docs/design/README.md).

**Principle.** Code detects and computes. The LLM turns unstructured text into structured events and explains what changed. Every LLM output that reaches the screen or Telegram passes the claim validator (I4) first.

### I0. Decisions (pinned — do not relitigate)

1. **Screen.** The Terminal lives at `/terminal` (the Cockpit is `/feed`, § Platform P3; `/` lands on the queue, the Research board is `/board`). There is no Overview: `/overview` redirects to `/markets`, and its metrics strip lives in the MARKET header. The terminal family is real routes (Telegram deep-links need URLs): `/terminal` (CHANGES), `/watch`, `/journal`, `/theses`, `/query`, `/feed` (FEED), `/order`, `/desk`, with a shared sub-tab strip (Lab pattern, `TerminalTabs`). `/asset/:coin` is the Terminal's drill-in. The shell has one entry for the family, TRADE.
2. **Positions = three sources, unified at read time.** `manual` (stored in `intel_positions`, CRUD from the terminal), `hl` (the watched Hyperliquid address, `DESK_WATCH_ADDRESS`, read-only via `readHlAccount`), `desk` (the Desk's paper/testnet book via `DeskService.account()`, read-only). One `ExposurePosition` shape: `{id, source, asset, side, size, entryPx, markPx, stopPx|null, leverage, venue, notionalUsd, unrealizedPnl|null}`. A source that fails is reported in `sources: [{source, ok, error?}]`, never fatal. Watchlist = `intel_watchlist` (asset + tags, edited on WATCH); when empty it falls back to `DESK_WATCHLIST`, then the default. It is the one monitoring list (`watchedAssets`, `intel/positions.ts`) for the brief and the desk watch tick; a store read failure falls back the same way. `myMarkets` (`PLATFORM_MY_MARKETS`) stays a separate research universe.
3. **Snapshot store** `intel_snapshots(asset, ts, price, vol24h, funding, oi_usd, premium, basis, depth_bid_1, depth_ask_1, depth_bid_2, depth_ask_2, spread_bps)`, pk `(asset, ts)`. Written **inside the existing `POST /api/cron/collect`** from the same `metaAndAssetCtxs` fetch (no new job): assets = held ∪ watched ∪ top-20 by OI. Book depth (USD within ±1% / ±2% of mid) and spread (bps) come from HL `l2Book`, fetched only for held ∪ watched (≤ 25 coins, weight-guarded). `basis` = (mark − oracle)/oracle. Cadence is the collect cadence (15 min; the brief's 5 min default is not adopted — GitHub Actions jitter makes 5 min fictional). Held ∪ watched coins join `backfillCoins()` and the extra-OI coin set so candles exist for ATR, priced-in and journal stats. Raw ticks never reach the LLM. Retention: 90 days, pruned by the backfill job.
4. **Normalized deltas (per metric, pure, `src/server/intel/normalize.ts`).**
   - price, oi_usd: `z = Δ_h / (σ_1h · √h)`, σ_1h from hourly log changes over the last 7 days of snapshots (cold start: price from 1h candles, OI from `observations` `hl.oi.<coin>`); `h` is the real elapsed time (no cap: capping h while keeping the full Δ would inflate z by √(h/24)); the baseline snapshot is the latest one at or before the review (`after` only when none precedes it) and `h` is floored at 0.25 h.
   - funding, premium, basis: level z vs the 7-day mean/σ (not Δ; funding is hourly-stepped). Cold start: `funding` table / `hl.funding|premium.<coin>` observations.
   - vol24h, depth_*, spread_bps: `log(now / 7d median)` divided by the 7d σ of the same log ratio.
   - Fewer than 24 samples → `z = null` (metric skipped, not zero).
   - Level and ratio z measure a state, not a change, so besides `|z| ≥ INTEL_MIN_Z` such an item clears only if it crossed the threshold since the baseline (`|z_base| < INTEL_MIN_Z`, `z_base` = the baseline value's z against the same 7-day history) or `|z − z_base| ≥ 1`; price and OI are not gated.
5. **Materiality** = `|z| × exposure_weight × stop_proximity`. `exposure_weight` = position notional / Σ notional across all three sources (watchlist-only assets get a floor of 0.05). `stop_proximity` = `1 + 2 · max(0, 1 − dist_to_stop / (2 · ATR14_1h))` when a stop is known, else 1. Thresholds (env-tunable): `INTEL_MIN_Z` 2.0, `INTEL_TOP_K` 5. Nothing clears → the brief is **silent**.
6. **LLM access** — one helper, `completeStructured({tier, system, user, schema, jsonSchema, cacheKey?, promptVersion, signal})` in `src/server/intel/llm.ts`. Tier `cheap` (extraction, cluster labels, tagging) and `strong` (narration, graph refresh, thesis, copilot parse) reuse the Desk's model resolution (`deskProviderFactory`: specialist → cheap, pm → strong; `DESK_ANTHROPIC_FIRST`). No new model env vars. Mechanism: one `emit` client tool whose input schema is the target JSON schema; forced tool choice is unsupported, so the fallback is a fenced JSON block in text; one retry; then fail closed (`{error}`). Zod is the authority. Web search is **off** unless the call asks for it (new provider option; the Anthropic provider currently always registers it). Results cached in `intel_llm_cache` by `(cacheKey, promptVersion)`. Every call returns a trace `{promptVersion, tier, model, inputs, output, usage, ms}`; every alert/brief/report stores its trace. Daily cap `INTEL_LLM_DAILY_CAP` (default 200 calls) counted from the cache table; over cap → fail closed with a visible "LLM cap reached".
7. **Claim tagging** (`src/server/intel/claims.ts`, pure). Every LLM line is `{tag: "observed", text, source: {label, url?}, ts}` or `{tag: "hypothesis", text}`. Lines with neither tag, or `observed` without source+ts, are dropped before display and the drop is counted in the trace. Snapshot-derived facts use `source: {label: "snapshot", url: "/markets/<COIN>"}` + the snapshot ts. If every line is dropped, the UI renders the ranked diff table without prose.
8. **Exposure graph.** `intel_edges(src, dst, type, weight, source, last_verified, origin: seed|llm|user)`. Edge types exactly as the brief: `direct, settles_on, collateral, depends_on_stable, primary_venue, bridge, narrative, macro_beta`. Seed edges ship in code (`graph-seed.ts`) for the core universe (BTC, ETH, SOL, HYPE, the top-20 HL perps, major stables, L2s, LSTs, AI/meme narratives, DXY/Nasdaq macro beta). Daily LLM refresh (`POST /api/cron/intel/graph`) proposes edges for held ∪ watched assets, one asset per call, chunked under a lease and a 200 s budget; an edge without a source URL is not stored. Walk = code, 1–2 hops; path weight = Π(edge type weight) × 0.5^(hops−1). Type weights: direct 1.0, collateral 0.8, settles_on 0.6, depends_on_stable 0.6, bridge 0.5, primary_venue 0.4, narrative 0.4, macro_beta 0.3.
9. **Events** (`intel_events`, the brief's event schema plus `title`, `origin`, `scheduled_at|null`, `catalyst: {size?, direction_hypothesis?}|null`, `tag: observed|hypothesis`). Clusters (`intel_clusters`): group by normalized-title token-shingle Jaccard ≥ 0.5 within 48 h, extract once per cluster (cached), then merge clusters on entity overlap. `// ponytail:` no embeddings (no keyless embedding source).
10. **Ingest sources.** RSS/Atom feeds (`INTEL_RSS_FEEDS`, comma list, sensible keyless defaults; small regex parser, no XML dependency); Snapshot governance GraphQL (`hub.snapshot.org`, spaces mapped from assets in config) for proposals and vote end dates; static macro calendar (FOMC/CPI/NFP dates for the current and next year in `src/server/intel/calendar.ts`); LLM web-search headline sweep (strong tier with web search, at most hourly, `INTEL_WEBSEARCH=true` to enable); X list timeline behind `X_BEARER_TOKEN` + `INTEL_X_LIST_ID`; Telegram public channels via `t.me/s/<channel>` behind `INTEL_TG_CHANNELS` and a health flag (Vercel IPs are often refused — failure is recorded, not retried). Each source records a row in `collector_runs` (`intel:<source>`). LLM-swept items without a URL are `hypothesis`.
11. **Mapper.** Per new cluster: extract (cheap) → walk graph from its entities to held ∪ watched assets → for each exposed asset, explain (cheap, one claim-tagged line: position side + mechanism, e.g. "Long SOL. The exploit is on Jito, which affects LST collateral and could cause liquidations.", tagged `hypothesis` unless it is a restated sourced fact) → priced-in check (code: price and OI now vs the nearest snapshot at/after `first_seen`, else 1h candle; appended as "already −4.1%, OI −8%") → materiality = magnitude (low .3 / med .6 / high 1) × path weight × exposure_weight × stop_proximity → route: ≥ `INTEL_PUSH_MATERIALITY` (default 0.35) pushes to Telegram now, else batched into the next brief. Alerts dedupe on `(kind, cluster_id, asset)`.
12. **Feedback.** 👍/👎 per alert (`POST /api/intel/alerts/:id/feedback`). Aggregated per `(event type, edge type, hop depth)`. Weekly report (`intel_reports`, kind `feedback_weekly`) lists the worst buckets with counts and the suggested adjustment; **no auto-tuning of thresholds or weights in v1** — the operator edits them. One bounded exception: a bucket with ≥ 5 votes in 30 days and net ≤ −60% has its pushes demoted to batch (never dropped).
13. **Catalysts.** Scheduled events (`scheduled_at` set) from Snapshot, the macro calendar, the web-search sweep (unlocks, listings/delistings, mainnet/upgrades) and manual entry (`POST /api/intel/catalysts`). The LLM extracts asset, date, size, expected direction (always `hypothesis`). Alerts at T−24 h and T−1 h for held/watched exposure (dedupe on `(kind, event_id, asset, window)`), delivered by the ingest cron.
14. **Terminal brief.** `POST /api/intel/brief` (UI open): baseline = snapshot nearest the last UI review (6 h fallback) → diff all held ∪ watched assets → rank by materiality → merge batched alerts and catalysts within 24 h for the same assets → strong-tier narration of the top-k into 3–5 claim-tagged lines → store in `intel_briefs` → log a review in `intel_reviews`. Only a UI open of `/terminal` or a Telegram deep-link click (`/terminal?review=1`; `/?review=1` redirects there) logs a review. `POST /api/cron/intel/brief` builds the same brief with baseline = the previous **cron** brief, sends "N things changed that touch your positions" + top lines + the `/terminal?review=1` link to Telegram when anything clears, and never marks reviewed. `GET /api/intel/brief/latest` returns the last stored brief without computing.
15. **Journal (module 4).** Fills from HL `userFills` (watched address) and `desk_paper_fills`. Round trips by code using HL `dir` ("Open Long"/"Close Long"…) and `closedPnl`; trade id = `<venue>:<coin>:<open fill tid>`. Code computes session (`INTEL_TZ`, default UTC: asia/eu/us/off by hour), market state at entry (funding z, OI z, 24 h change from snapshots/candles), hold time, R (only when a stop is known: desk always, HL only if a snapshot/manual stop exists), MAE/MFE from 1h candles. Optional one-line note per trade (`intel_trade_notes`). The LLM (cheap) tags setup type and summarizes the note. Code computes per-tag win rate, avg R, hold time, MAE/MFE and ranks by expectancy; the weekly report (strong) narrates the top-3 leaks and top-2 edges, each with trade ids, claim-tagged.
16. **Thesis stress-tester (module 5).** Free-text thesis → strong LLM extracts claims + assumptions, each mapped to a check from a fixed catalog: `metric_threshold {series, op, value}`, `price_vs_level {asset, op, level}`, `funding_sign {asset, sign}`, `oi_change {asset, window_h, op, pct, price_dir?}`, `event_exists {query, since_h}`, `price_held {asset, op, level, window_h}`, `vs_btc {asset, window_h, op, pct}`, `funding_z {asset, lookback_h, op, z}`, `liquidations {asset, side, window_h, op, usd}`, `unknown` (fields and data sources: docs/THESIS.md § ThesisCheck kinds). Code evaluates each → `supported | contradicted | unknown` with source + ts. Output also: invalidation levels/conditions and "what has to be true for this to be wrong". Saved in `intel_theses`; re-checked automatically when a brief flags a change on one of its assets (and on demand).
17. **NL queries (module 6).** LLM (strong) → screener DSL (zod, `src/shared/intel.ts`) over the snapshot store (+ `funding`, `candles`, `observations`). Code compiles the DSL to parameterized SQL. The DSL is shown and editable (JSON), the SQL is shown read-only. Runs inside `begin read only` with `statement_timeout` 5 s, `LIMIT ≤ 500`, range ≤ 90 days; uses a second `postgres()` client on `DATABASE_URL_READONLY` when set. No raw-SQL editing.
18. **Order copilot (module 7).** NL → order intent (strong, zod): asset, side, leverage, size (USD notional or % of book), entry (market | limit px), stop (`price | pct | prev_day_low | prev_day_high | atr_mult`), optional target. Code resolves the stop from candles, computes size, liquidation price (HL: maintenance margin = 1 / (2 · maxLeverage)), risk in % of book. Execution goes to the **Desk venue only** (paper by default, HL testnet when configured; mainnet currently refused in code). The governor is refactored, not bypassed: a pure `evaluateRisk(order, ctx)` is extracted from `evaluateOpen` (coin, side, stop, target?, riskPct, entryLimit), `evaluateOpen` = its confidence checks + `evaluateRisk` (existing governor tests unchanged), and `DeskService.submitOperatorOrder()` always goes preview → explicit confirm → execute, independent of approval mode, recorded with `decidedBy: "operator:copilot"`. Target optional for operator orders (R:R check skipped, warned). The preview shows the governor verdict, its clip and warnings.
19. **Doc/contract watcher (module 8).** `intel_watches(kind: url | evm_contract | evm_wallet, target, chain, asset, label, last_hash, last_snapshot, checked_at, error)` and `intel_watch_changes`. Code detects change: `url` → fetch, strip tags, hash, line diff (`// ponytail:` JS-rendered/bot-blocked pages fail visibly); `evm_contract` → `eth_getCode` hash + EIP-1967 implementation and admin slots; `evm_wallet` → balance + nonce. Public RPC per chain in config (`INTEL_RPC_<CHAIN>` override). On change the LLM (cheap) summarizes what changed and why it matters (claim-tagged), and the change is routed through the mapper (graph walk from `watch.asset`) so only exposed assets alert. Runs from `POST /api/cron/intel/watch`.

### I1. Code layout

```
src/shared/intel.ts               zod schemas + API types for every intel endpoint (the contract both sides import)
src/server/intel/
  store.ts                        IntelStore interface + PgIntelStore + MemoryIntelStore (DeskStore pattern)
  positions.ts                    three-source unification
  snapshot.ts                     build snapshot rows (ctxs + l2Book) — called from collect
  normalize.ts  diff.ts           pure z-scores, materiality, ranking
  llm.ts  claims.ts               completeStructured, cache, trace, daily cap; claim validator
  graph.ts  graph-seed.ts         walk (pure), seed edges, LLM refresh
  cluster.ts  calendar.ts         pure clustering; static macro dates
  ingest/{rss,governance,websearch,x,telegram}.ts
  mapper.ts  pricedIn.ts  catalysts.ts  terminal.ts
  journal.ts  thesis.ts  screener.ts  copilot.ts  docwatch.ts
  notify.ts                       Telegram via the Desk notifier (createNotifier)
src/server/routes/intel.ts        createIntelRoutes(deps) → /api/intel/*
src/server/routes/cron.ts         + /cron/intel/{ingest,brief,graph,watch} (lease + budget each)
db/migrations/007_intel.sql
src/ui/pages/terminal/*           Terminal, Asset, Journal, Theses, Query, Order, Watch
src/ui/components/intel/*         panels and cards
src/ui/lib/intel.ts               typed client
```

### I2. API

All under `/api/intel`, session-cookie auth (GET also accepts the `LAB_API_TOKEN` bearer via `READ_PATH`, so the routine can read).

- `GET /positions` → `{positions: ExposurePosition[], sources, totalNotionalUsd}`; `POST /positions`, `PUT /positions/:id`, `DELETE /positions/:id` (manual only; 400 on others).
- `GET /watchlist`, `PUT /watchlist` `{items: [{asset, tags}]}`.
- `POST /brief` → `Brief {id, createdAt, since, items: DiffItem[], alerts, catalysts, lines: Claim[], silent, trace?}`; `GET /brief/latest`; `GET /reviews?limit`.
- `GET /alerts?since&kind`, `POST /alerts/:id/feedback` `{vote: 1|-1}`; `GET /feedback/report/latest`.
- `GET /events?since&type`, `GET /catalysts?days=14`, `POST /catalysts` (manual), `DELETE /catalysts/:id` (manual only).
- `GET /graph?asset` → edges touching an asset + 2-hop paths to held/watched; `POST /graph/edges` (user edge), `DELETE /graph/edges` (user only).
- `GET /journal?days=30` → `{trades, stats: TagStats[], sources}`; `PUT /journal/:tradeId/note`; `POST /journal/tag` (tags untagged trades); `GET /journal/report/latest`, `POST /journal/report`.
- `GET /theses`, `POST /theses` `{text}` → extracted + checked; `POST /theses/:id/check`; `DELETE /theses/:id`.
- `POST /query/parse` `{question}` → `{dsl, sql, params}`; `POST /query/run` `{dsl}` → `{sql, columns, rows, ms}`.
- `POST /order/preview` `{text}` | `{intent}` → `{intent, resolved: {stopPx, entryPx, size, notionalUsd, liqPx, riskPct, riskUsd}, verdict, warnings}`; `POST /order/confirm` `{intent, previewHash}` → executes on the Desk venue (409 when the preview is stale: marks moved > 0.5% or > 60 s).
- `GET /watches`, `POST /watches`, `DELETE /watches/:id`, `GET /watches/:id/changes`, `POST /watches/:id/check`.
- Cron (x-cron-token): `POST /cron/intel/ingest` (sources + mapper + catalyst alerts, every 15 min after collect), `POST /cron/intel/brief` (every `INTEL_BRIEF_HOURS`, default 6), `POST /cron/intel/graph` (daily), `POST /cron/intel/watch` (hourly). All leased, budgeted (≤ 200 s), and gated in the workflow by repo var `INTEL_ENABLED`.

### I3. Done

- `bun test` green, with fixture tests for every pure module (normalize, diff/materiality, claims, graph walk, cluster, rss/governance parsers, calendar, pricedIn, journal round trips + stats, thesis check evaluation, screener compile incl. injection/limits, copilot stop/liq/size resolution, docwatch change detection), `completeStructured` against a scripted provider (tool path, JSON-block fallback, retry, fail closed, cache hit, daily cap), the governor refactor (existing tests unchanged + `evaluateRisk` cases), `submitOperatorOrder` (never executes without confirm, mainnet refused), and route tests through `createIntelRoutes` with a MemoryIntelStore.
- `bun run typecheck`, `bun run build`, `bun run check:api` green.
- `/terminal` renders with every panel showing a named state (skeleton / empty / offline / error) when the DB or LLM is absent; with a DB and a provider configured, opening it produces a brief (or "nothing cleared the threshold"), manual positions can be added, and the other routes of the family render.

### I4. Out of scope (Intel v1)

Embeddings; feedback auto-tuning; mainnet orders; any order without an operator confirm click; raw-SQL editing; spot balances from the watched address; JS-rendered doc pages.

## Flow — quant gaps of "Flow + Scout" (phase 6)

Source brief: "Flow + Scout: Spec" (2026-10-14). Intel (phase 5) already covers most of it: snapshots, review log, exposure graph, news mapper, claim tags, Telegram push, feedback, the Terminal. This phase adds only the missing pieces. § Intel I0 stays binding; where this section adds to it, this section wins. Phase 7 (§ Scout) adds research and the scorer gaps on top.

### F0. Decisions (pinned)

1. **Flow collector.** New long table `intel_flow(asset, venue, metric, value, ts)`, pk `(asset, venue, metric, ts)`, migration `009_flow.sql`, behind `IntelStore`. Written inside `POST /api/cron/collect` beside the snapshot, for the coin set defined below. Rows are non-HL venues (or `agg` for a Coinalyze aggregate, which may include HL — labelled "provider aggregate" in the UI) only; volume and liquidation metrics are **per 15-min interval** values, never rolling 24 h; HL OI/funding stay in `intel_snapshots` and are never duplicated here. Metrics: `oi_usd`, `funding`, `long_short_ratio`, `liq_long_usd`, `liq_short_usd`, `perp_volume_usd`, `perp_buy_volume_usd`, `spot_volume_usd`. Source (F0.1a, from `docs/research/flow-sources.md`): **Coinalyze only**, behind `COINALYZE_API_KEY` (free, 40 calls/min). Perp metrics use the aggregated symbol (`<COIN>USDT_PERP.A`, venue `agg`); spot volume uses the aggregated spot symbol when `/spot-markets` lists one, else the spot symbol of the first exchange in a fixed liquidity ranking that lists the coin (venue = that exchange code). `/spot-markets` carries no volume, so the ranking is static (ponytail note in `coinalyze.ts`); the symbol map is resolved once from `/future-markets` + `/spot-markets` and cached in memory per invocation. Interval `15min`, `from` = the last stored ts per (asset, metric) or 24 h back. Endpoints: `open-interest-history` (`c`), `funding-rate-history` (`c`), `liquidation-history` (`l`, `s`), `long-short-ratio-history` (`r`), `ohlcv-history` (`v`, `bv`). Coins = held ∪ watched, capped at `INTEL_FLOW_MAX_COINS` (default 8, by notional then watch order); multi-symbol calls (≤ 20 symbols each), paced under the rate limit, ≤ 60 s budget inside collect. No key → `flow: {ok: false, error: "no_source"}`. Binance/Bybit direct APIs are not used (US-blocked from Vercel `iad1`). A source that fails or has no key records a `collector_runs` row (`intel:flow:<venue>`) and is skipped, never fatal. 90-day retention, same as snapshots. Exchange inflows are **out of scope**: no free source.
2. **Fixed windows** (`src/server/intel/windows.ts`, pure). For each snapshot metric and each flow metric, Δ over 1 h, 6 h and 24 h, plus z = Δ against the trailing 30-day distribution of **non-overlapping** Δs of the same window length (stride = window length, so samples are independent). σ is robust (MAD × 1.4826) with a per-metric floor (funding: 1e-6/h, so hourly-stepped funding cannot explode z). OI is the exception: its Δ is taken on contracts, whose history can be flat for hours on a quiet coin, so when the history's σ does not clear the floor (0.01 %) the OI z is `null` (unknown), never the move divided by the floor. A window endpoint counts if a sample exists within ±20 min of the grid point. Lookback 30 days for 1 h/6 h (min 48 / 20 samples), 90 days for 24 h (min 30); below → `z = null`, and detectors that need that z report `degraded` (expected for the first ~14 days of flow data). These run alongside the I0.4 last-review baseline and don't replace it.
3. **Regime flips and threshold crossings** (same module, pure). Flips: funding sign change, basis sign change (inversion), OI up while price down over the window (both |z| ≥ 1; OI is the change in contracts, see below). Crossings come from env `INTEL_THRESHOLDS`, a comma list of `metric>value` or `metric<value`; the default is `funding>0.0000625`, which is 0.05%/8 h expressed hourly. A flip or crossing is an event, emitted only on the transition, not while the state holds.
4. **Flow detectors** (`src/server/intel/flows.ts`, pure, deterministic). Each takes window results plus snapshots and flow rows and emits `{detector, asset, window, numbers: Record<string, number>, ts}`. **Every OI change is the change in contracts**, not in the stored USD notional: `oi_usd` = contracts × price, so on the notional a price move with flat positioning reads as an OI move of the same sign (a 9% drop with nobody closing read "OI −9%"). `windows.changePoints` divides each stored `oi_usd` sample by the price of the same snapshot (`oiContracts`, the helper the scanner features share) before the window Δ and z are taken; a sample without a price leaves the window unknown (null), never the USD change. This covers the detectors' OI legs, `oi_up_price_down` and the heatmap's `oi_usd` cells (all windows, `review` included); the `oi_usd` level stays USD. The thresholds below were set against the USD measure and are not yet recalibrated:
   - `crowded_long` / `crowded_short`: funding level |z| ≥ 2 with its sign, OI 24 h z ≥ 1, price 24 h |z| < 1.
   - `negative_funding_oi_build`: funding < 0, OI 24 h z ≥ 1, price 24 h z ≥ −0.5 (shorts adding into a price that is not falling; a precondition for a squeeze, not a squeeze).
   - `deleveraging`: OI 6 h Δ ≤ −`INTEL_DELEV_OI_PCT` (default 8%) and liquidations 6 h z ≥ 2. Without liquidation data it is reported as `degraded`, never as a false negative.
   - `spot_led` / `perp_led`: price 6 h |z| ≥ 2; gap `g = z6h(spot_volume_usd) − z6h(perp_volume_usd)`; `g ≥ 1` → spot_led, `g ≤ −1` → perp_led. No spot data → skipped.
   - `liquidity_thinning`: depth ±2% (bid + ask) below its 30-day 10th percentile; score = 1 + (p10 − depth)/p10 × 4 (same 30-day baseline as the trigger).
   - Exchange inflow spike: not built (F0.1).
   Detector score = max |z| among its triggering conditions (liquidity_thinning: the depth z). Hits become `intel_events` with `kind: "data"`, `tag: "observed"`, source = the actual provider of the data used (`{label: "snapshot"}` for HL-only detectors, `{label: "<venue>"}` otherwise) + ts, Detector materiality = score × exposure_weight × stop_proximity, ranked in its own list (no `INTEL_MIN_Z` gate — the detector's own conditions are the gate) and merged into the brief like batched alerts; push to Telegram when ≥ `INTEL_PUSH_MATERIALITY`. One event per (detector, asset) until its conditions clear. Thresholds are starting values, env-tunable; calibration comes from feedback (I0.12).
5. **Number validator** (`src/server/intel/numbers.ts`, pure). It applies to every LLM line before display or sending: brief narration, mapper impact lines, journal, thesis and docwatch summaries. It extracts each numeric token, normalising `%`, `$`, `K/M/B`, signs, thousands separators and `bps`. Code precomputes every derived value the LLM may cite (percent changes, distances, ratios) into the payload, rounded, in display units (funding as %/8 h, spread in bps); the prompt says to reuse them, never compute. Numbers inside payload text fields (titles, diffs, thesis text) count as payload numbers. Tokens inside identifiers (L2, ATR14, EIP-1967, BTC2) and window labels (1h/6h/24h/7d) are exempt. A line passes only if every number matches a number in the call's input payload within rounding: relative 0.5%, or one unit of the last printed decimal. Exempt: dates, times, ordinals ≤ 31 inside a date phrase, and the 1/2/5 list markers. A failing line is dropped like an untagged claim and counted in the trace as `numbersRejected`. Same layer: a line with a buy/sell/enter/exit **imperative** (not nouns like "sell-off", "exit liquidity") or a price target ("target", "TP", "will reach") is dropped and counted as `adviceRejected`. Zero hallucinated numbers is enforced by code, not by the prompt.
6. **Telegram.** On the existing Desk bot: Vercel uses the existing webhook route (`routes/desk.ts`), the desk worker's polling stays as the fallback when no webhook secret is set; both call `handleTelegramUpdate`, which already handles callbacks and the chat-id check (`desk/telegram.ts:42–63`). Intel deps (store + brief builder) are injected at both call sites; the existing callback branch gains an `fb` verb; `sendIntel` takes `actions` built from the stored alert id (the Desk notifier already renders `Alert.actions` as an inline keyboard), so alerts are stored before they are sent:
   - `/digest` builds the same brief as `POST /api/intel/brief`, replies with its lines plus the `/terminal?review=1` link, and logs a review with `via: "telegram_digest"` (zod enum in `src/shared/intel.ts` + an ALTER of the `intel_reviews` CHECK in `009_flow.sql`). Narration is bounded (≤ 20 s); on timeout or cap the reply carries the ranked raw-number items.
   - Every Intel alert message carries inline 👍/👎 buttons (`callback_data: "fb:<alertId>:1|-1"`). The callback writes the same feedback as `POST /api/intel/alerts/:id/feedback`, answers the callback, and edits the buttons to show the vote.
   - Only the configured chat id is accepted.
7. **Spend cap in dollars.** `INTEL_LLM_DAILY_USD` (default 2.00) is computed from stored usage × a per-model price table in `llm.ts`. Unknown model → priced at the strongest tier's rate. It is checked alongside the existing call cap; whichever trips first wins. Over cap → fail closed exactly as today. Alerts and the brief still go out with raw numbers and no prose, and show "LLM cap reached ($x.xx / $y.yy)".
8. **UI (Terminal family).** Binding layout in docs/design/terminal.md § Flow.
   - **Heatmap** panel on `/terminal`: rows are held ∪ watched assets, columns are metrics, with a window switch (since review / 1 h / 6 h / 24 h). Each cell is a signed z, with null shown as empty. A cell click opens the asset page.
   - **Detector chips** on the Terminal.
   - **Asset page** `/asset/:coin`: snapshot and flow time series with event markers (detector hits, flips, news alerts, catalysts) and the asset's exposure graph (edges plus 2-hop paths to held/watched, typed and weighted).
   - Every panel has the named states (skeleton / empty / offline / error).

### F1. API delta

- `GET /api/intel/heatmap?window=review|1h|6h|24h` → `{rows: {asset, held, materiality}[]` (sorted by materiality), `metrics` (fixed order: price, oi_usd (Δ and z of OI in contracts, F0.4), funding, basis, premium, vol24h, depth_2 (bid+ask), spread_bps, long_short_ratio, liq_usd (long+short), perp_volume_usd, spot_volume_usd), `cells: {asset, metric, z|null, delta|null}[]`, `flags: FlowFlag[]`, `flow: {ok, error?}` (`error: "no_source"` vs per-cell null = too few samples), `asOf}`. `FlowFlag = {id, asset, kind: detector|flip|crossing, name, window, numbers: Record<string, number>, score, degraded: boolean, ts}`.
- `GET /api/intel/asset/:coin?days=7` → `{snapshots, flow, events: AssetEvent[], catalysts, graph: {edges, paths}}`, where `AssetEvent = {ts, kind: flow|alert|catalyst, title, tag: observed|hypothesis, numbers?, claim?: Claim, url?}` (flow = a FlowFlag, alert carries its Claim).
- `GET /api/intel/flows?since` → detector/flip/crossing events.
- Types live in `src/shared/intel.ts`, and the route tests go through `createIntelRoutes`.

### F2. Done

- Fixture tests for `windows`, `flows` (every detector: fires, quiet, degraded), `numbers` (accept/reject table including advice language), the flow collector parsers, the dollar cap, the Telegram callback and `/digest` handlers, and the new routes.
- `bun test`, `bun run typecheck`, `bun run build`, `bun run check:api` green; the existing tests are unchanged.
- `/terminal` shows the heatmap and detector chips. `/asset/:coin` renders timeline and graph. Every new panel has named states without a DB.

### F3. Out of scope (Flow)

Exchange inflow detector; on-chain flows/TVL; feedback auto-tuning (I0.12 stands); a new venue for orders. (Research mode moved in by phase 7 below.)

## Scout — research on the Terminal (phase 7)

Source: the same "Flow + Scout" brief, § 4.3 and § 3.4. The operator asked (2026-10-14) for the whole brief to live on the Terminal. Phase 6 left research on the Desk; this phase brings it to `/terminal` and closes the scorer gaps. § Intel and § Flow stay binding; this section wins where it adds to them.

### S0. Decisions (pinned)

1. **Research contract** (`src/shared/intel.ts`). `ResearchResult = {id, trigger, asset: string|null, question, status, explanation, evidence: {claim, url, ts: string|null, type: "observed"|"hypothesis"}[], confidence: "low"|"medium"|"high", openQuestions: string[], searches, costUsd, model, createdAt}`. `trigger` is `"manual"` or `"flag"` (a FlowFlag id in `flagId`). `status` is `running | found | no_cause | capped | failed`. `no_cause` is a valid answer, and its explanation is exactly "No public cause found." followed by what was checked. `observed` evidence needs an `HttpsUrlSchema` url. `hypothesis` evidence may omit the url and is never phrased as fact.
2. **Engine** (`src/server/intel/research.ts`). One `completeStructured` call on the large tier with `webSearch: true`. Budget: at most 8 web searches, passed per call as `maxUses` through the step options (not the shared provider default). No page-fetch tool is added: hosted search excerpts are the only fetched text, which keeps the SSRF surface closed. The brief's "4 fetches" is dropped on purpose. Deadline: `RESEARCH_DEADLINE_MS` = 45 s, kept under the function's max duration. Input payload: the asset's latest snapshot numbers, the flag's `numbers` when the trigger is a flag, the held or watched exposure, and news-cluster headlines for the asset from the last 24 h, so the model doesn't re-find known news. Fetched text is wrapped with `untrusted()`. Validation runs the § F0.5 validator on `explanation` and every claim. **Provenance is checked in code.** The provider surfaces the URLs and excerpts of its search results (`web_search_tool_result`). An `observed` claim survives only if its url is one of those URLs and each of its numbers appears in that result's excerpt. Otherwise it is downgraded to `hypothesis` (url kept only if seen). A provider that exposes no results downgrades every claim. Anthropic returns result bodies encrypted, so the only readable excerpt for a URL is the `cited_text` of citations pointing at it. The prompt asks the model to state its evidence in cited prose before it calls `emit`. An `observed` claim needs at least one citation for its url, ≥ 50 % of its content words present in that cited text, and each of its numbers printed in it at the same value, sign and unit. Anything less becomes `hypothesis`. Search results can't be wrapped with `untrusted()` (they are provider tool results), so the system prompt states that they are untrusted data. `found` needs at least one surviving `observed` claim. With only hypotheses left, the status is `no_cause` and the hypotheses are kept as evidence. The 8-search budget covers the whole run, retries included. Every provider call records its usage, search fees included, against the § F0.7 cap whether it succeeds or fails. Numbers in `explanation` must match the payload or a surviving observed claim. Advice language is dropped. If every claim is dropped, the status is `no_cause`. If the provider has no web search, the result is `failed` with "provider has no web search", the same pattern as the graph refresh. It respects the § F0.7 dollar cap: over cap → `capped`, with no LLM call.
3. **Triggers.**
   - **Manual:** `POST /api/intel/research {question, asset?}` (authed). It is synchronous within the deadline and allows one in flight, using a `running` row in `intel_research` that goes stale after deadline + 15 s, not a process-local flag (409 otherwise), and `INTEL_RESEARCH_DAILY` (default 10) per UTC day applies (429 after).
   - **Automatic:** inside `POST /cron/intel/ingest`, as its own last stage, started only when the remaining budget is > `RESEARCH_DEADLINE_MS`. It runs for FlowFlags whose materiality is ≥ the alert threshold and that have no news alert on the same asset in the last 6 h, highest first. At most `INTEL_RESEARCH_AUTO_DAILY` (default 3) per UTC day, deduplicated by flag id, inside the route's existing time budget.
   - Telegram `/ask` is unchanged (Desk).
4. **Storage.** Table `intel_research` (migration `010_research.sql`) behind `IntelStore` (Pg and Memory, parity-tested), with 90-day retention. Methods: `insertResearch`, `listResearch({asset?, since?, limit})`, `researchCountSince(since, trigger?)`, `researchForFlag(flagId)`.
5. **Thresholds.** Two env thresholds on one materiality scale:
   - `INTEL_PUSH_MATERIALITY` (existing, 0.35) is the alert threshold: Telegram push, plus eligibility for automatic research.
   - `INTEL_DIGEST_MATERIALITY` (new, default 0.10) is the digest threshold. Items below it are logged but not shown in the What-changed digest or `/digest`.
6. **Confluence.** There is one seam, `materiality(parts, k)` in `diff.ts`, which returns `surprise × exposure × proximity × confluence(k)`, where `confluence(k) = min(1.5, 1 + 0.25 × (k − 1))`. The four inline formulas (diff, flowEvents, mapper, catalysts) call it. `k` counts the distinct signal sources on the asset within the window: snapshot z moves, flow detectors, flips/crossings, and news alerts. **The item's own source is excluded**, so a flag never boosts itself. `k` is computed before alerts are routed, because routing reads materiality at insert time. The factor is exposed on the item (`confluence: number`) so the UI can show it.
7. **Graph diff-review.** A graph refresh never deletes edges for an asset whose rebuild failed or returned nothing. Each refresh records a diff per asset (`added`, `removed`, `changed`, `refused`) in its summary and in `collector_runs`. `refreshGraph` already never deletes, so the only new behaviour is this: edges that a successful rebuild no longer proposes are removed, unless they are `seed` or `manual` (a set diff plus one store delete method).
8. **UI** (binding layout in docs/design/terminal.md § 16):
   - **Research panel** on `/terminal`: an ask box (question + optional asset) and the latest results, newest first, with status, explanation, evidence rows tagged OBS/HYP with link and ts, confidence and open questions.
   - **Detector chips:** a "research" action when a flag has no result yet, or "see research" when it does.
   - **`/asset/:coin`:** research results join the timeline as events.
   - **Digest items** show their confluence factor when it is > 1.
   - Every new panel has the named states.
9. **Cleanup.** The UI client functions `intel.events` and `intel.flows` have no callers and are removed. Their server routes stay because they are tested.

### S1. API delta

- `POST /api/intel/research {question: string(3..500), asset?: string, flagId?: string}` → `ResearchResult`. A chip-started run keeps `trigger: "manual"` (it counts toward `INTEL_RESEARCH_DAILY`) and stores `flagId`, so `researchForFlag` finds it whatever the trigger. Errors: 409 when a run is in flight, 429 when the daily limit is reached. Over the dollar cap it returns 200 with `status: "capped"`.
- `GET /api/intel/research?asset&limit=20` → `{items: ResearchResult[], usedToday, limit}`.
- `FlowFlag` gains `researchId: string|null`, joined at read time through `researchForFlag`. The stored flag JSON is never mutated. `AssetEvent.kind` gains `research`, and such events carry `research: ResearchResult`.

### S2. Done

- Fixture tests:
  - `research.ts`: found, no_cause, capped, no web search, an invented URL downgraded to hypothesis, a number missing from its excerpt downgraded, a number in the explanation that is in neither the payload nor the evidence dropped, an advice line dropped, and the `running` lock going stale.
  - `confluence`.
  - The threshold split.
  - Graph diff-review: a failed rebuild keeps edges.
  - Routes: 409, 429 and capped.
  - Store parity.
- `bun test` (including the pre-existing `analyst.test.ts` default-provider failure, fixed), `bun run typecheck`, `bun run build` and `bun run check:api` are green.
- `/terminal` shows the Research panel, and every state renders without a DB.

## Platform — always-on scanner and cockpit (phase 8)

Phase 1 of the Trading Intelligence Platform spec (2026-10-15). Code scans the whole Hyperliquid perp universe every minute, ranks opportunities, maps real liquidation levels from crawled trader positions, and records every idea and its outcome in an append-only ledger. The cockpit (`/feed`, the TRADE tab FEED; the app lands on the queue `/queue`, the Research board is `/board`) shows what to act on now. Paper and testnet only.

**Tick over HTTP (2026-11-11).** Without an always-on server, a database-side timer calls `POST /api/cron/platform-tick` every 10–15 minutes (`src/server/platform/tick.ts`, shared with `bun run platform:tick`). Each call builds a fresh scanner whose ring is seeded from stored `scan_snapshots` (+ `intel_snapshots`) and writes one snapshot row per live coin, so ticks 15 minutes apart give the features their 96 points a day with no gap over 20 minutes (checked in `tick.test.ts`). Scanner, outcomes and prune run under the `_platform` lease and a 200 s budget; the novelty pass (~14 minutes) is left to its own job, `POST /api/cron/novelty` (§ API surface), which runs the always-on loop's code under a deadline and resumes from progress stored in `sync_state`. The push budget (`NOVELTY.runBudget`, 3) is per pass (one newly closed day), however many calls or restarts the pass takes.

### P0. Decisions (pinned)

1. **One Railway service.** `scripts/server.ts` runs `Bun.serve` on `$PORT`: `/api/*` goes to the existing Hono `app.fetch`, everything else serves `dist/` with SPA fallback to `index.html`. Same origin, so the session cookie is unchanged. The same process starts the worker loops (P0.4). Built from a `Dockerfile` (`oven/bun`), because Railpack does not detect Bun. Region: `asia-southeast1` (closest Railway region to Hyperliquid's API; HL's hosting location is believed to be Tokyo, unverified).
2. **Cron stays for cron-shaped work.** GitHub Actions keeps `collect`, `lab`, and `intel/{ingest,brief,graph,watch}` on `*/15`, with `APP_URL` pointing at the Railway origin. The `desk` job is disabled (`vars.DESK_ENABLED=false`) because the desk tick and the Telegram long-poll move into the worker. `api/index.ts` stays exported and working; `vercel.json` stays until the operator decommissions Vercel.
3. **No Redis, no TimescaleDB in this phase** (deliberate divergence from the platform spec). One process means one consumer: an in-process `publish(topic, payload)` bus (`src/server/platform/bus.ts`, a typed `EventEmitter` wrapper) carries events between loops, and Postgres rows are the durable record. A row is written before its event is published. Redis can sit behind the same interface when a second consumer exists.
4. **Worker loops**, each isolated (its own try/catch, its own heartbeat, a crash in one never stops the others or the API):
   - `ws`: one server-side HL WebSocket. Subscribes `allMids` and `trades` for every listed perp. Keeps a live mid per coin with its receive time. Feeds trader addresses (`trades[].users`) into the address book in batches.
   - `scanner`: every `PLATFORM_SCAN_INTERVAL_SEC` (60). One `metaAndAssetCtxs` call, features per asset, ranking, opportunity upsert, costs for the top `PLATFORM_COST_TOP_N` (25) via `l2Book`.
   - `crawler`: polls `clearinghouseState` for the highest-priority addresses within its weight budget (P0.6).
   - `liqmap`: every 15 min, stores a bucketed liquidation snapshot for the top `PLATFORM_LIQMAP_COINS` (30) coins by OI.
   - `stopmap`: every 15 min, the crawled wallets holding a position in a top `PLATFORM_LIQMAP_COINS` coin (largest notional first, at most `PLATFORM_STOPMAP_WALLETS`, 100) are asked for `frontendOpenOrders` (weight 20) under the loop's own `PLATFORM_STOPMAP_WEIGHT_PER_MIN` (150) share of the guard. Reduce-only stops (`orderType` "Stop …", or a position stop-loss sized at the wallet's position) go on the liqmap grid, sell stops below mark (closing longs) apart from buy stops above it, one `stopmap_snapshots` row per coin (030). Only crawled wallets' stops: read with the liqmap's coverage ratio.
   - `sweep`: at each 4h close (+60 s), the top `PLATFORM_LIQMAP_COINS` coins' last 4h bar (and 1d bar at 00:00 UTC) are read for a sweep of a liquidity level (`routine/liquidity.ts`); a reclaimed sweep whose cleared liquidation notional, read from the liqmap snapshot before the bar, reaches the `liquidity_sweep` tripwire limit is pushed at info level with facts only (level, depth in ATR, cleared liquidations and stops, coverage, OI over the bar). For a push it also reads `l2Book` at the `nSigFigs` whose 20 levels a side span about ±2 ATR and names any level of at least 3× the median within 0.25 ATR of the swept level (`platform/bookDepth.ts`): context only, never a condition, since a wall is a snapshot and can be pulled. Deduped per coin, level and bar; one per coin per 4h.
   - `outcomes`: every minute, marks opportunities to market at each horizon that has come due.
   - `alerts`: every 10 s, Telegram/ntfy alerts for `ready` opportunities and WS silence (P0.15, P0.16).
   - `novelty` (hourly) and `reconcile` (stuck approvals, open→closed): both need Postgres.
   - `desk` and `telegram`: the two loops from `scripts/desk-worker.ts`, moved here unchanged.
   - `prune`: hourly, deletes liquidation snapshots and position changes older than `PLATFORM_RETENTION_DAYS` (14) and `scan_snapshots` older than `PLATFORM_SCAN_RETENTION_DAYS` (30; the only stored intraday OI, kept for the setup replay). Never touches the ledger.
   `WORKER_LOOPS` (default `all`; `off`, or a comma list) selects loops, so the server can also run API-only.
5. **One HL weight budget.** All HL REST calls already go through `hlInfo` and its weight guard; that guard is now process-wide and shared by cron-triggered jobs, the scanner and the crawler. The crawler takes at most `PLATFORM_CRAWL_WEIGHT_PER_MIN` (800, i.e. 400 polls/min) and backs off first when the guard is near its limit.
6. **Crawler priority** (pure function, tested): `priority = notional × proximity × staleness`, where `notional` is the account's last known total position value, `proximity` rises as any position's `|mark − liquidationPx| / mark` falls (capped so a 1% distance outranks a 30% one), and `staleness` is seconds since the last poll. Every address with open positions is polled at least every `PLATFORM_CRAWL_MAX_AGE_MIN` (30). Addresses with no positions drop to an hourly tier and return to the fast tier when they trade again. Unpolled new addresses go first.
7. **Positions model.** `hl_positions` holds the latest row per `(address, coin)` (upsert). `hl_position_changes` appends only when a position opens, closes, or moves `szi` or `liquidationPx` by more than 1%. The live heatmap aggregates `hl_positions` on read into price buckets (10 s in-memory cache); history comes from the 15-min `liqmap_snapshots`.
8. **Coverage is shown, never hidden.** Liquidation data covers only addresses seen trading. Every liqmap response carries coverage per coin as `trackedNotional / (2 × openInterestNotional)`, because HL open interest counts one side while tracked notional sums longs and shorts, the number of addresses, and the age distribution of their last polls. The UI shows that coverage figure next to the map.
9. **Features (per asset per scan, pure).** Each is a z-score against the asset's own history (reusing `intel/normalize.ts` and `intel/windows.ts`) unless noted: 15 m return; price acceleration (15 m return minus a quarter of the 60 m return); 1 h OI change (`oiChg1hZ`, `oiChg1hPct`: of OI in contracts, each ring point's `oiUsd / mark`, so a price move with flat positioning is no OI move; `oiChg1hZ` is `null` when that history does not vary, see F0.2; `inputs.oiUsd` and liquidation pressure keep the USD level); OI-vs-price quadrant (`classifyRegime` on the 1 h change with volatility-relative cuts instead of the desk's fixed 1.5 % / 3 %: price is non-flat at |1 h return| ≥ 1 σ (`ACTIVE_Z` × `sigma1h`), OI moves at |`oiChg1hZ`| ≥ 1; `range` while `sigma1h` is unknown or zero; a label, and the regime class of the score's confluence, `score-v3` (v3: the OI leg reads contracts; v2 read the USD notional); ledger stats grouped by regime count only rows of the current score version); funding z (`fundingZ24h`, robust level z of the latest funding against the 24 h ring) and funding percentile (`fundingPctile24h`, share of the 24 h ring at or below it, null under 48 points), both intraday: the slow counterpart is novelty's `funding_z90` (the day's funding against the previous 90 days, `platform/novelty.ts`), which the scanner does not read; 1 h notional volume vs the 24 h hourly mean; realized-vol expansion (1 h over 24 h); liquidation pressure (tracked liquidation notional within ±2% of mark divided by OI, from the positions table); spread and depth from `l2Book` for the costed top N. Each asset also gets a `liquidityTier` 1–3 from universe terciles of 24 h notional volume. Feature thresholds are set per tier. History for the z-scores is an in-memory 1-minute ring (24 h) rebuilt at boot from `scan_snapshots`, which persists one row per asset every 5 minutes.
10. **Score and edge stay separate.** `score` is `intel/diff.ts` materiality and confluence over the feature set; the feed is sorted by it. `netEdgeBps` exists only for `tradeType: "directional"` (the only type with a cost model this phase) and equals `grossEdgeBps − 2 × takerFeeBps − slippageBps − fundingBps`. Slippage comes from walking the live `l2Book` at the planned size, and funding is charged over `holdingHours`. `grossEdgeBps` is the stop-to-target distance from the setup and carries `edgeBasis: "unvalidated"` until the ledger has at least `PLATFORM_EDGE_MIN_N` (30) independent clusters (P0.14) of resolved outcomes for that setup kind. After that it uses the ledger's mean net return for the kind, over outcomes scored under the current score version only (the same rows every quoted ledger record counts, so a new version resets the edge basis with the evidence). The UI never multiplies score by edge, and shows "costs exceed edge" when `netEdgeBps < 0`. `absorbableUsd` is 10% of book depth within 0.5% of mid (spec R6, shown, not enforced).
11. **Opportunity status machine** (pure transition function, tested; illegal transitions throw): `new → investigating | calculated`, `investigating → calculated`, `calculated → ready`, `ready → approved | rejected | expired`, `approved → open | rejected`, `open → closed`. `investigating` happens only when the operator asks for deeper research or `score ≥ PLATFORM_RESEARCH_SCORE` and the existing research budget allows it. That reuses `intel/research.ts` unchanged. `approved` and `rejected` come **only** from an operator click, never from code or an LLM (Intel I4). `ready` expires after `PLATFORM_READY_TTL_MIN` (60) without a decision. Snooze is a `snoozedUntil` field, not a state. Dedupe: one live opportunity per `(coin, direction, setupKind)`; a rescan updates its inputs and score instead of creating a second one.
    - **Gate amendment (2026-10-16), terminal status `failed`.** `approved → failed` is set by `system` only, when placement is blocked or errors after approval. Its status entry carries `ref` (the proposal id) and the reason, and there is no decision entry. `rejected` is reachable only from `ready`, by an operator click.
    - **Stuck approvals.** A row still `approved` after 2 minutes is reconciled against its desk proposal and moved to `open` or `failed`.
    - **Cooldown.** After a key's idea is rejected, expired, failed or closed, no new idea is created for that key for `PLATFORM_COOLDOWN_MIN` (240) minutes.
12. **Append-only decision ledger.** `ledger_entries` (insert-only, enforced by a Postgres trigger that raises on `UPDATE` and `DELETE`) is the source of truth; `opportunities` is a projection. Entry kinds:
    - `created`: the feature vector, raw inputs, market snapshot, score and score version.
    - `status`: from, to, actor.
    - `costs`: the fee, slippage and funding breakdown.
    - `research`: the research id, model, prompt version and source URLs.
    - `decision`: approve or reject, reason, operator.
    - `outcome`: horizon, entry price, horizon price, gross and net return; on the longest horizon also `trade` (P0.13). Or `{horizon, ungraded}` for a horizon that was given up on.
    Recomputing the score from a `created` entry's stored inputs must reproduce the stored score exactly. That is the replay and determinism guarantee (spec M1.7, M1.8).
13. **Outcomes for every idea.** Horizons are `PLATFORM_OUTCOME_HORIZONS` (`1h,4h,24h,72h`). The entry price is the mark at creation for ideas that were never filled, and the paper fill price for opened ones. Net return is `direction × (horizonPx / entryPx − 1)` minus the costs recorded at creation. Rejected and expired ideas are marked too, so the ledger can score rejections.
    - **Gate amendment (2026-10-16), late horizons.** A horizon that came due while the process was down is priced from the 1-minute `candleSnapshot` close at the horizon time. HL keeps about 3.5 days of 1-minute candles. Older gaps are never silently dropped: a horizon that can never be priced is written to the ledger as an outcome entry `{horizon, ungraded}` with its reason (2026-11-21): `past_candle_range` (it came due further back than the candles reach; an idea whose every horizon passed that range while the process was down gets all its missing horizons written this way), `no_candles` (HL answered no candle at the horizon three times: a delisted coin) or `no_entry_price`. It takes the horizon's one slot (the unique index below), survives restarts, and is counted in the ledger stats (P0.14). Health's `outcomesSkipped` counts the ones this process wrote since boot. Ideas already past the range get their missing horizons backfilled as ungraded, 200 ideas a tick, oldest first. The backlog is read from the store (`unmarkedOpportunities`: ideas older than the range still missing a horizon), so it advances on every tick where each tick is a new process (cron) and costs no read once it is empty.
    - **One outcome per horizon.** At most one outcome entry per `(opportunity, horizon)`, enforced by a unique index.
    - **Costs in outcomes.** Funding is charged over the horizon. Ideas with no cost breakdown are excluded from the stats.
    - **The trade as ticketed (2026-11-21).** A fixed-horizon outcome is hold-to-horizon: it ignores the idea's stop and target. The longest horizon's outcome entry therefore also carries `trade`: from the entry (the creation mark, or the paper fill at the time it filled) to the first touch of the idea's `stopPx` or `targetPx` on 1-minute candles, else out at the longest horizon's price. Stop wins when both are inside one candle (`ambiguous`), and a gap through the stop fills at that candle's open: the Lab event study's rule, one function (`src/shared/firstTouch.ts`). `trade` holds exit (`stop`, `target`, `horizon`), exit price and time, gross and net return (fees, slippage, funding over the time held) and `r` = net return ÷ the entry-to-stop distance. No `trade` when the idea has no stop or target, the levels do not bracket the entry, or the candles do not reach within 15 minutes of both ends of the path (a touch hidden in missing candles must not read as a hold); entries written before this have none and load unchanged. Limits: the levels are the opportunity's at marking time (a rescan refreshes them before a decision), and a coin with no trades in a minute has no candle for it.
14. **Ledger stats.** Grouped by setup kind, and optionally by regime and liquidity tier: `n`, `clusters`, hit rate, mean net return, and its 95% interval. Outcomes created in the same bucket `floor(createdAtMs / max(1 day, horizon))` of their opportunity are one cluster; mean and t-interval run over cluster means, and the interval is `null` below 5 clusters. Each group also carries `ungraded`: its outcomes that were given up on (P0.13), which are in none of the numbers, so the record reads as n of n + ungraded ideas; a group with only those has `n` 0 and null numbers, and the evidence line appends `· N ungraded`. These numbers are the fixed-horizon (hold-to-horizon) record. Each group also has `trade`, the separate stat of the stop/target trades among its outcomes (P0.13; they sit on the longest horizon): `n`, `clusters`, hit rate, `meanR` with its 95% interval in R, `meanNet`, and the stop / target / timeout / ambiguous counts; `null` when the group has none. These feed the detail view's "have similar setups paid" panel and P0.10 (which reads the 4 h hold record).
15. **Feed freshness gate.** Approving an opportunity refuses with 409 `stale_feed` when the coin's live mid is older than 30 s or the last scan is older than 2 × the scan interval. The always-on server reads the mid from its websocket; without it (Vercel) the gate fetches Hyperliquid's `allMids` on demand (`dbPlatformContext.refreshMids`, reused for 5 s), so approval works there too and is blocked only while Hyperliquid cannot be reached. A Telegram alert fires once when the WS has been silent for more than 30 s, and once when it recovers.
16. **Alerts.** One Telegram message, through the existing desk notifier, when an opportunity reaches `ready` with `score ≥ PLATFORM_PUSH_SCORE`. It is deduped per opportunity. Its evidence names what it quotes: `ledger 24h hold (no stop/target): …` is the hold-to-horizon record, and when the setup kind has graded trades a second line `ledger stop/target (72h max): n · clusters · mean R (interval) · stop / target / time counts` is the trade as ticketed. The opportunity detail's `evidence` is the same text.
17. **Migrations.** A minimal runner (`db/migrate.ts`, about 30 lines) keeps a `schema_migrations(name, applied_at)` table and applies `db/migrations/*.sql` in name order, one transaction each, under a transaction-scoped advisory lock (`pg_advisory_xact_lock`, safe behind the transaction pooler). Every unrecorded file runs, including `001`–`010` on an existing database: they are idempotent, and a recorded-without-running baseline could skip a file that never ran. It runs at boot when `MIGRATE_ON_BOOT=1`, and as `bun run db:migrate`. New schema goes in `011_platform.sql`.
18. **Pool.** `DB_POOL_MAX` (default 1; Railway sets 4) for the long-running process, Supabase transaction pooler on port 6543, `prepare:false` (already set). Bulk writes are multi-row `INSERT … ON CONFLICT`.
19. **Store parity.** A `PlatformStore` interface has a memory implementation (all unit tests) and a Postgres implementation, following the Intel store pattern. Postgres-only behaviour (migrations and the ledger trigger) is tested with PGlite as a dev dependency, since there is no local Postgres or Docker.

### P1. Code layout

```
scripts/server.ts                 # Railway entry: Bun.serve (api + dist), boot migrations, start loops, graceful shutdown
Dockerfile                        # oven/bun, bun install --frozen-lockfile, bun run build, CMD bun scripts/server.ts
db/migrate.ts                     # migration runner
db/migrations/011_platform.sql    # hl_addresses, hl_positions, hl_position_changes, liqmap_snapshots,
                                  # scan_snapshots, opportunities, ledger_entries (+ append-only trigger)
src/shared/platform.ts            # zod schemas + types for every /api/platform response (the UI contract)
src/shared/hl-ws.ts               # isomorphic HL WS client lifted from src/ui/lib/hlWs.ts (UI imports it from here)
src/server/platform/
  bus.ts  runtime.ts              # typed in-process bus; loop supervisor with heartbeats
  store.ts store-memory.ts store-pg.ts
  ws.ts addresses.ts              # WS ingest, mid cache with ages, address book batching
  crawler.ts priority.ts          # crawl loop; pure priority
  liqmap.ts                       # pure bucket aggregation + coverage; snapshot loop
  features.ts costs.ts score.ts   # pure feature set, cost model, score (wraps intel/diff.ts)
  scanner.ts                      # scan loop
  opportunity.ts                  # pure expiry + auto status (transition table lives in shared/platform.ts, enforced in store.ts)
  outcomes.ts stats.ts            # pure outcome math; pure stats (ledger append helpers live in store.ts)
  liqmapLoop.ts outcomesLoop.ts   # 15-min liqmap snapshots; horizon marking
  alerts.ts reconcile.ts          # Telegram alerts; stuck-approval and open→closed reconcile
  context.ts                      # runtime registry the routes read (null → 503 platform_offline)
src/server/routes/platform.ts     # /api/platform/*
src/ui/lib/platformApi.ts         # typed fetchers, parse every response with the shared schemas
src/ui/pages/cockpit/*            # cockpit at /feed (see docs/design/terminal.md § Cockpit); pure helpers in logic.ts
```

### P2. API delta (all under `/api/platform`, cookie auth; GETs also accept the read bearer)

- `GET /opportunities?status=&tier=&limit=`: feed rows with coin, `tradeType`, score, `netEdgeBps`, `edgeBasis`, status, signal tags, age, `snoozedUntil`. Sorted by score.
- `GET /opportunities/:id`: detail. Signals with values and z-scores; the cost breakdown and `absorbableUsd`; invalidation and the research bear case, if any; ledger stats for the setup kind; a portfolio-risk preview from the governor's `assess`, before and after; and `canApprove` / `approveBlockedReason`, the P0.15 freshness gate evaluated now by the same function (`approveBlock`, `platform/context.ts`) that makes approve answer 409 `stale_feed`.
- `POST /opportunities/:id/approve` opens a pre-filled ticket through the existing desk and governor path (paper or testnet): the same `placeOperatorOrder` preview-and-submit that `/order` uses (see Desk, "One order path"). `POST /opportunities/:id/reject` requires a non-empty `reason`. `POST /opportunities/:id/snooze` takes `{ minutes }`. `POST /opportunities/:id/research` runs the existing research stage.
- `GET /liqmap?coin=&range=&bucketBps=` returns live long and short liquidation notional per price bucket, the mark, and coverage. `GET /liqmap/history?coin=&hours=` returns time-by-price buckets from the 15-min snapshots.
- `GET /liqmap/board?limit=` (gate amendment, 2026-10-16): for the top `PLATFORM_LIQMAP_COINS` coins by OI, the mark, the nearest long and short cluster (distance %, notional) and coverage. Sorted by the nearest cluster's distance, so the cockpit has actionable data minutes after boot, before the scanner has history.
- `GET /stopmap/board?limit=`: the same rows over the latest stop snapshot per coin (last hour): mark, snapshot time, wallets polled, the nearest long-stop and short-stop cluster, and the liqmap coverage of those coins (the stops come from the same crawled wallets).
- `GET /ledger/stats?setupKind=&regime=&tier=` and `GET /ledger/:opportunityId` (entries in order).
- `GET /novelty?days=&coin=` (novelty detector journal, phase 9), `GET /near-miss` (setups that almost fired), `GET /sectors` (sector tags and vocabulary).
- `GET /health`: the existing `/api/health`, extended with each loop's last beat, WS state and last message age, scan age, crawler polls per minute and address count. It stays public and answers even when loops are down.

### P3. UI delta

The cockpit is `/feed` (the landing is the queue `/queue`, the Research board `/board`) and the Terminal is `/terminal`; both sit in the TRADE `TerminalTabs` family (as FEED and CHANGES) with the sibling routes, which keep their URLs. The cockpit layout, states and interactions follow `docs/design/terminal.md` § Cockpit, written in the design pass of this phase:
- a ranked feed (the spec's row fields);
- the selected asset's liquidation heatmap, with live mark, nearest long and short clusters with their distance, a coverage figure and a time-by-price history;
- the detail view, which answers the five questions;
- the actions;
- a system-health strip (WS, scan and crawler ages, loop heartbeats, LLM spend);
- the desk kill switch in the cockpit header (the same `useDeskKill` hook and typed-word `KillSwitchDialog` as `/desk`; APPROVE opens the ticket dialog, a Level 2 confirm).
Every panel has named skeleton, empty, offline and error states.

Gate amendments (2026-10-16):
- The liquidation panel is always rendered. It shows the selected opportunity's coin, or the coin picked from the liquidation board, or BTC by default.
- When the feed is empty, the feed slot shows the liquidation board ranked by nearest cluster, plus a warming-up line from `scanHistoryMin`.
- Status `failed` (P0.11 amendment) renders as its own pill. The page polls with `usePoll` and takes the live mark from the shared HL WS client.

### P4. Done

- `bun run typecheck`, `bun test src`, `bun run build` and `bun run check:api` are green.
- New unit tests cover:
  - `priority.ts` (ordering, the max-age floor, tier demotion);
  - `liqmap.ts` (bucket sums, long below and short above mark, coverage ratio);
  - `features.ts` (hand-checked fixtures);
  - `costs.ts` (book walk, fee and funding math);
  - `opportunity.ts` (every legal transition, illegal ones throw, dedupe);
  - `outcomes.ts` (long and short net return, horizons, rejected ideas);
  - `stats.ts` (interval, null below n = 5);
  - a determinism test that recomputes the score from a stored `created` entry and gets the same value;
  - the approval freshness gate (409 on a stale mid);
  - route tests through the app for every `/api/platform` endpoint;
  - a PGlite test that applies all migrations through the runner and shows the ledger trigger rejecting `UPDATE` and `DELETE`.
- `WORKER_LOOPS=all bun scripts/server.ts` against a Postgres `DATABASE_URL`, after one minute:
  - `/api/health` shows the WS connected, scan age under 90 s, crawler polls per minute above 0, and every loop beating;
  - `GET /api/platform/opportunities` returns ranked rows from live HL data;
  - `GET /api/platform/liqmap?coin=BTC` returns buckets with a coverage figure above 0.
- `docker build .` succeeds and the container answers `/api/health`.
- `/feed` renders the cockpit with every panel's states, including offline with no DB, and `/terminal` still renders the old Terminal.
- README gains a "Railway" section: service setup, the env var list below, the pooler URL, `MIGRATE_ON_BOOT`, the `APP_URL` change for GitHub Actions, and `DESK_ENABLED=false`.

### P5. Out of scope (phase 8)

- Live mainnet execution, idempotent client order IDs, reconciliation, and a kill switch that cancels and flattens.
- Hard enforcement of limits R4–R6 and R8.
- Re-authentication for approve.
- Redis, TimescaleDB and Next.js.
- Cross-venue funding divergence and sector rotation features.
- Trade types other than directional.
- Narrative and token intelligence (spec M3).
- The multi-role research team (M4 beyond the existing research stage).
- Strategy-lab changes.
- Automatic agent switch-off.
- The undocumented HL leaderboard endpoint.

New env vars: `PORT`, `WORKER_LOOPS`, `MIGRATE_ON_BOOT`, `DB_POOL_MAX`, `PLATFORM_SCAN_INTERVAL_SEC`, `PLATFORM_COST_TOP_N`, `PLATFORM_CRAWL_WEIGHT_PER_MIN`, `PLATFORM_CRAWL_MAX_AGE_MIN`, `PLATFORM_LIQMAP_COINS`, `PLATFORM_STOPMAP_WALLETS`, `PLATFORM_STOPMAP_WEIGHT_PER_MIN`, `PLATFORM_RETENTION_DAYS`, `PLATFORM_SCAN_RETENTION_DAYS`, `PLATFORM_REPLAY_TOP`, `PLATFORM_READY_TTL_MIN`, `PLATFORM_RESEARCH_SCORE`, `PLATFORM_PUSH_SCORE`, `PLATFORM_EDGE_MIN_N`, `PLATFORM_OUTCOME_HORIZONS`. All are optional, with the defaults above.

## Narratives — LTF/HTF flow and contrast research

Operator ask (2026-10-27): find short- and long-timeframe narratives and position for the flows that move them, with the model doing the research and the operator's own judgment in the loop, contrasting continuation against fade. A narrative is one of the routine's sector baskets (`data/sectors/latest.json`, emergent taxonomy, § Routine Contract). § Intel, § Flow and § Scout stay binding; this section adds to them.

### N0. Decisions

1. **Coverage.** The snapshot collect (§ Intel I0.3) also writes rows for every sector basket token (`basketCoins`, capped at 60), so baskets beyond the top-20 by OI gain history. They get rows, not books.
2. **Basket composite** (`src/server/intel/narratives.ts`, pure). From the tokens' stored snapshots: an equal-weight price index and a summed-OI index, both chained over the tokens present at consecutive snapshot times (a token entering coverage never reads as a move), plus OI-weighted funding as a level. The composite runs through `windows.ts` unchanged. Tokens with no rows are listed as `missing`; numbers without enough history read null, never zero.
3. **Two clocks.**
   - **HTF:** 7d and 30d price change, the same minus BTC's (`relBtc7d`, `relBtc30d`, percentage points), 7d/30d OI change, and funding's 30-day level z. Stage: `crowded` (funding z ≥ 2, 7d OI up), `emerging` (beating BTC over 7d with OI up, not over 30d), `expanding` (beating BTC over 7d and 30d, OI up), `fading` (beat BTC over 30d, now lagging over 7d or 7d OI down), `quiet`, `unknown`. "Beating" and "up" mean by more than 1 point / 1 %, so noise never names a stage.
   - **LTF:** 1h/6h/24h price and OI Δ and z per window, labelled by quadrant at |z| ≥ 1: `long_build`, `short_build`, `short_cover`, `long_unwind`, else `quiet` (`unknown` without a z). `alignment` compares the strongest moving window's direction with the basket's 7d price direction. Rows rank by `flowScore` = max |z| over the LTF windows.
4. **Operator view.** Per narrative: `lean` (`continuation | fade | unsure`) and a free-text `note` (≤ 1000 chars), stored in `intel_settings` (`narrative_views`). No migration.
5. **Contrast research** (`src/server/intel/narrativeContrast.ts`). One strong-tier `completeStructured` call with hosted web search (≤ 10 searches, 90 s deadline). Input: the rounded flow facts, the routine's rationale for the basket, the operator's view and the basket's headlines from the last 72 h (`untrusted()`). Output: the strongest continuation case and the strongest fade case, each with evidence, which one the evidence favours, why the evidence supports or contradicts the operator's view, and what would confirm or invalidate the favoured case. Vetting reuses Scout's (§ S0.2): `observed` only when the provider's citations print it, every other line must carry only payload or observed-evidence numbers and no advice. Code, not the model, sets two fields: `favours` is `unclear` at low confidence when neither case keeps an observed claim, and `agreement` is lean vs favours (`agrees | conflicts | mixed | no_view`). The view is an input the model must weigh, not an answer to confirm. The read is research, never an order.
6. **Limits and storage.** `INTEL_NARRATIVE_DAILY` (default 10) runs per UTC day, counted in `intel_settings`; one run in flight per process (409); the § F0.7 caps apply (`capped`). The latest `done` result per narrative is kept (`narrative_contrasts`).
7. **UI.** `/sectors` opens with a NARRATIVES panel: one row per basket (HTF stage badge, LTF quadrants, 7d vs BTC, OI 7d, funding z, OI, your lean, the latest read). Selecting a row shows the detail numbers, the view editor and the contrast (continuation and fade side by side, OBS/HYP evidence, agreement with your view, confirms/invalidates).

### N1. API

- `GET /api/intel/narratives` → `{generatedAt, sectorsAsOf, narratives: NarrativeRow[]}` (`NarrativeFlow` + `view` + `contrast`). Flow is cached 120 s.
- `PUT /api/intel/narratives/:id/view {lean, note?}` → `NarrativeView`. 404 for an id not in the current sector file, 400 on a bad body.
- `POST /api/intel/narratives/:id/contrast` → `NarrativeContrast` (`status: done | failed | capped | no_web_search`). 404, 409, 429 as above.

### N3. Slice 2: headlines, stage alerts, automatic contrast

1. **Headlines per narrative** (`narrativeHeadlines`, pure, in `narratives.ts`). Intel events from the last 72 h, except flow-detector events (`origin: "flow"`, which are numbers, not news), whose mapped `assets` overlap the basket tokens (case-insensitive), newest first, one per news cluster (an event without a cluster stands alone). Each carries `{title, firstSeen, url (first source with a url, else null), assets (the basket tokens it names)}`. `GET /narratives` adds `headlines` (≤ 5 per row). The contrast prompt takes its headlines from the same function (≤ 20).
2. **Stage alerts** (`narrativeStageAlerts`, `src/server/intel/narrativeWatch.ts`). Runs in the ingest cron right after the flow detectors. Per narrative, state in `intel_settings` (`narrative_stages`): `{stage, since, alertedAt, pending}`.
   - A stage of `unknown` changes nothing (a data gap is not a transition).
   - First sight records the stage silently.
   - A different known stage must hold for 2 consecutive runs and at least 2 h before it is committed.
   - A committed change alerts unless the narrative alerted in the last 12 h, or the change returns to the stage it left less than 24 h ago (a narrative sitting on a threshold never ping-pongs). Either way it is committed silently.
   - The alert is kind `narrative` (migration `022_narrative_alerts.sql`), `asset` = narrative id, linking to `/sectors`, `ref` = `stage:<id>:<to>:<since>`, `eventType` = `stage_<to>`. The line is an `observed` claim (source `snapshot`) written by code from the flow facts: `<Label>: <from> → <to> · 7d vs BTC <pp>, OI 7d <pct>, funding z <z>`.
   - Materiality is 1 when the operator has a continuation or fade view on the narrative or holds/watches one of its tokens, else 0.2. Routing is the mapper's `routeFor` (push ≥ `INTEL_PUSH_MATERIALITY` unless feedback-dampened). A push that reaches no channel falls back to batch.
   - Narrative alerts add no confluence to any coin (`alertSource` → null). Batched narrative alerts join the brief like any other batched alert (subject to `INTEL_DIGEST_MATERIALITY`), though their `asset` is not a held or watched coin.
3. **Automatic contrast** (`narrativeAutoContrast`, same file). Runs as the ingest job's last stage, after automatic research.
   - Candidates:
     - lean `continuation` with `alignment` `against`, or
     - lean `fade` with `alignment` `with` (the move being faded is extending),
     - and in both cases `flowScore` ≥ 2.5. Strongest first.
   - Limits: at most `INTEL_NARRATIVE_AUTO_DAILY` (default 2) runs per UTC day and one per narrative per UTC day (`narrative_contrast_auto` setting). A run starts only with more than its deadline + 15 s of budget left. The stage stops on a `capped` result. A `no_web_search` result does not count.
   - The stage reads views before it loads any flow: with no continuation or fade lean saved, it does nothing.
   - A `done` result becomes the narrative's latest contrast. It raises one `narrative` alert only when its `favours` or `agreement` differs from the previous stored contrast for that narrative (no daily repeat of the same read) (`ref` = `contrast:<id>`, `eventType` = `contrast_<favours>`, a `hypothesis` line written by code: the window and quadrant that triggered it, the view, what the contrast favours, its confidence and agreement). It is routed like a stage alert; the operator has a view by construction.
4. The automatic and manual counters are separate.

### N2. Done

- Tests: `narratives.test.ts` (composite chaining and coverage entry, quadrants, stage rules and floors, alignment, ranking, a synthetic expanding basket with a 6 h long build, missing history), `narrativeContrast.test.ts` (provenance, dropped advice and unbacked numbers, `unclear` without observed evidence, agreement table, prompt carries the view and untrusted headlines, no web search, fail closed), route tests (view round trip, contrast stored, 404/429), snapshot coverage.
- Slice 2 tests: `narrativeHeadlines` (cluster dedupe, overlap, order), stage transitions (first sight, unknown, confirm, cooldown), contrast candidates, stage alert push vs batch and dedupe, automatic contrast limits, budget, capped stop and stored result.
- Out of scope for now: graph-edge expansion of headlines (token overlap only), Elfa attention trends.

## Moves — attribution, positioning, triage, agent records

Why did each coin move? Per coin and window, code splits the move into the part BTC, ETH and the coin's sector explain and a residual, and puts the positioning, liquidation and attention facts beside it. That is explained after the fact. The ENTER/FADE checklists and the agents' records are predicted beforehand material: condition checks and hypotheses, never forecasts or orders. Contracts: `src/shared/moves.ts`, `src/shared/agentRecords.ts`. Code: `src/server/moves/` (pure `attribution.ts`, `positioning.ts`, `checklists.ts`; `constants.ts`; `service.ts`; the agent watch in `triage.ts`, `agent.ts`, `agentGrade.ts`, `agentLoop.ts`, `agentRoutes.ts`; the HTTP jobs in `jobs.ts`, the stored runs in `stored.ts`), routes `src/server/routes/moves.ts` and `cronMoves.ts`.

### M0. Attribution (`attribution.ts`, pure)

- **Returns.** `r_t = ln(C_t / C_t−1)` on Hyperliquid 1h closes, keyed by bar open. A bar whose previous bar is missing has no return (never zero). Every percentage in the contract is a log-% (`100 · Σ r`), because only log returns add across factors and hours. The UI and the triage reason print each as the ordinary percent change it stands for (`simplePct` in `src/shared/moves.ts`: −69.6 log-% reads −50.1%); printed parts compound to the total, they do not add.
- **Windows.** `asOf` = the close of the last closed 1h bar (the hour turns 2 min after the close). W = the last h closed bars, h ∈ {4, 24, 72}. E = the 168 bars before W (out of sample).
- **Factors**, fitted on E and applied to W:
  - `f1 = r_BTC`
  - `f2 = r_ETH − b·r_BTC`, b the OLS slope of ETH on BTC over E
  - `s_t` = equal-weight mean of the returns of the coin's sector peers present at t (the coin, BTC and ETH excluded), defined only where at least 2 peers are present. The sector is the first `data/sectors/latest.json` sector listing the coin; only peers in the loaded universe count.
  - `f3 = s − (c1·f1 + c2·f2)`, c the OLS of s on f1 and f2 over E.
- **Fit.** `r = α + Σ β_k f_k + e` by OLS with intercept over the E bars where the coin and every used factor have a return (normal equations; the factors are orthogonal on E by construction, so each β equals its univariate slope there). `r2 = 1 − SS_res / SS_tot` on E. The intercept is not reported: it is folded into the residual.
- **Attribute.** `contribution_k = 100 · β_k · Σ_W f_k`; `totalPct = 100 · Σ_W r`; `residualPct = totalPct − Σ contributions`, so `btcPct + ethPct + (sectorPct ?? 0) + residualPct = totalPct` exactly (tested to 1e-9). W counts only the bars where the coin and every used factor have a return (`hours`).
- **Residual z.** `σ1h = robustSigma(e on E, 1e-4)` (MAD · 1.4826); `residualZ = Σ_W e / (σ1h · √hours)`. `sigma24hPct = 100 · robustSigma(r on E, 1e-4) · √24` (liquidation distances use it).
- **Minimum n**, each stated as the reason, never filled:
  - E needs 120 bars where coin, BTC and ETH all have returns, else `attribution: null`, `attributionReason` `needs 120 of 168 hourly bars before the window — has N`.
  - W needs `⌈0.75·h⌉` bars, else `window has N of h hourly bars (needs M)`.
  - The sector factor needs at least 2 peers ex-majors and 120 basket bars on E; otherwise `sectorPct: null` and the SECTOR `BetaFit` carries the reason (`not in a sector basket`, `sector has 1 peer ex-majors (needs 2)`, `sector basket has N of 120 bars before the window`).
  - BTC is the factor: total only (`btcPct = totalPct`, residual 0, z null). ETH: f1 only; its move ex-BTC is the residual.
- **Residual split** (a split by hour bucket, not a regression; precedence flow, then news, then other; each bucket is `100 · Σ e` over its hours, and the three sum to the residual):
  - **Flow hours** (`in OI-drop hours`). Hourly OI = the last scanner snapshot `oiUsd` at or before each bar close, within 10 min. `d_t = ln(OI_t / OI_t−1)`; an hour of W is a flow hour when `zRobust(d_t, d on E, 1e-4) ≤ −2` (forced deleveraging, either side). Needs 48 values of d on E, else the coin's flow bucket is null with the reason.
  - **News hours** (`in news hours`). Hour t is a news hour when an Intel event (not `origin: "flow"`) naming the coin (case-insensitive) was first seen in `[t − 2h, t + 1h)`. The news layer is known only while the feed is being ingested: at least one feed event (origin not `flow` or `manual`) first seen in the last 24 h (`NEWS_FEED_FRESH_MS`, `newsFeedGap` in `attribution.ts`, read from the events the answer already loads). An empty or silent `intel_events` table is no evidence of "no news": the layer is then unknown, exactly as without a database.
  - A layer that is unavailable makes its bucket and its hour count null; its hours fall into `other`.

### M1. Positioning, liquidation, attention (`positioning.ts`, pure)

- HL `funding` is the hourly rate (a fraction): `fundingAprPct = funding · 24 · 365 · 100`. `fundingZ = zRobust(funding now, the prior 336 hourly values, 1e-6)`, null under 168 values. The hourly values are the scanner snapshots' funding sampled at each bar close; without a scanner, the settled `fundingHistory` (one page per coin).
- `oiChg24hPct`, `oiChg72hPct` = `100 · (OI now / OI h ago − 1)`, OI h ago being the snapshot nearest that time within 20 min, else null. `premiumBps = premium · 1e4`. `oiToVolume = OI USD / 24h notional volume`.
- **Crowding checks** (long side; the short side mirrors; starting thresholds in `constants.ts`, not fitted): `funding_z ≥ 2` (`CROWDED_FUNDING_Z`, as the narrative stage), `funding_apr ≥ +25%`, `oi_build`: OI 72h ≥ +10% with price 72h > 0 (short: < 0), `premium ≥ +5 bps`. A check with a missing input is null; `of` counts the evaluable checks per side.
- **Liquidation proximity.** The crawler's positions on the board's grid (`aggregate`, 25 bps buckets within ±20% of mark; `coverage`): the nearest long and short cluster, and their distance in 24h sigmas (`distancePct / sigma24hPct`).
- **Attention.** News counts in the last 24h and 72h, the prior 7 days' daily mean (`[now − 8d, now − 24h) / 7`) and `newsRatio = news24h / max(0.5, that mean)`; Elfa `mentions24h` and its 24h change (`socialFromObservations`, 36 h freshness); the sector's narrative stage (`stage()`, § Narratives).

### M2. Condition checklists (`checklists.ts`, pure)

Each check is met, not met or null (not evaluable: three-valued, so an unknown input never reads as a pass or a fail); `met` counts true, `of` the evaluable checks. Labelled `CONDITION CHECK · NOT A FORECAST`.

- **ENTER**, side = the sign of the 24h residual: (1) attention rising: `news24h ≥ 2 and newsRatio ≥ 2`, or Elfa mentions Δ24h ≥ +50%; (2) crowding met on that side ≤ 1; (3) |residual z (24h)| ≥ 1.5. Untested: news is not a Lab metric (`definitionId: null`).
- **FADE**, side = the side with crowding met ≥ 3 (null if neither): (1) crowding met ≥ 3; (2) attention saturated: `news72h ≥ 5 and newsRatio < 1`, or sector stage `crowded` or `fading`; (3) the nearest cluster on the crowded side (longs: below) within 1.0 σ24h, with coverage ≥ 25% (below it the check is not met). Its daily version is tested by the shipped definitions: `funding_fade` for a crowded long, `negative_funding_build` for a crowded short (`definitionId`).

### M3. Service, caching and the weight budget (`service.ts`)

- **Universe:** BTC, ETH, the top 30 main-dex perps by 24h volume and `myMarkets()`, capped at 40 (`MOVES_TOP`); each coin left out is listed in `universe.dropped` with its reason. Sector peers count only when already in that set.
- **Candles:** 1h, 10 days (240 bars) per coin through `memoSeries` (incremental: a later fetch starts at the newest cached bar), the run's own requests held to `MOVES_HL_BUDGET = 400` of the guard's trailing-60 s 1000 (`createHlShare`: a job counts only its own calls, so the scanner, crawler and replay neither starve it nor are starved by it). First run: about 40 × 25 weight, roughly 2.5 min, answered as `pending` with `progress`. After that, one small fetch per coin per closed hour.
- **Run:** `createReplayService`, one per closed hour, `retryMs` 15 min, `waitMs` 2 s; the previous hour's result is served while the next one loads. A run that loads fewer than half its coins, or misses BTC or ETH, fails and is retried; it is never shown as a table of nothing.
- **Per answer:** attribution is recomputed from the run; positioning from the live contexts (60 s cache) and the snapshots (read once per hour per coin set); liquidation from the crawler's positions; attention from the Intel store and Elfa; open opportunities (`PRE_DECISION_STATUSES`) give `opportunityId`. The universe answer is cached 60 s.
- **Jobs over HTTP** (`jobs.ts`, `routes/cronMoves.ts`; production has no always-on server). A database-side timer calls, with the cron token:
  - `POST /api/cron/moves`, hourly a few minutes past the hour: one run (this service's own code, under `MOVES_HL_BUDGET`) answered for 4h, 24h and 72h, each stored as the window's latest run. No coin fetch starts after 150 s (later coins are dropped, named in `universe.dropped`) and no window after 200 s (named in `notSaved`); the route answers by 240 s. A cold instance takes about 1.5–2.5 min (about 40 × 24 weight against 400 a minute), a warm one seconds.
  - `POST /api/cron/moves-agent`, every 15 min: the moves-agent pass (M4) over the stored 24h run.
  - Each runs under its own lease (`sync_state` `_moves`, series = job; overlapping calls answer `{skipped: "leased"}`), answers JSON facts (windows saved and not, coins, dropped, weight booked, ms; items surfaced, records graded, the coin investigated with its stored record (`investigation`: `record <id> · <status>`) or why none ran) and 503 without a database. The always-on server stores its in-process run every 10 min the same way (loop `moves-runs`), so both deployments serve the same rows.
- **Storage** (migration `026_moves_runs.sql`): `moves_runs` holds one row per window (`win`, `as_of`, `computed_at`, `body` = the `MovesResponse`), replaced each run and never by an older run; only the latest is read, so no history is kept. `moves_triage_scan` holds the latest triage pass (one row: day, at, state, reason, `watched`, `overBudget`).
- **Serverless** (`VERCEL`): `GET /moves` serves the window's stored run. Staleness is judged on `computedAt`: older than 2 h (twice the hourly cadence) the answer stays `ok` and `reason` reads `latest moves run is N old (as of …); runs are expected hourly`; before the first run it is `unavailable`, `no moves run stored yet`. `GET /moves/:coin` runs inline: the coin, BTC, ETH and up to 4 sector peers (about 7 × 25 weight), with no stored or in-process run.
- **Layers without a database or scanner** (rows still render with beta and residual; never demo data):
  - flow: `unavailable` `needs the always-on scanner (OI snapshots)`; `partial` while snapshots hold under 48 hourly OI changes before the window (memory snapshots restart empty, so the first 48 h after a boot without a database).
  - attention: `unavailable` `needs a database (news and Elfa are stored)`; with a database whose news feed is not being ingested, `unavailable` `news feed not ingested (no news event in the last 24 h)`. Either way news is unknown, not zero: `newsHours`, `residualNewsPct` and the news counts are null, the triage reason reads `news unknown`, the ENTER/FADE attention checks are not evaluable (null), and the agent payload says `news: "unknown: …"` (headlines `(none: news is unknown …)`).
  - liq: `unavailable` `needs the always-on scanner and crawler`; `partial` while the crawler holds no positions.
  - agents: from the triage endpoint: `unavailable` with its reason, `partial` while investigations are blocked (no provider, cap reached).
- `bun run moves [--window 4h|24h|72h] [--top N]` (`scripts/moves.ts`) prints the table once from live Hyperliquid, with no server.

### M4. Agent watch (`triage.ts`, `agent.ts`, `agentGrade.ts`, `agentLoop.ts`, `agentRoutes.ts`)

Code computes every number; agents propose explanations; the operator decides. Agents never approve, place or cancel anything: their deps have no route to `/platform/*/approve`, `/order` or `/desk`.

- **Triage queue** (deterministic): candidates are coins with |residual z (24h)| ≥ 2.5 and a 24h total move ≥ 1%, or any checklist with `met === of` and `of ≥ 3`. Score `max(|z| / 2.5, met/of)`; ties go to no news attached, then the larger |residual|. One item per coin per UTC day (a coin re-enters only when |z| rises by at least 1). At most `MOVES_TRIAGE_DAILY` (default 8) items surface per UTC day; dismissed items still count; candidates over budget are counted, not listed. Triage feeds the queue (§ Queue): `MOVES_TRIAGE_DAILY` is the one attention budget for every queue source, not only for triage.
- **Records.** One structured LLM call per investigation (`completeStructured`, strong tier, web search), validated and failing closed; the input is the code-computed detail, rounded. The model writes a claim, a layer (`beta`, `forced_flow`, `microstructure`, `narrative`, `unexplained`), a direction and one price, the falsifier level, which code keeps only within [0.25, 3] σ24h of the mark on the side that contradicts the direction. `no_cause` is a valid answer. `MOVES_AGENT_DAILY` (default 6) runs per UTC day on top of the Intel LLM caps. Auto-investigation runs only for a triage item with |z| ≥ 2.5 and no news hour, on a coin with no record in the last 24 h (not per UTC day: a 24h move straddles the day change), which needs a known news layer: with news unknown (no feed ingested) the residual still surfaces in triage (`news unknown`) but is investigated only on request (INVESTIGATE or the routine), and the pass says so (`news unknown for N residual candidates: no auto-investigation without a news feed`).
- **Routine proposals** (`POST /api/moves/:coin/proposal`, `recordProposal` in `agent.ts`). The owner's scheduled Claude routine (the removed ROUTINE.md runbook, § 7) is the agent where no provider budget or always-on server is wired: it reads `GET /moves/triage` and `/moves/:coin`, researches, and posts only what a model may propose (`AgentProposalSchema`, strict): `claim` (`""` = no public cause, stored `no_cause`), `layer`, `direction` or null, `assets`, `horizonHours` (4, 24 or 72; picks the window, default 24), a `falsifier` `{level, side, text}` whose side must contradict the direction, and `sources` `{url, title, ts?}`. Code does the rest exactly as for a provider run, through the same `buildAgentRecord`: an open (not dismissed) triage item for the coin today with no record (404 none, 409 dismissed, already recorded or in flight), `MOVES_AGENT_DAILY` counting these runs (429, nothing stored), the move detail and the BTC mark, the number and advice validator against the payload and headlines (422 when every claim sentence fails, nothing stored), the falsifier band check, inputs stamped by code, `trigger: "routine"`, `model: "routine"`, every source `observed: false` (no provider citation was seen, so a source's own numbers are not evidence), and the triage item linked. A parity test holds both paths to the same record apart from trigger, model and `observed`. Auth: the `LAB_API_TOKEN` bearer reads `/queue` and `/moves/*` (GET) and opens this one POST; dismiss, investigate, approve, orders and the desk stay cookie-only. CLI: `bun run moves:triage`, `bun run moves:propose <coin> <file.json>` (`scripts/moves-routine.ts`).
- **Grading.** At `createdAt + horizonHours`, `relPct = 100 · dirSign · (ln(px/mark0) − ln(btc/btc0))`, `hit = relPct > 0`; a falsifier crossing before the horizon grades the record `falsified` at that time. `no_cause` and direction-null records are counted, not graded. Stats are `groupStats` by horizon and by layer (n, clusters, mean vs BTC and CI, hit rate; null under 5 clusters).
- **The pass** (`agentLoop.ts`, one implementation): the always-on `moves-agent` loop runs it every minute over the in-process run, the moves-agent job over the stored run (a parity test checks both make the same triage decisions from the same run). Triage first (a run older than 2 h is not triaged: the pass is stored `unavailable` with the staleness reason), then grading, then at most one auto-investigation, and only when `agentBlockedReason` is null (provider, web search, `MOVES_AGENT_DAILY`, the LLM cap); a blocked investigation writes no record. The job starts none with under 60 s of its budget left.
- **Triage state.** `GET /moves/triage` and the queue read the stored pass (else this process's): `reason` is `no moves run stored yet` before the first, `latest triage pass is N old; …` past 30 min (twice the 15-min cadence), else the pass's own reason. With a database every agent route works on Vercel too.
- **Storage.** The platform store (`agent_records`, `triage_items`, migration `024_agent_records.sql`; the pass in `moves_triage_scan`, 026); on the memory store records exist on the always-on server without Postgres and are lost on restart.

### M5. Out of scope (Moves v1)

- Approve or any order action on MOVES. (QUEUE is the landing since 2026-11-11 and MOVES its second tab, docs/RESEARCH.md "Nav".)
- HIP-3 and non-crypto coins (main dex only).
- Microstructure as an attributed layer (spread and depth stay in the Cockpit cost model).
- Regressing forced flow or narrative: they are hour-bucket splits of the residual, labelled `in OI-drop hours` and `in news hours`, not causes.
- OKX hourly OI as a no-scanner fallback; a liquidation-volume feed.
- Intercept or alpha reporting; per-window beta re-estimation for 4h windows; 4h-return betas over 30 days.
- Elfa trend history; agent tool loops; Telegram pushes of triage items.
- A replay or event study of the ENTER/FADE checklists (only FADE's daily version is tested, through its definition).

## Queue — the home screen (stage 2, 2026-11-11)

The queue answers one question: what deserves my look today. It is one short list, merged from the sources below, one item per coin. It states facts and where each came from, never a verdict. Contract: `src/shared/queue.ts` (zod, imported by server and UI); merge (pure): `src/server/queue/merge.ts`; routes: `src/server/routes/queue.ts`; screens: `/queue` and `/coin/:coin` (§ UI views).

### Q0. Sources

Shipped. Each source loads on its own under a 3 s bound; one that fails is `unavailable` with its reason and the others still merge, so the queue never empties on one failure.

- **Moves triage** (`moves`, label MOVES): today's `triage_items` (§ Moves M4), on every runtime with a store. Part score is the triage score (at least 1 by construction); its drill-in is `/moves?coin=`. The source's `reason` states the stored triage pass: none yet, older than 30 min, or the pass's own reason (a stale run).
- **Ready opportunities** (`opportunity`, label SETUP): platform opportunities with status `ready` (the Ready-push bar), plus those the operator decided today (`approved`, `rejected`, and the statuses after an approval), which mark the item `acted`. Score 1; reason `setupKind direction · status · net N bps`; drill-in `/feed?id=`.
- **Radar calls** (`radar`, label RADAR): landed calls dated today or yesterday (UTC) and not killed, read from `data/radar/`. Score 1; reason is facts only (`stance direction · kind · kill N`), the LLM thesis never enters it; drill-in `/board?coin=`. Needs a signed-in reader: a PUBLIC_MODE guest gets `unavailable` "sign in required" and no agent record.

- **Thesis ledger** (`thesis`, label THESIS): what changed on an asset thesis in the last 24 h (a rolling window, not the UTC day), read with `ThesisStore.recentChanges(since)` (both store twins, one shared suite; no schema; docs/THESIS.md) and derived from ledger rows: a thesis `invalidated` (its row moved in the window), an invalidation `triggered` or a claim `contradicted` (a live claim in that status whose flip into it, the recheck's tape evidence, is in the window; a break that healed is gone), and an `agent` revision whose stance differs from the previous revision's. One part per coin (invalidated, then triggered, contradicted, revised; then the newest). Score 2 when the operator's own view broke (invalidated, triggered), 1 for a contradicted claim or a stance change, so it leads its coin's reason and outranks a setup or call that just crossed its bar, and holds the source's reserved slot. It lists the coin on its own and joins the item of a coin another source listed. Reason is code-written facts, never the claim's or revision's text: `thesis invalidated · was long`, `invalidation triggered · BTC price < 60000 · observed 59000`, `claim contradicted · SOL funding positive`, `agent revision long → short`; the side is the stance; drill-in `/coin/:coin`. Theme subjects have no coin and are skipped. Guest: `unavailable` "sign in required". The per-row thesis mark (`GET /api/thesis`) stays as it is.
- **Novelty** (`novelty`, label NOVEL): journal entries for yesterday's and today's bars (one per coin: a pushed one over one that was not, then the newest). A pushed entry (a new extreme past the detector's cooldown and run budget, at most `runBudget` = 3 a run) is score 1 and lists the coin. Any other entry (a joint extreme, or one suppressed) is a witness, score 0. Reason is the board's headline (`new extreme 2026-11-10: funding z90 +4.2`); no side; drill-in `/board?coin=`.
- **Catalogue rules** (`rule`, label RULE) and **signal definitions** (`definition`, label DEF): a saved rule firing on the latest Market Pulse, and a shipped definition in zone on the latest closed daily bar (docs/RESEARCH.md S2). Always witnesses (score 0): they are in zone on many coins for days, so they never list a coin. They join a coin another source listed and count toward its ideas. Reason is the board's headline; side is the rule's; a definition part carries its definition id as `thesis`.

The three research sources are the board's own loaders and memos (`defaultBoardDeps`, `src/server/routes/research.ts`), under the queue's 3 s bound: a first pulse or scan slower than that is `unavailable` for that poll and present on a later one. A witness never re-opens a dismissed item and never moves `firstAt` or `lastAt`.

Deferred, each with the reason:

- **Intel push alerts:** the alert `asset` can be a narrative id, so it needs an asset-to-perp mapping, and a decision on surfacing what Telegram already pushed.
- **Terminal CHANGES:** one brief, not per coin, and building it costs an LLM run on open.
- **Desk alerts:** free text with no coin field.

### Q1. Rules

- **One item per coin per UTC day**, at most one part per source (opportunity: a `ready` one over a decided one, then the newest; radar: the newest call; moves: the day's triage item; novelty: a pushed entry over one that was not; thesis: the strongest change of the last 24 h). A coin is listed only when a part with score above 0 names it.
- **Ideas.** `ideas` counts the distinct ideas on the coin: parts that share a `thesis` count once (a `crowded_long` setup and the `funding_fade` definition are one idea seen twice; an opportunity's thesis is `definitionForKind(setupKind, direction)`), every other part counts for itself. The row shows `N ideas` when that is fewer than its parts. `id = ${day}:${coin}`, the same shape as a triage item id.
- **One attention budget.** `cap = MOVES_TRIAGE_DAILY` (default 8), no new env var. Slots go to the strongest: all the day's items sort by item score (max of the parts) descending, then `ideas` descending, then earlier `firstAt`, then coin; the first `cap` are listed, the rest are counted in `overCap` (shown as `N weaker over cap`) and never listed. Scores are not comparable across sources (a moves score is `|z| / 2.5`, unbounded; a ready setup and a radar call are 1), so before that order each source that crossed its bar keeps one slot for its strongest item (`slotOrder` in `src/server/queue/merge.ts`; an item carrying several sources' parts serves each of them): eight triage items cannot push the day's only ready setup or radar call over the cap. The reserved items come first in strength order, so a cap below the number of sources goes to the strongest of them; every other slot is strongest first. A stronger arrival displaces the weakest listed item that is not its source's reserved one. Dismissed and acted items still count against the cap and keep competing on score, so dismissing never pulls weaker items in.
- **State**: `acted` when any part was decided today (an opportunity approved or rejected); else `dismissed` when the latest of the queue dismissal and the coin's triage dismissal is set and no part arrived after it; else `new`. A part arriving after a dismissal re-opens the item (the facts changed); nothing re-pings.
- **Display order** of the listed items: `new`, `acted`, `dismissed`; then the same strength order as the slots (score, ideas, earlier `firstAt`, coin). Item score is the max of its parts; scores are normalised so 1 means the source's own bar was crossed, and no cross-source weighting is invented.
- **Agent record**: the triage item's record, else the coin's newest record of the last 24 h (a 24h move investigated late yesterday is the same move today); `null` for a guest. Auto-investigation stays triage-only (§ Moves M4).
- **Response** (`QueueResponse`): `asOf`, `day`, `cap`, `overCap`, a `{state, reason, count}` per source (`count` before the cap), `agentRuns`, `agentCap` and `agentBlockedReason` (why INVESTIGATE cannot run now), the `items` in display order, `watched` (coins in the latest stored triage pass; 0 before the first) for the empty line `nothing crossed the bar today · N coins watched`, and `freshness` (`movesRun`: the stored 24h run's `computedAt`, stale past 2 h, read from the row's columns (`movesRunAt`), never its body; `triage`: the latest pass's `at`, stale past 30 min; each `{at, stale}` or null when none is stored).
- **Staleness line.** On a schedule-driven deployment the list is only as fresh as its last jobs, so the queue header states the stale inputs as one quiet line, aged to now: `moves run 3h old · triage 40m old` (only the stale ones; nothing extra when both are fresh or not stored). Never a card or an alert.
- **The queue sends no alerts.** Telegram stays where it is (the Ready push, Intel); a Ready push and the platform alerts' default link now open `/coin/<coin>` and `/queue`.

### Q2. Dismissal

`POST /api/queue/:id/dismiss` writes one row to `queue_dismissals` (migration `025_queue_dismissals.sql`, both store twins: `dismissQueue`, `listQueueDismissals` in `src/server/platform/store*.ts`) and also dismisses the coin's triage item, so MOVES stays in step.

| Column | Type | Meaning |
|---|---|---|
| `day` | text, `YYYY-MM-DD` | UTC day; primary key with `coin` |
| `coin` | text | the coin, a dex prefix kept (`xyz:TSLA`) |
| `dismissed_at` | timestamptz | a re-dismiss after the coin re-entered moves it |

A dismissed coin keeps its slot in the day's budget. Only today's items can be dismissed.

## What is explicitly OUT of scope

- The ENGINE pages only proxy operator actions to the Hyperion core, which owns its own governor and venues.
- LLM calls anywhere except the Analyst (incl. its SIMULATE mode), the Desk and Intel (§ Intel). Multi-user/accounts. Telegram delivery outside the Desk notifier and Intel alerts. The terminal client in `tui/` (Ink, `bun run tui`) is a separate package with its own `tui/SPEC.md`.
- Paths v1: the Desk/paper bridge, per-position open/close dates, slippage, historical (per-day) funding rates instead of a flat APR, per-coin correlated GBM.

## Glossary — five kinds of "rule"

Five mechanisms look alike and are not interchangeable. Each has its own data, horizon and consumer; none is a duplicate of another.

| Term | What it is | Where it lives |
|---|---|---|
| **Flow flag** | A named detector over one asset's snapshot windows (`crowded_long`, `crowded_short`, `negative_funding_oi_build`, `deleveraging`, ...). Output is a flag with its numbers; the Terminal heatmap and brief read it. | `src/server/intel/flows.ts` (`detectFlows`) |
| **Scanner setup** | A data-driven predicate (`SetupSchemaZ`: `when` conditions over the feature vector, side, stop and target in sigma units) the platform scanner runs on every tick. A hit becomes an opportunity (`setupKind`) in the Cockpit feed. Four ship: `crowded_long`, `negative_funding_squeeze`, `deleveraging_washout`, `vol_expansion_breakout`. | `src/server/platform/setups.ts`; parity test `setups.test.ts` |
| **Tripwire** | A hard one-dimensional threshold over a routine board row (`TRIPWIRES`: crowded-long funding, OI build or flush, range high, washout, breakout volume, pullback). A hit or near-miss is a fact for the routine model to write up as a setup or to pass on. | `src/server/routine/tripwires.ts` |
| **Desk trigger** | A condition checked on the desk watch tick (fast move, funding extreme, OI surge, position stop or limit) that raises an alert and may wake the agent team, under a cooldown and a daily cap. | `src/server/desk/triggers.ts`, `watch.ts` |
| **Lab rule** | A human-readable conjunction of metric conditions (`z(90) MVRV < -1.12 AND funding >= 0.03%`) found by `lab_search`, scored net of fee, slippage and funding, validated walk-forward and on a holdout, and tracked in the catalogue. Replay and live firing agree by test. | `src/server/lab/`; `docs/LAB.md`; parity test `eventStudy.test.ts` |

**"Setup" names two things.** In the scanner a setup is code: a predicate that fires an opportunity. In the routine (`src/shared/setups.ts`, `data/setups/*.json`) a setup is a record: a conditional plan the model writes where an imbalance meets a level, which code gates, a ledger grades and a post-mortem reviews. The routine's `SetupId` catalogue (`funding_fade`, `negative_funding_build`, `range_breakout`, ...) and the scanner's `setupKind` (`negative_funding_squeeze`, ...) overlap in idea but are different types in different stores and are not mapped one to one. Say "scanner setup" or "routine setup" when it matters.

**Moves terms.** A **residual** is the part of a coin's log move over a window that its BTC, ETH-ex-BTC and sector-ex-majors betas (fitted on the 168 hourly bars before the window) do not explain, intercept included; its z divides it by the robust hourly residual σ · √hours (§ Moves M0). A **setup checklist** (ENTER, FADE) is a list of condition checks on a moves row, each met, not met or not evaluable; it is neither a scanner setup, a routine setup, a signal definition nor a Lab rule, and it is not a forecast (§ Moves M2). An **agent record** is one investigation's model-written claim, layer and falsifier with code-written inputs and grade, kept and graded against BTC so the agents carry a track record (§ Moves M4).

## Environment variables

`DATABASE_URL`, `APP_PASSWORD`, `SESSION_SECRET`, `CRON_TOKEN`, `ELFA_API_KEY` / `ELFA_MIN_INTERVAL_HOURS` (optional), `ROUTINE_WEBHOOK_URL` (optional), `ENGINE_URL` / `ENGINE_TOKEN` (optional, engine console), `ANALYST_PROVIDER` / `DESK_ANALYST_MODEL` / `ANALYST_API_KEY` / `ANALYST_BASE_URL` / `ANALYST_EFFORT` / `ANALYST_ANTHROPIC_API_KEY` / `ANTHROPIC_API_KEY` / `DESK_ANTHROPIC_FIRST` / `ANALYST_OPENAI_API_KEY` / `ANALYST_OPENAI_BASE_URL` / `ANALYST_MODELS`, and the vendor keys `OPENAI_API_KEY` / `GEMINI_API_KEY` / `XAI_API_KEY` / `DEEPSEEK_API_KEY` / `MOONSHOT_API_KEY` / `DASHSCOPE_API_KEY` / `OPENROUTER_API_KEY` (all optional, analyst — see README.md "Analyst" for precedence and per-preset overrides). Intel tuning (all optional, defaults in README.md "Intel"): `COINALYZE_API_KEY`, `INTEL_FLOW_MAX_COINS`, `INTEL_DELEV_OI_PCT`, `INTEL_THRESHOLDS`, `INTEL_LLM_DAILY_USD`, `INTEL_PUSH_MATERIALITY`, `INTEL_DIGEST_MATERIALITY`, `INTEL_RESEARCH_DAILY`, `INTEL_RESEARCH_AUTO_DAILY`, `INTEL_NARRATIVE_DAILY`, `INTEL_NARRATIVE_AUTO_DAILY`. Moves (optional): `MOVES_TRIAGE_DAILY` (default 8), `MOVES_AGENT_DAILY` (default 6).

GitHub Actions repository secrets (Settings > Secrets and variables > Actions), used by `.github/workflows/collect.yml`:

- `APP_URL` — deployed origin, e.g. `https://hypertrade.vercel.app` (no trailing slash; a trailing slash is stripped anyway).
- `CRON_TOKEN` — must match the app's `CRON_TOKEN` env var, or the endpoint returns 401.

Both are required: the workflow fails its preflight step with a named error if either is unset.

## Definition of done

- `bun install && bun run build` green (typecheck included); `bun test` green (sim engine, baseline math, auth, collector parsers — fixture-based, no live network in tests).
- Local `vercel dev`-equivalent run serves UI + API; login works; a branch can be created, simulated against real backfilled candles, and rendered.
- `POST /api/cron/collect` populates observations against a provisioned Supabase instance.
- Deployed to Vercel with Supabase provisioned, envs set, and the URL responding behind the password gate.
