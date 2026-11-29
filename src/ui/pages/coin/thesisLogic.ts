import type { ThesisCheck } from '../../../shared/intel'
import type { EvidencePolarity, LedgerClaim, LedgerEvidence, LedgerThesis, ThesisMemory, ThesisRevision } from '../../../shared/thesisLedger'
import type { Tone } from '../../components'
import { fmtDur, fmtUsdCompact, MINUS } from '../../lib/format'
import type { ThesisListItem } from '../../lib/thesis'

// THESIS panel logic (coin page) and the queue marker. Pure: no I/O, `now` is injected. Facts only: the server
// evaluates every check against the tape; nothing here sets or judges a status.

const DASH = '—'
const OP: Record<string, string> = { '>': '>', '>=': '≥', '<': '<', '<=': '≤' }

/** A number as written for a human: thousands kept, at most 6 significant digits, typographic minus. */
export function fmtNum(n: number): string {
  const s = Number(n.toPrecision(6)).toString()
  return s.startsWith('-') ? MINUS + s.slice(1) : s
}

/** An observed value (number, string or null) as text. */
export function fmtValue(v: number | string | null | undefined): string {
  if (v == null) return DASH
  return typeof v === 'number' ? fmtNum(v) : v
}

/** The compact human rendering of a check: `BTC price > 100000`, `ETH funding positive`, `SOL OI ≥ 5% over 24h`. */
export function checkText(c: ThesisCheck): string {
  switch (c.kind) {
    case 'metric_threshold':
      return `${c.series} ${OP[c.op]} ${fmtNum(c.value)}`
    case 'price_vs_level':
      return `${c.asset} price ${OP[c.op]} ${fmtNum(c.level)}`
    case 'funding_sign':
      return `${c.asset} funding ${c.sign}`
    case 'oi_change':
      return `${c.asset} OI ${OP[c.op]} ${fmtNum(c.pct)}% over ${c.window_h}h${c.price_dir ? ` with price ${c.price_dir}` : ''}`
    case 'event_exists':
      return `event “${c.query}” within ${c.since_h}h`
    case 'price_held':
      return `${c.asset} every 1h close ${OP[c.op]} ${fmtNum(c.level)} for ${c.window_h}h`
    case 'vs_btc':
      return `${c.asset} vs BTC ${OP[c.op]} ${fmtNum(c.pct)} pts over ${c.window_h}h`
    case 'funding_z':
      return `${c.asset} funding z ${OP[c.op]} ${fmtNum(c.z)} (${c.lookback_h}h lookback)`
    case 'liquidations':
      return `${c.asset} ${c.side} liquidations ${OP[c.op]} ${fmtUsdCompact(c.usd)} over ${c.window_h}h`
    case 'unknown':
      return c.reason ? `not checkable: ${c.reason}` : 'not checkable'
  }
}

/** `3h`, `2d`; a dash when the time is missing or does not parse. */
export function ageShort(iso: string | null | undefined, now: number): string {
  if (!iso) return DASH
  const ms = now - Date.parse(iso)
  return Number.isFinite(ms) ? fmtDur(ms / 1000).toLowerCase() : DASH
}

/** A claim is "bad" when its check says the thesis is wrong or the claim failed. */
export const isTriggered = (c: LedgerClaim): boolean => c.kind === 'invalidation' && c.status === 'triggered'
export const isContradicted = (c: LedgerClaim): boolean => c.kind === 'claim' && c.status === 'contradicted'

const RANK: Record<string, number> = { triggered: 0, contradicted: 1, unknown: 2, supported: 3, clear: 3 }

export interface ClaimGroups {
  claims: LedgerClaim[]
  wrongIf: LedgerClaim[]
}

/** Live claims split into the claims table and the WRONG IF group; bad statuses first, stable otherwise. */
export function groupClaims(all: readonly LedgerClaim[]): ClaimGroups {
  const live = all.filter((c) => c.retiredRev == null)
  const sort = (xs: LedgerClaim[]) => xs.map((c, i) => [c, i] as const).sort((a, b) => (RANK[a[0].status] ?? 9) - (RANK[b[0].status] ?? 9) || a[1] - b[1]).map(([c]) => c)
  return { claims: sort(live.filter((c) => c.kind === 'claim')), wrongIf: sort(live.filter((c) => c.kind === 'invalidation')) }
}

export function chipTone(status: LedgerClaim['status']): Tone {
  switch (status) {
    case 'supported':
    case 'clear':
      return 'green'
    case 'contradicted':
    case 'triggered':
      return 'red'
    default:
      return 'gray'
  }
}

