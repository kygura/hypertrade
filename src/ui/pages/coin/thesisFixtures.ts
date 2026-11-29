import { ThesisMemorySchema, type ThesisMemory } from '../../../shared/thesisLedger'

// Thesis-ledger fixtures parsed with the shared schema (a contract drift fails here first). Test-only.
export const T_NOW = Date.parse('2026-11-11T15:00:00.000Z')

export function memory(over: { status?: 'open' | 'invalidated' | 'closed'; invalidationStatus?: 'clear' | 'triggered' | 'unknown' } = {}): ThesisMemory {
  const status = over.status ?? 'open'
  const inv = over.invalidationStatus ?? 'clear'
  const base = { thesisId: 't1', retiredRev: null, addedRev: 1 }
  return ThesisMemorySchema.parse({
    thesis: { id: 't1', subject: { kind: 'asset', key: 'HYPE' }, status, stance: 'long', headRev: 3, createdAt: '2026-11-09T10:00:00.000Z', updatedAt: '2026-11-11T13:00:00.000Z' },
    head: { thesisId: 't1', rev: 3, at: '2026-11-11T13:00:00.000Z', author: 'agent', runId: 'run-9', stance: 'long', summary: 'Crowded shorts into a buyback bid.', reason: 'Funding flipped negative; added a funding claim.' },
    claims: [
      { ...base, id: 'c1', kind: 'claim', text: 'Funding stays negative', check: { kind: 'funding_sign', asset: 'HYPE', sign: 'negative' }, status: 'contradicted', checkedAt: '2026-11-11T14:55:00.000Z', lastValue: 0.0001 },
      { ...base, id: 'c2', kind: 'claim', text: 'Open interest keeps building', check: { kind: 'oi_change', asset: 'HYPE', window_h: 24, op: '>=', pct: 5 }, status: 'supported', checkedAt: '2026-11-11T14:55:00.000Z', lastValue: 7.2 },
      { ...base, id: 'i1', kind: 'invalidation', text: 'Loses the weekly low', check: { kind: 'price_vs_level', asset: 'HYPE', op: '<', level: 38.5 }, status: inv, checkedAt: '2026-11-11T14:55:00.000Z', lastValue: inv === 'triggered' ? 37.9 : 42.18 },
    ],
    revisions: [
      { thesisId: 't1', rev: 3, at: '2026-11-11T13:00:00.000Z', author: 'agent', runId: 'run-9', stance: 'long', summary: 'Crowded shorts into a buyback bid.', reason: 'Funding flipped negative; added a funding claim.' },
      { thesisId: 't1', rev: 1, at: '2026-11-09T10:00:00.000Z', author: 'operator', runId: null, stance: 'neutral', summary: 'Watching.', reason: 'Opened by hand.' },
    ],
    evidence: [
      { id: 'e1', thesisId: 't1', claimId: 'c1', kind: 'web', polarity: 'contradicts', at: '2026-11-10T09:00:00.000Z', runId: null, note: '', dedupeKey: 'a', source: { url: 'https://example.com/a', ts: null, title: 'Buyback report', observed: true } },
      { id: 'e2', thesisId: 't1', claimId: null, kind: 'tape', polarity: 'confirms', at: '2026-11-11T12:00:00.000Z', runId: null, note: '', dedupeKey: 'b', source: { value: 7.2, source: { label: 'hl oi' }, ts: '2026-11-11T12:00:00.000Z' } },
      { id: 'e3', thesisId: 't1', claimId: null, kind: 'record', polarity: 'neutral', at: '2026-11-11T11:00:00.000Z', runId: null, note: '', dedupeKey: 'c', source: { table: 'agent_records', id: 'rec-1' } },
    ],
  })
}
