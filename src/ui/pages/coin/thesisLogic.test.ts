import { describe, expect, test } from 'bun:test'
import { checkText, fmtNum, groupClaims, markText, memoryAttention, needsAttention, observedText, recordLink, safeHref, sortEvidence, thesisMarks, thesisMetaLine, triggeredClaims, evidenceClaimText } from './thesisLogic'
import { memory, T_NOW } from './thesisFixtures'
import { markableTheses, THESIS_LIST_LIMIT, type ThesisListItem } from '../../lib/thesis'

describe('checkText', () => {
  test('renders each check kind', () => {
    expect(checkText({ kind: 'price_vs_level', asset: 'BTC', op: '>=', level: 100000 })).toBe('BTC price ≥ 100000')
    expect(checkText({ kind: 'funding_sign', asset: 'ETH', sign: 'positive' })).toBe('ETH funding positive')
    expect(checkText({ kind: 'oi_change', asset: 'SOL', window_h: 24, op: '<', pct: -5 })).toBe('SOL OI < −5% over 24h')
    expect(checkText({ kind: 'metric_threshold', series: 'dxy', op: '<=', value: 99.5 })).toBe('dxy ≤ 99.5')
    expect(checkText({ kind: 'event_exists', query: 'ETF approval', since_h: 48 })).toBe('event “ETF approval” within 48h')
    expect(checkText({ kind: 'oi_change', asset: 'SOL', window_h: 72, op: '>=', pct: 10, price_dir: 'up' })).toBe('SOL OI ≥ 10% over 72h with price up')
    expect(checkText({ kind: 'price_held', asset: 'HYPE', op: '>', level: 42, window_h: 12 })).toBe('HYPE every 1h close > 42 for 12h')
    expect(checkText({ kind: 'vs_btc', asset: 'ETH', window_h: 72, op: '>', pct: 5 })).toBe('ETH vs BTC > 5 pts over 72h')
    expect(checkText({ kind: 'vs_btc', asset: 'ETH', window_h: 24, op: '<', pct: -2.5 })).toBe('ETH vs BTC < −2.5 pts over 24h')
    expect(checkText({ kind: 'funding_z', asset: 'BTC', lookback_h: 336, op: '>=', z: 2 })).toBe('BTC funding z ≥ 2 (336h lookback)')
    expect(checkText({ kind: 'liquidations', asset: 'SOL', side: 'long', window_h: 24, op: '>', usd: 5_000_000 })).toBe('SOL long liquidations > $5M over 24h')
    expect(checkText({ kind: 'unknown' })).toBe('not checkable')
    expect(checkText({ kind: 'unknown', reason: 'no series' })).toBe('not checkable: no series')
  })
  test('fmtNum trims noise', () => expect(fmtNum(0.1 + 0.2)).toBe('0.3'))
})

describe('groupClaims', () => {
  const m = memory()
  test('splits claims from WRONG IF and puts contradicted first', () => {
    const g = groupClaims(m.claims)
    expect(g.claims.map((c) => c.id)).toEqual(['c1', 'c2'])
    expect(g.wrongIf.map((c) => c.id)).toEqual(['i1'])
  })
  test('drops retired claims', () => {
    const g = groupClaims(m.claims.map((c) => (c.id === 'c2' ? { ...c, retiredRev: 3 } : c)))
    expect(g.claims.map((c) => c.id)).toEqual(['c1'])
  })
  test('a triggered invalidation sorts first among invalidations', () => {
    const two = [...m.claims, { ...m.claims[2]!, id: 'i2', kind: 'invalidation' as const, status: 'triggered' as const }]
    expect(groupClaims(two).wrongIf.map((c) => c.id)).toEqual(['i2', 'i1'])
  })
})

describe('status helpers', () => {
  test('triggeredClaims and needsAttention', () => {
    expect(triggeredClaims(memory().claims)).toEqual([])
    expect(triggeredClaims(memory({ invalidationStatus: 'triggered' }).claims).map((c) => c.id)).toEqual(['i1'])
    expect(memoryAttention(memory())).toBe(true) // c1 is contradicted
    expect(needsAttention('open', memory().claims.filter((c) => c.id === 'c2'))).toBe(false)
    expect(needsAttention('invalidated', [])).toBe(true)
  })
  test('lines', () => {
    const m = memory()
    expect(thesisMetaLine(m.thesis, m.head, T_NOW)).toBe('rev 3 · updated 2h ago · by agent')
    expect(observedText({ lastValue: 7.2, checkedAt: '2026-11-11T14:55:00.000Z' }, T_NOW)).toBe('7.2 · 5m ago')
    expect(observedText({ lastValue: null, checkedAt: null }, T_NOW)).toBe('not checked yet')
  })
})

