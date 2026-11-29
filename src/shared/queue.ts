import { z } from "zod";
import { AgentRecordSchema } from "./agentRecords.js";
import { AssetSchema } from "./intel.js";

// Queue contract (docs/SPEC.md § Queue): one short list of what deserves the trader's look, merged from the moves
// triage queue, ready platform opportunities, landed radar calls, pushed novelty extremes and the last 24 h of thesis
// ledger changes (an invalidation, a broken claim, an agent stance change); one item per coin per
// UTC day, under one daily attention budget (MOVES_TRIAGE_DAILY) shared by every source. A catalogue rule or a signal
// definition in zone, and a novelty hit that was not pushed, never list a coin: they join a listed coin as witnesses
// (score 0). Facts only, never a verdict. Server
// (src/server/queue/merge.ts, src/server/routes/queue.ts) and UI (src/ui/lib/queue.ts) both import this file.

const Iso = z.string().datetime({ offset: true });
const Num = z.number().finite();
const Count = z.number().int().nonnegative();
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "invalid day");

export const QUEUE_SOURCES = ["thesis", "moves", "opportunity", "radar", "novelty", "rule", "definition"] as const;
const QueueSourceSchema = z.enum(QUEUE_SOURCES);
export type QueueSource = z.infer<typeof QueueSourceSchema>;

/** `new`: not yet handled. `acted`: the operator decided a part today (an opportunity approved or rejected). `dismissed`: hidden for the day. */
const QUEUE_STATES = ["new", "acted", "dismissed"] as const;
const QueueStateSchema = z.enum(QUEUE_STATES);
export type QueueState = z.infer<typeof QueueStateSchema>;

/** `${day}:${coin}`: the shape of a triage item id, so a queue dismissal and the coin's triage item share a key. */
export const queueItemId = (day: string, coin: string) => `${day}:${coin}`;

/** The day and coin of a queue item id, or null. The coin may carry a dex prefix (`xyz:TSLA`). */
export function parseQueueItemId(id: string): { day: string; coin: string } | null {
  const m = /^(\d{4}-\d{2}-\d{2}):(.+)$/.exec(id);
  if (!m) return null;
  const coin = AssetSchema.safeParse(m[2]);
  return coin.success ? { day: m[1]!, coin: coin.data } : null;
}

/** One source's reason for the coin to be in the queue. */
const QueuePartSchema = z.object({
  source: QueueSourceSchema,
  /** The source object's own id: triage item id, opportunity uuid, radar call id. */
  ref: z.string().min(1),
  /** The source's own side; null for a moves triage item (its sign is in `reason`). */
  direction: z.enum(["long", "short"]).nullable(),
  /** Facts only, e.g. `residual +6.2% · z +3.1 · 24h · no news in window`, `crowded_short long · ready · net 42 bps`. */
  reason: z.string().min(1).max(200),
  /**
   * 1 = crossed the source's own bar: the triage score (≥ 1 by construction); a ready opportunity, a landed radar call
   * or a pushed novelty extreme is 1. A thesis change is 2 when the operator's view broke (thesis invalidated, an
   * invalidation triggered) and 1 for a claim contradicted or an agent stance change. 0 = a witness: it fired on the coin but does not list it (a rule or definition in
   * zone, a novelty hit that was not pushed).
   */
  score: Num.nonnegative(),
  /** The signal definition this part states (src/server/signals/definitions.ts), so a setup and its daily definition count as one idea; null when none. */
  thesis: z.string().min(1).nullable(),
  /** When the source surfaced it (triage surfacedAt, opportunity createdAt, radar call at). */
  at: Iso,
  /** When the operator decided the source object today (opportunity approved or rejected); null otherwise. */
  actedAt: Iso.nullable(),
  /** The source's own drill-in (UI path), or null. */
  href: z.string().nullable(),
});
export type QueuePart = z.infer<typeof QueuePartSchema>;

export const QueueItemSchema = z.object({
  /** queueItemId(day, coin). */
  id: z.string().min(1),
  day: Day,
  coin: AssetSchema,
  /** The first part's reason (parts are ordered by score, then source order). */
  reason: z.string().min(1).max(200),
  /** Max of the parts' scores. */
  score: Num.nonnegative(),
  /** Distinct ideas among the parts: parts that share a `thesis` count once, every other part counts for itself. */
  ideas: Count,
  /** Earliest `at` of the parts that list the coin (score > 0): the tie-break for the day's budget (strongest first, then earlier); the UI's age reads from it. */
  firstAt: Iso,
  /** Latest `at` of the parts that list the coin. */
  lastAt: Iso,
  state: QueueStateSchema,
  /** Latest of the queue dismissal and the coin's triage dismissal; null when neither. */
  dismissedAt: Iso.nullable(),
  /** At most one per source, highest score first. */
  parts: z.array(QueuePartSchema).min(1).max(QUEUE_SOURCES.length),
  /** The coin's agent record of the day (the triage item's, else the newest); null for a guest or when none. */
  record: AgentRecordSchema.nullable(),
  /** Where to decide: `/coin/:coin`. */
  href: z.string().min(1),
});
export type QueueItem = z.infer<typeof QueueItemSchema>;

const QueueSourceStatusSchema = z.object({
  state: z.enum(["ok", "unavailable"]),
  reason: z.string().nullable(),
  /** Coins this source contributed before the cap. */
  count: Count,
});
export type QueueSourceStatus = z.infer<typeof QueueSourceStatusSchema>;

/** When a moves-pipeline input was produced, and whether it is past twice its job's interval. */
const QueueFreshnessSchema = z.object({ at: Iso, stale: z.boolean() });

export const QueueResponseSchema = z.object({
  asOf: Iso,
  day: Day,
  /** MOVES_TRIAGE_DAILY: items listed per UTC day at most, across every source. */
  cap: Count,
  /** Weaker items past the cap: counted, not listed. */
  overCap: Count,
  sources: z.object({
    thesis: QueueSourceStatusSchema, moves: QueueSourceStatusSchema, opportunity: QueueSourceStatusSchema, radar: QueueSourceStatusSchema,
    novelty: QueueSourceStatusSchema, rule: QueueSourceStatusSchema, definition: QueueSourceStatusSchema,
  }),
  /** Agent investigations run today, the daily cap (MOVES_AGENT_DAILY) and why one cannot run now (null when it can). */
  agentRuns: Count,
  agentCap: Count,
  agentBlockedReason: z.string().nullable(),
  /** Coins scanned in the latest moves run (what /api/moves/triage calls `watched`); 0 when moves is unavailable. */
  watched: Count,
  /**
   * How old the moves list is: the stored 24h moves run (computedAt; stale past 2 h, the job is hourly) and the latest
   * triage pass (at; stale past 30 min, the job runs every 15 min). null when none is stored. The UI states only the
   * stale ones, as one line in the queue header.
   */
  freshness: z.object({ movesRun: QueueFreshnessSchema.nullable(), triage: QueueFreshnessSchema.nullable() }),
  /** Listed items in display order: new, acted, dismissed; then by strength (score, ideas, earlier firstAt, coin). */
  items: z.array(QueueItemSchema),
});
export type QueueResponse = z.infer<typeof QueueResponseSchema>;

export const QueueDismissResponseSchema = z.object({ id: z.string().min(1), dismissedAt: Iso });
export type QueueDismissResponse = z.infer<typeof QueueDismissResponseSchema>;
