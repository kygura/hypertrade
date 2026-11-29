import { randomUUID } from "node:crypto";
import type { AgentRecord } from "../../shared/agentRecords.js";
import type { ExtremeRecord } from "../../shared/extremes.js";
import { THESIS_LIMITS, type EvidencePolarity, type LedgerEvidence, type ThesisStance } from "../../shared/thesisLedger.js";
import type { ThesisStore } from "./store.js";

// Bridges from the app's other autonomous outputs into the thesis ledger: an agent record (moves agent) or an
// extremes verdict about a coin with an OPEN asset thesis becomes a `record` evidence row pointing at the stored
// row. Never opens a thesis; no open thesis is a no-op. Deduped per (thesis, record, step) by the evidence key.
// Code only, no LLM. The hooks catch and log: a ledger failure never breaks the moves loop or the verdict route.

export interface BridgeDeps {
  store: ThesisStore;
  now(): Date;
  id?(): string;
  log?: (...a: unknown[]) => void;
}

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Polarity of a closed agent record's outcome against the thesis stance. The record "held" when it was graded a hit
 * (a falsified record is a miss); its outcome agrees with the stance when (same direction) === held. A neutral
 * stance, a record with no direction or no grade, or a status that is not a close says nothing: neutral. Pure.
 */
export function recordOutcomePolarity(stance: ThesisStance, r: Pick<AgentRecord, "direction" | "status" | "grade">): EvidencePolarity {
  if (stance === "neutral" || r.direction === null || r.grade === null) return "neutral";
  if (r.status !== "graded" && r.status !== "falsified") return "neutral";
  const held = r.status === "graded" && r.grade.hit;
  return (r.direction === stance) === held ? "confirms" : "contradicts";
}

/** The step of a record the ledger cites: its creation (a claim with sources) or its close. Null: nothing to cite. */
function recordStep(r: AgentRecord): "created" | "graded" | "falsified" | null {
  if (r.status === "open") return r.claim.trim() && r.grade === null ? "created" : null;
  return r.status === "graded" || r.status === "falsified" ? r.status : null;
}

function outcomeNote(r: AgentRecord): string {
  const g = r.grade;
  if (r.status === "falsified") return `falsified${g?.falsifiedAt ? ` at ${g.falsifiedAt}` : ""}${r.falsifier ? ` (level ${r.falsifier.level}, ${r.falsifier.side})` : ""}: ${r.claim}`;
  if (!g) return `graded with no direction: ${r.claim}`;
  return `graded ${g.hit ? "hit" : "miss"} ${r.direction ?? ""} at ${g.atHours}h, ${g.relPct >= 0 ? "+" : ""}${g.relPct.toFixed(2)}% vs BTC: ${r.claim}`;
}

/** Appends one record row on the coin's open thesis. True when a row was written; false for no thesis or a repeat. */
type RecordRow = Pick<Extract<LedgerEvidence, { kind: "record" }>, "note" | "source" | "dedupeKey"> & { polarity: EvidencePolarity | ((stance: ThesisStance) => EvidencePolarity) };
async function appendRecordRow(deps: BridgeDeps, coin: string, row: RecordRow): Promise<boolean> {
  const thesis = await deps.store.getOpen({ kind: "asset", key: coin });
  if (!thesis) return false;
  const polarity = typeof row.polarity === "function" ? row.polarity(thesis.stance) : row.polarity;
  return deps.store.appendEvidence({
    id: (deps.id ?? randomUUID)(),
    thesisId: thesis.id,
    claimId: null,
    kind: "record",
    polarity,
    at: deps.now().toISOString(),
    runId: null,
    note: clip(row.note.trim(), THESIS_LIMITS.note),
    source: row.source,
    dedupeKey: row.dedupeKey,
  });
}

/**
 * An agent record written or closed: a neutral row with the claim when it is created with a claim, a polarity row
 * (recordOutcomePolarity) when it is graded or falsified. Records with no claim (in flight, no_cause, failed,
 * capped) write nothing. Never throws.
 */
export async function bridgeAgentRecord(deps: BridgeDeps, r: AgentRecord): Promise<boolean> {
  try {
    const step = recordStep(r);
    if (!step) return false;
    const source = { table: "agent_records" as const, id: r.id };
    if (step === "created") return await appendRecordRow(deps, r.coin, { polarity: "neutral", note: r.claim, source, dedupeKey: `record:agent_records:${r.id}:created` });
    return await appendRecordRow(deps, r.coin, { polarity: (stance) => recordOutcomePolarity(stance, r), note: outcomeNote(r), source, dedupeKey: `record:agent_records:${r.id}:closed` });
  } catch (e) {
    (deps.log ?? console.error)(`[thesis] agent record ${r.id} not bridged:`, errText(e));
    return false;
  }
}

/** An extremes verdict stored: one neutral row (a verdict is a take, not a tape fact) on the coin's open thesis. Never throws. */
export async function bridgeExtremeVerdict(deps: BridgeDeps, r: ExtremeRecord): Promise<boolean> {
  const id = `${r.event.key}@${r.event.ts}`;
  try {
    const v = r.verdict;
    if (!v) return false;
    const head = `${v.stance}${v.direction ? ` ${v.direction}` : ""}${v.killPx != null ? ` kill ${v.killPx}` : ""} on ${r.event.kind} ${r.event.side}`;
    return await appendRecordRow(deps, r.event.coin, { polarity: "neutral", note: `${head}: ${v.cause}`, source: { table: "extreme_events", id: clip(id, 200) }, dedupeKey: clip(`record:extreme_events:${id}`, 300) });
  } catch (e) {
    (deps.log ?? console.error)(`[thesis] extremes verdict ${id} not bridged:`, errText(e));
    return false;
  }
}
