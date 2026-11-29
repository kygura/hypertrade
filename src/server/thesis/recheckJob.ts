import type { LedgerThesis } from "../../shared/thesisLedger.js";
import type { Notifier } from "../desk/notify.js";
import { isAdvice } from "../intel/numbers.js";
import { sendIntel } from "../intel/notify.js";
import { recheck, type LedgerDeps, type RecheckEvalDeps, type RecheckResult } from "./ledger.js";
import type { ThesisStore } from "./store.js";

// The scheduled pass over the thesis ledger (POST /api/cron/thesis-recheck, every 15 min; routes/cronThesis.ts):
// rechecks every open thesis from its saved checks and sends one informational push per thesis whose claims newly
// broke. Code only, no LLM. One thesis failing never stops the others.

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

/**
 * The push for one recheck, or null. Only flips to contradicted / triggered that wrote their tape row this pass
 * count (`evidenceId` set: the ledger's flip-only, deduped write), so a second pass over the same reading sends
 * nothing; an invalidation is named in the title. Facts only: subject, claim text, observed value, source, time.
 * `sources` maps an evidence id to its source label. Pure.
 */
export function flipAlert(r: RecheckResult, sources: ReadonlyMap<string, string>): { title: string; lines: string[] } | null {
  // A triggered claim behind this pass's invalidation is named even when its row was written by an earlier, cut pass.
  const broke = r.flips.filter((f) => (f.to === "contradicted" || f.to === "triggered") && (f.evidenceId !== null || (r.invalidated && r.invalidatedBy.includes(f.claimId))));
  if (!broke.length && !r.invalidated) return null;
  const subject = subjectLabel(r.thesis);
  const lines = broke.map((f) => {
    const text = isAdvice(f.text) ? `a ${f.kind === "invalidation" ? "invalidation" : "claim"} of the ${subject} thesis` : f.text;
    const where = [f.evidenceId ? sources.get(f.evidenceId) : undefined, f.ts].filter(Boolean).join(", ");
    return `${f.kind === "invalidation" ? "Invalidation triggered" : "Claim contradicted"}: ${text}. Observed ${f.value ?? "n/a"}${where ? ` (${where})` : ""}`;
  });
  if (!lines.length) lines.push(`Invalidated at ${r.checkedAt}`);
  return { title: r.invalidated ? `Thesis invalidated: ${subject}` : `Thesis claim broke: ${subject}`, lines };
}

/** Rechecks every open thesis and pushes each break once. Never throws for one thesis; a listing failure throws. */
export async function recheckOpenTheses(deps: RecheckOpenDeps): Promise<RecheckOpenResult> {
  const out: RecheckOpenResult = { checked: 0, flips: 0, invalidated: 0, alerts: 0, errors: [] };
  for (const t of await deps.store.listOpen()) {
    try {
      const r = await recheck(deps.store, t.id, deps.evalDeps, deps);
      out.checked++;
      out.flips += r.flips.length;
      if (r.invalidated) out.invalidated++;
      if (!deps.notifier) continue;
      const ids = new Set(r.flips.flatMap((f) => (f.evidenceId ? [f.evidenceId] : [])));
      const sources = new Map<string, string>();
      if (ids.size) {
        for (const e of await deps.store.listEvidence(t.id, { limit: 50 })) if (ids.has(e.id) && e.kind === "tape") sources.set(e.id, e.source.source.label);
      }
      const alert = flipAlert(r, sources);
      if (alert && (await sendIntel(deps.notifier, alert)).length) out.alerts++;
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      out.errors.push({ thesisId: t.id, error });
      (deps.log ?? console.error)(`[thesis] recheck ${t.id} failed:`, error);
    }
  }
  return out;
}
