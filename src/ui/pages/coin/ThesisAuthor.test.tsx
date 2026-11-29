import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import type { ThesisDraft, ThesisMemory } from '../../../shared/thesisLedger'
import { ThesisAuthorView, type ThesisAuthorViewProps } from './ThesisAuthor'
import { ThesisPanel, type ThesisFeed } from './ThesisPanel'
import { memory, T_NOW } from './thesisFixtures'

// Render-checks for the operator's write / revise form (react-dom/server, no jsdom): collapsed by default, the edit
// form, busy, error, the preview with CLAIMS and WRONG IF, and confirm disabled when nothing invalidates the view.

const noop = () => {}
const html = (el: React.ReactElement) => renderToStaticMarkup(<MemoryRouter>{el}</MemoryRouter>)
const draft = (over: Partial<ThesisDraft> = {}, inputOver: Partial<ThesisDraft['input']> = {}): ThesisDraft => ({
  input: {
    stance: 'long',
    summary: 'HYPE buybacks absorb supply.',
    reason: 'operator opened the thesis from the coin page',
    addClaims: [
      { kind: 'invalidation', text: 'HYPE loses 30', check: { kind: 'price_vs_level', asset: 'HYPE', op: '<', level: 30 } },
      { kind: 'claim', text: 'Funding stays negative', check: { kind: 'funding_sign', asset: 'HYPE', sign: 'negative' } },
    ],
    retireClaimIds: [],
    ...inputOver,
  },
  left: 0,
  hasInvalidation: true,
  ...over,
})
const view = (over: Partial<ThesisAuthorViewProps> = {}) =>
  html(
    <ThesisAuthorView coin="HYPE" hasThesis={false} text="" stance="neutral" draft={null} busy={null} error={null} onText={noop} onStance={noop} onDraft={noop} onEdit={noop} onConfirm={noop} onCancel={noop} {...over} />,
  )
/** The <button> whose text contains `label`, as markup. */
const button = (out: string, label: string) => out.match(new RegExp(`<button[^>]*>(?:(?!</button>).)*${label}(?:(?!</button>).)*</button>`))?.[0] ?? ''
const tf = (data: { memory: ThesisMemory | null } | null): ThesisFeed => ({ data, loading: false, error: null, offline: null, refetch: noop })

describe('ThesisPanel write / revise control', () => {
  test('read first: collapsed behind one control, WRITE with no thesis, REVISE on an open one', () => {
    const none = html(<ThesisPanel coin="HYPE" feed={tf({ memory: null })} now={T_NOW} />)
    expect(none).toContain('data-action="author"')
    expect(button(none, 'WRITE')).not.toBe('')
    expect(none).not.toContain('<textarea')
    const open = html(<ThesisPanel coin="HYPE" feed={tf({ memory: memory() })} now={T_NOW} />)
    expect(button(open, 'REVISE')).not.toBe('')
    expect(open).not.toContain('data-author')
    expect(html(<ThesisPanel coin="HYPE" feed={tf({ memory: memory({ status: 'closed' }) })} now={T_NOW} />)).toContain('>WRITE<')
  })
  test('no control while loading; opened, the form sits above the thesis and the control is gone', () => {
    expect(html(<ThesisPanel coin="HYPE" feed={{ ...tf(null), loading: true }} now={T_NOW} />)).not.toContain('data-action="author"')
    const out = html(<ThesisPanel coin="HYPE" feed={tf({ memory: memory() })} now={T_NOW} authoring />)
    expect(out).not.toContain('data-action="author"')
    expect(out).toContain('REVISE THE VIEW')
    expect(out.indexOf('data-author="edit"')).toBeLessThan(out.indexOf('data-summary'))
    expect(out).toContain('<option value="long" selected="">long</option>')
  })
})

describe('ThesisAuthorView', () => {
  test('edit: textarea, stance select, preview disabled until there is text', () => {
    const empty = view()
    expect(empty).toContain('YOUR VIEW')
    expect(empty).toMatch(/<textarea[^>]*maxLength="2000"/)
    expect(empty).toContain('<select')
    expect(button(empty, 'PREVIEW CLAIMS')).toMatch(/ disabled=""/)
    expect(button(view({ text: 'HYPE holds' }), 'PREVIEW CLAIMS')).not.toMatch(/ disabled=""/)
  })
  test('drafting: inputs locked, button says so; an error shows under the form', () => {
    const busy = view({ text: 'x', busy: 'draft' })
    expect(busy).toContain('EXTRACTING…')
    expect(busy).toMatch(/<textarea[^>]*disabled/)
    expect(view({ text: 'x', error: 'LLM cap reached' })).toContain('LLM cap reached')
  })
  test('preview: summary, CLAIMS and WRONG IF lines with their checks, not saved yet, confirm enabled', () => {
    const out = view({ draft: draft() })
    expect(out).toContain('PREVIEW · NOT SAVED')
    expect(out).toContain('HYPE buybacks absorb supply.')
    expect(out).toContain('data-preview="claims"')
    expect(out).toContain('Funding stays negative')
    expect(out).toContain('data-preview="wrongif"')
    expect(out).toContain('HYPE loses 30')
    expect(out).toContain('HYPE price &lt; 30')
    expect(out).not.toContain('<textarea')
    expect(out).not.toContain('data-state="no-invalidation"')
    expect(button(out, 'CONFIRM THESIS')).not.toMatch(/ disabled=""/)
    expect(button(view({ draft: draft(), hasThesis: true }), 'CONFIRM REVISION')).not.toBe('')
  })
  test('no invalidation extracted: the preview says so and confirm is disabled', () => {
    const out = view({ draft: draft({ hasInvalidation: false }, { addClaims: [{ kind: 'claim', text: 'Funding stays negative', check: { kind: 'funding_sign', asset: 'HYPE', sign: 'negative' } }] }) })
    expect(out).toContain('data-state="no-invalidation"')
    expect(out).toContain('no invalidation extracted')
    expect(button(out, 'CONFIRM THESIS')).toMatch(/ disabled=""/)
  })
  test('replacing an open thesis and lines past the cap are stated; saving locks both buttons', () => {
    const out = view({ draft: draft({ left: 3 }, { retireClaimIds: ['a', 'b'] }), hasThesis: true })
    expect(out).toContain('replaces the 2 live claims of the current thesis.')
    expect(out).toContain('3 more extracted lines left out (12 per revision).')
    const saving = view({ draft: draft(), busy: 'confirm' })
    expect(saving).toContain('SAVING…')
    expect(button(saving, 'EDIT')).toMatch(/ disabled=""/)
  })
})
