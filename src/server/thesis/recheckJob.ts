import type { LedgerClaim, LedgerEvidence, LedgerThesis } from "../../shared/thesisLedger.js";
import type { Notifier } from "../desk/notify.js";
import { isAdvice } from "../intel/numbers.js";
import { sendIntel } from "../intel/notify.js";
import { recheck, type LedgerDeps, type RecheckEvalDeps } from "./ledger.js";
import type { ThesisStore } from "./store.js";

// The scheduled pass over the thesis ledger (POST /api/cron/thesis-recheck, every 15 min; routes/cronThesis.ts):
// rechecks every open thesis from its saved checks and sends one informational push per thesis whose claims newly
// broke (each break once: the claim's durable alert mark, set after a delivered send). Code only, no LLM. One thesis
// failing never stops the others; a failed send is an error.

export interface RecheckOpenDeps extends LedgerDeps {
  store: ThesisStore;
  evalDeps: RecheckEvalDeps;
  /** Where a break goes; absent → no push. */
  notifier?: Notifier;
  log?: (...a: unknown[]) => void;
}

export interface RecheckOpenResult {
  checked: number;
  flips: number;
  invalidated: number;
  alerts: number;
  errors: Array<{ thesisId: string; error: string }>;
}

const subjectLabel = (t: LedgerThesis) => (t.subject.kind === "asset" ? t.subject.key : `theme ${t.subject.key}`);

/** Recently invalidated theses still scanned for an unsent alert (the pass that invalidated them may have failed to send). */
const INVALIDATED_RETRY = 20;

type TapeEvidence = Extract<LedgerEvidence, { kind: "tape" }>;
/** A break not yet alerted, with the tape row that recorded it (null when none is on the thesis). */
export interface PendingBreak {
  claim: LedgerClaim;
  tape: TapeEvidence | null;
}

/**
 * The push for a thesis's unalerted breaks (ThesisStore.pendingAlerts), or null when there are none. An invalidated
 * thesis is named in the title. Facts only: subject, claim text, observed value, source, time. Pure.
 */
export function breakAlert(thesis: LedgerThesis, pending: readonly PendingBreak[]): { title: string; lines: string[] } | null {
  if (!pending.length) return null;
  const subject = subjectLabel(thesis);
  const lines = pending.map(({ claim: c, tape }) => {
    const text = isAdvice(c.text) ? `a ${c.kind === "invalidation" ? "invalidation" : "claim"} of the ${subject} thesis` : c.text;
    const value = tape?.source.value ?? c.lastValue;
    const where = [tape?.source.source.label, tape?.source.ts].filter(Boolean).join(", ");
    return `${c.kind === "invalidation" ? "Invalidation triggered" : "Claim contradicted"}: ${text}. Observed ${value ?? "n/a"}${where ? ` (${where})` : ""}`;
  });
  return { title: thesis.status === "invalidated" ? `Thesis invalidated: ${subject}` : `Thesis claim broke: ${subject}`, lines };
}

/** Sends the thesis's unalerted breaks in one push and marks them only once it was delivered. Throws when the send failed. */
async function alertPending(deps: RecheckOpenDeps & { notifier: Notifier }, thesis: LedgerThesis): Promise<boolean> {
  const claims = await deps.store.pendingAlerts(thesis.id);
  if (!claims.length) return false;
  const tapes = (await deps.store.listEvidence(thesis.id, { limit: 50 })).filter((e): e is TapeEvidence => e.kind === "tape" && e.polarity === "contradicts");
  const pending = claims.map((claim) => ({ claim, tape: tapes.find((e) => e.claimId === claim.id) ?? null }));
  const alert = breakAlert(thesis, pending);
  if (!alert) return false;
  if (!(await sendIntel(deps.notifier, alert)).length) throw new Error("alert send failed; retried next pass");
  const at = deps.now().toISOString();
  for (const { claim } of pending) await deps.store.markAlerted(claim.id, claim.status, at);
  return true;
}

/**
 * Rechecks every open thesis, then pushes each unalerted break once. "Alerted" is durable (the claim's alert mark),
 * written only after a delivered send: a failed send is an error and is retried next pass, a pass that crashed
 * between writes still alerts, and a break already pushed is never pushed again until the claim heals and breaks
 * anew. Recently invalidated theses are scanned too, for an invalidation whose push failed. Never throws for one
 * thesis; a listing failure throws. A notifier with no channels sends (and marks) nothing.
 */
export async function recheckOpenTheses(deps: RecheckOpenDeps): Promise<RecheckOpenResult> {
  const out: RecheckOpenResult = { checked: 0, flips: 0, invalidated: 0, alerts: 0, errors: [] };
  const fail = (thesisId: string, e: unknown) => {
    const error = e instanceof Error ? e.message : String(e);
    out.errors.push({ thesisId, error });
    (deps.log ?? console.error)(`[thesis] recheck ${thesisId} failed:`, error);
  };
  const notifier = deps.notifier?.channels.length ? deps.notifier : null;
  const alerted = new Set<string>();
  const alert = async (t: LedgerThesis) => {
    if (!notifier || alerted.has(t.id)) return;
    alerted.add(t.id);
    if (await alertPending({ ...deps, notifier }, t)) out.alerts++;
  };
  for (const t of await deps.store.listOpen()) {
    try {
      const r = await recheck(deps.store, t.id, deps.evalDeps, deps);
      out.checked++;
      out.flips += r.flips.length;
      if (r.invalidated) out.invalidated++;
      await alert(r.thesis);
    } catch (e) {
      fail(t.id, e);
    }
  }
  if (notifier) {
    for (const t of await deps.store.list({ status: "invalidated", limit: INVALIDATED_RETRY })) {
      try {
        await alert(t);
      } catch (e) {
        fail(t.id, e);
      }
    }
  }
  return out;
}