export const stanceTone = (s: ThesisRevision['stance']): Tone => (s === 'long' ? 'green' : s === 'short' ? 'red' : 'gray')
export const statusTone = (s: LedgerThesis['status']): Tone => (s === 'open' ? 'info' : s === 'invalidated' ? 'red' : 'gray')

export const POLARITY: Record<EvidencePolarity, { mark: string; label: string; tone: Tone }> = {
  confirms: { mark: '+', label: 'confirms', tone: 'green' },
  contradicts: { mark: MINUS, label: 'contradicts', tone: 'red' },
  neutral: { mark: '·', label: 'neutral', tone: 'gray' },
}

/** `rev 3 · updated 2h ago · by agent`. */
export function thesisMetaLine(t: Pick<LedgerThesis, 'updatedAt'>, head: Pick<ThesisRevision, 'rev' | 'author'>, now: number): string {
  return `rev ${head.rev} · updated ${ageShort(t.updatedAt, now)} ago · by ${head.author}`
}

/** `last <value> · 5m ago`; `not checked yet` before the first check. */
export function observedText(c: Pick<LedgerClaim, 'lastValue' | 'checkedAt'>, now: number): string {
  return c.checkedAt ? `${fmtValue(c.lastValue)} · ${ageShort(c.checkedAt, now)} ago` : 'not checked yet'
}

/** The invalidations that fired, for the INVALIDATED banner (empty when the thesis was closed or invalidated by hand). */
export const triggeredClaims = (claims: readonly LedgerClaim[]): LedgerClaim[] => claims.filter((c) => c.retiredRev == null && isTriggered(c))

/** True when anything on the thesis needs a look: invalidated, a triggered invalidation or a contradicted claim. */
export const needsAttention = (status: LedgerThesis['status'], claims: readonly LedgerClaim[]): boolean => status === 'invalidated' || claims.some((c) => c.retiredRev == null && (isTriggered(c) || isContradicted(c)))

/** Evidence newest first (by `at`; ties keep the server order). */
export function sortEvidence(ev: readonly LedgerEvidence[]): LedgerEvidence[] {
  return ev.map((e, i) => [e, i] as const).sort((a, b) => Date.parse(b[0].at) - Date.parse(a[0].at) || a[1] - b[1]).map(([e]) => e)
}

/** The claim text an evidence row attaches to; null for evidence about the thesis as a whole (or a retired claim not in the list). */
export function evidenceClaimText(e: LedgerEvidence, claims: readonly LedgerClaim[]): string | null {
  return e.claimId ? (claims.find((c) => c.id === e.claimId)?.text ?? null) : null
}

/** A link to an existing page for a record pointer; null when the table has no page. */
export function recordLink(e: Extract<LedgerEvidence, { kind: 'record' }>, coin: string): string | null {
  return e.source.table === 'agent_records' ? `/moves?coin=${encodeURIComponent(coin)}` : null
}

/** Only http(s) URLs become links (a defence in depth; the server already requires https). */
export const safeHref = (url: string): string | null => (/^https?:\/\//i.test(url) ? url : null)

export const memoryAttention = (m: ThesisMemory): boolean => needsAttention(m.thesis.status, m.claims)

// ── queue marker ──
export interface ThesisMark {
  stance: ThesisRevision['stance']
  status: LedgerThesis['status']
  warn: boolean
}
const RECENT_MS = 7 * 86_400_000

/**
 * One mark per asset coin from the list call: open theses, plus ones invalidated within a week. When a coin has both,
 * the open one wins. Themes and closed theses are not marked.
 */
export function thesisMarks(items: readonly ThesisListItem[], now: number): Map<string, ThesisMark> {
  const out = new Map<string, ThesisMark>()
  for (const { thesis: t, head, claims } of items) {
    if (t.subject.kind !== 'asset') continue
    if (t.status === 'closed') continue
    if (t.status === 'invalidated' && !(now - Date.parse(t.updatedAt) <= RECENT_MS)) continue
    const prev = out.get(t.subject.key)
    if (prev && prev.status === 'open') continue
    out.set(t.subject.key, { stance: t.stance ?? head.stance, status: t.status, warn: needsAttention(t.status, claims) })
  }
  return out
}

export function markText(m: ThesisMark): string {
  return `${m.stance}${m.status === 'invalidated' ? ' · invalidated' : ''}`
}
