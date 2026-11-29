import { SectionTabs, tabMatches, type SectionTab } from '../SectionTabs'

// MarketTabs — the first family's row (docs/RESEARCH.md "Nav"): QUEUE, MOVES and HTF. The coin page
// (`/coin/:coin`) stays on the QUEUE tab.

export const MARKET_TABS: readonly SectionTab[] = [
  { to: '/queue', label: 'QUEUE', short: 'QUE', match: (p) => p === '/queue' || p.startsWith('/coin/') },
  { to: '/moves', label: 'MOVES', short: 'MOVE' },
  { to: '/htf', label: 'HTF', short: 'HTF' },
]

/** True on every route of the MOVES family, hidden pages and drills included. */
export function isMarketPath(pathname: string): boolean {
  return MARKET_TABS.some((t) => tabMatches(t, pathname))
}

export function MarketTabs() {
  return <SectionTabs label="market sections" tabs={MARKET_TABS} />
}
