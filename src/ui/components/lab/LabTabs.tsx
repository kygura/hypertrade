import { SectionTabs, type SectionTab } from '../SectionTabs'
import { useLabDataOptional } from './LabData'

// LabTabs — the RESEARCH family row (docs/design/README.md §10.9): workflow order
// BOARD · STUDY · RULES · BRANCHES (docs/RESEARCH.md), a SectionTabs wrapper. SEARCH and RUNS are
// hidden from the row (linked from RULES) and show only on their own pages. Sticky under
// the top bar; the row is --subnav-h tall (the lg search form sticks under both). Inside the Lab it reads the
// LabDataProvider (catalogue count); on the board there is no provider, so no Lab load starts.

export type LabTab = 'study' | 'search' | 'runs' | 'catalogue'

export function labTabOf(pathname: string): LabTab {
  if (pathname.startsWith('/lab/study')) return 'study'
  if (pathname.startsWith('/lab/runs/')) return 'search'
  if (pathname.startsWith('/lab/runs')) return 'runs'
  if (pathname.startsWith('/lab/catalogue')) return 'catalogue'
  return 'search'
}

/** Every path of the RESEARCH family: the board `/board`, /lab/* and /branches/*. */
export function isResearchPath(p: string): boolean {
  return p === '/board' || p === '/lab' || p.startsWith('/lab/') || p === '/branches' || p.startsWith('/branches/')
}

export function LabTabs() {
  const data = useLabDataOptional()
  const count = data?.catalogue.data?.length
  const inLab = (tab: LabTab) => (p: string) => p.startsWith('/lab') && labTabOf(p) === tab

  const tabs: SectionTab[] = [
    { to: '/board', label: 'BOARD', short: 'BRD', title: 'live signals with their evidence', match: (p) => p === '/board' },
    { to: '/lab/study', label: 'STUDY', short: 'STDY', title: 'event study: one rule replayed as past trades across coins', match: inLab('study') },
    { to: '/lab/search', label: 'SEARCH', short: 'SRCH', title: 'search for simple rules on one asset', match: inLab('search'), hidden: true },
    { to: '/lab/runs', label: 'RUNS', short: 'RUNS', title: 'stored searches', match: inLab('runs'), hidden: true },
    { to: '/lab/catalogue', label: count != null ? `RULES · ${count}` : 'RULES', short: 'RULE', title: 'the rule catalogue: rules you saved and how they have done since', match: inLab('catalogue') },
    { to: '/branches', label: 'BRANCHES', short: 'BRNCH', title: 'what-if portfolios replayed on past prices', match: (p) => p === '/branches' || p.startsWith('/branches/') },
  ]
  return <SectionTabs label="research sections" tabs={tabs} />
}
