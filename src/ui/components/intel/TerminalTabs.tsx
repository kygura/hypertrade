import type { SegmentOption } from '../Segmented'
import { SectionTabs } from '../SectionTabs'

// TerminalTabs — the TRADE tab row (docs/RESEARCH.md "Nav"): DESK, ORDER, JOURNAL. A
// SectionTabs wrapper: sticky under the top bar, path-based. No count suffixes (a fetch per route).

export type TerminalTab = 'journal' | 'order' | 'desk'

export const TERMINAL_TABS: readonly (SegmentOption<TerminalTab> & { path: string; title: string })[] = [
  { value: 'desk', path: '/desk', label: 'DESK', short: 'DESK', title: 'agent team, governor and paper book' },
  { value: 'order', path: '/order', label: 'ORDER', short: 'ORDR', title: 'preview and place a Desk order' },
  { value: 'journal', path: '/journal', label: 'JOURNAL', short: 'JRNL', title: 'what my trades say' },
]

/** The TRADE-family tab a path belongs to, or null outside the family. */
export function terminalTabOf(pathname: string): TerminalTab | null {
  for (const t of TERMINAL_TABS) {
    if (pathname === t.path || pathname.startsWith(`${t.path}/`)) return t.value
  }
  return null
}

/** True on every route of the TRADE family (the shell's TRADE entry is active there). */
export function isTerminalPath(pathname: string): boolean {
  return terminalTabOf(pathname) !== null
}

export function TerminalTabs() {
  return (
    <SectionTabs
      label="trade sections"
      tabs={TERMINAL_TABS.map((t) => ({
        to: t.path,
        label: t.label,
        short: t.short,
        title: t.title,
        match: (p) => terminalTabOf(p) === t.value,
      }))}
    />
  )
}