describe('evidence', () => {
  const m = memory()
  test('newest first; attaches claim text when claimId is set', () => {
    const s = sortEvidence(m.evidence)
    expect(s.map((e) => e.id)).toEqual(['e2', 'e3', 'e1'])
    expect(evidenceClaimText(s[2]!, m.claims)).toBe('Funding stays negative')
    expect(evidenceClaimText(s[0]!, m.claims)).toBeNull()
  })
  test('record link only for tables with a page; safeHref rejects non-http', () => {
    const rec = m.evidence.find((e) => e.kind === 'record')!
    if (rec.kind !== 'record') throw new Error('fixture')
    expect(recordLink(rec, 'HYPE')).toBe('/moves?coin=HYPE')
    expect(recordLink({ ...rec, source: { table: 'extreme_events', id: 'x' } }, 'HYPE')).toBeNull()
    expect(safeHref('javascript:alert(1)')).toBeNull()
    expect(safeHref('https://a.b/c')).toBe('https://a.b/c')
  })
})

describe('thesisMarks', () => {
  const item = (coin: string, status: 'open' | 'invalidated' | 'closed', updatedAt: string, kind: 'asset' | 'theme' = 'asset'): ThesisListItem => {
    const m = memory({ status })
    return { thesis: { ...m.thesis, id: `${coin}-${status}`, subject: kind === 'asset' ? { kind, key: coin } : { kind, key: coin.toLowerCase() }, updatedAt }, head: m.head, claims: m.claims.filter((c) => c.id === 'c2') }
  }
  test('marks open and recently invalidated asset theses only', () => {
    const marks = thesisMarks(
      [item('HYPE', 'open', '2026-11-11T13:00:00.000Z'), item('ETH', 'invalidated', '2026-11-10T00:00:00.000Z'), item('SOL', 'invalidated', '2026-10-01T00:00:00.000Z'), item('BTC', 'closed', '2026-11-11T00:00:00.000Z'), item('macro', 'open', '2026-11-11T00:00:00.000Z', 'theme')],
      T_NOW,
    )
    expect([...marks.keys()].sort()).toEqual(['ETH', 'HYPE'])
    expect(marks.get('HYPE')).toEqual({ stance: 'long', status: 'open', warn: false })
    expect(marks.get('ETH')?.warn).toBe(true)
    expect(markText(marks.get('ETH')!)).toBe('long · invalidated')
  })
  test('an open thesis wins over an invalidated one for the same coin', () => {
    const marks = thesisMarks([item('HYPE', 'invalidated', '2026-11-11T00:00:00.000Z'), item('HYPE', 'open', '2026-11-11T13:00:00.000Z')], T_NOW)
    expect(marks.get('HYPE')?.status).toBe('open')
  })
  test('the queue asks per status, so a full page of other theses never hides an open one', async () => {
    const asked: Array<string | undefined> = []
    // The ledger as one mixed list: 200 newer closed theses, then the open HYPE and an invalidated ETH.
    const all = [...Array.from({ length: 200 }, (_, i) => item(`C${i}`, 'closed', '2026-11-11T13:30:00.000Z')), item('HYPE', 'open', '2026-11-01T00:00:00.000Z'), item('ETH', 'invalidated', '2026-11-10T00:00:00.000Z')]
    const list = async (o: { status?: 'open' | 'invalidated' | 'closed'; limit?: number } = {}) => {
      asked.push(o.status)
      return { items: all.filter((x) => !o.status || x.thesis.status === o.status).slice(0, o.limit ?? THESIS_LIST_LIMIT) }
    }
    const marks = thesisMarks((await markableTheses(list)).items, T_NOW)
    expect(asked.sort()).toEqual(['invalidated', 'open'])
    expect([...marks.keys()].sort()).toEqual(['ETH', 'HYPE'])
    expect([...thesisMarks((await list()).items, T_NOW).keys()]).toEqual([]) // what one unfiltered page saw
  })
})
