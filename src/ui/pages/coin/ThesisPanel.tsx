import { useState } from 'react'
import { Link } from 'react-router'
import { AsyncBody, Badge, Button, SkeletonRows } from '../../components'
import { fmtTs } from '../../lib/format'
import type { LedgerClaim, LedgerEvidence, ThesisMemory } from '../../../shared/thesisLedger'
import {
  ageShort, checkText, chipTone, evidenceClaimText, fmtValue, groupClaims, isTriggered, observedText, POLARITY, recordLink, safeHref, sortEvidence, stanceTone, statusTone, thesisMetaLine, triggeredClaims,
} from './thesisLogic'
import { ThesisAuthor } from './ThesisAuthor'

// THESIS — the coin's living thesis from the ledger (src/shared/thesisLedger.ts), first block under the header.
// Read first: stance, status, head summary and what changed, the live claims with their last observed value, WRONG IF
// (a triggered invalidation is the loudest line), the evidence newest first (SEEN when the server fetched the page) and
// the revision history collapsed. No thesis is one quiet line. Nothing here judges or recommends. Agents write theses;
// the operator can too, behind the one WRITE / REVISE control (ThesisAuthor: extract, preview, confirm).

export interface ThesisFeed {
  data: { memory: ThesisMemory | null } | null
  loading: boolean
  error: string | null
  offline: string | null
  refetch: () => void
}

const LINK = 'text-xs text-text-secondary hover:text-text-primary underline underline-offset-2 break-words'

export function ThesisPanel({ coin, feed, now, authoring = false }: { coin: string; feed: ThesisFeed; now: number; authoring?: boolean }) {
  const [writing, setWriting] = useState(authoring)
  const open = feed.data?.memory?.thesis.status === 'open' ? feed.data.memory : null
  return (
    <section aria-labelledby="g-thesis" data-group="thesis" className="flex flex-col min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-1.5 border-b border-border-subtle">
        <h2 id="g-thesis" className="label">
          THESIS
        </h2>
        {feed.data && !writing && (
          <Button tier="ghost" type="button" data-action="author" onClick={() => setWriting(true)}>
            {open ? 'REVISE' : 'WRITE'}
          </Button>
        )}
      </div>
      {writing && <ThesisAuthor coin={coin} hasThesis={open !== null} initialStance={open?.thesis.stance} onClose={() => setWriting(false)} onSaved={feed.refetch} />}
      <AsyncBody loading={feed.loading} data={feed.data} error={feed.error} offline={feed.offline} onRetry={feed.refetch} skeleton={<SkeletonRows rows={3} />}>
        {(d) => (d.memory ? <ThesisBody m={d.memory} coin={coin} now={now} /> : <p data-state="empty" className="px-3 py-2 text-xs text-text-secondary">no thesis yet for {coin}</p>)}
      </AsyncBody>
    </section>
  )
}

function ThesisBody({ m, coin, now }: { m: ThesisMemory; coin: string; now: number }) {
  const { thesis: t, head } = m
  const groups = groupClaims(m.claims)
  const fired = triggeredClaims(m.claims)
  const invalidated = t.status === 'invalidated'
  const evidence = sortEvidence(m.evidence)
  return (
    <div data-thesis-status={t.status} className="flex flex-col min-w-0">
      {(invalidated || fired.length > 0) && <InvalidatedBanner invalidated={invalidated} fired={fired} now={now} />}
      <div className="flex flex-col gap-1 px-3 py-2 border-b border-border-subtle min-w-0">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <Badge tone={stanceTone(t.stance)}>{t.stance}</Badge>
          <Badge tone={statusTone(t.status)}>{t.status}</Badge>
          <span className="text-xs tabular text-text-secondary" title={fmtTs(t.updatedAt)}>
            {thesisMetaLine(t, head, now)}
          </span>
        </div>
        <p className="text-sm text-text-primary break-words" data-summary>
          {head.summary}
        </p>
        <p className="text-xs text-text-secondary break-words" data-reason>
          <span className="label">CHANGED </span>
          {head.reason}
        </p>
      </div>
      {groups.claims.length > 0 && <ClaimTable title="CLAIMS" claims={groups.claims} now={now} />}
      {groups.wrongIf.length > 0 && <ClaimTable title="WRONG IF" claims={groups.wrongIf} now={now} />}
      <Evidence evidence={evidence} claims={m.claims} coin={coin} now={now} />
      <History m={m} now={now} />
    </div>
  )
}

function InvalidatedBanner({ invalidated, fired, now }: { invalidated: boolean; fired: LedgerClaim[]; now: number }) {
  return (
    <div role="alert" data-banner="invalidated" className="flex flex-col gap-0.5 px-3 py-2 border-b border-red bg-red-bg min-w-0">
      <p className="text-sm font-semibold text-red-text">{invalidated ? 'INVALIDATED' : 'WRONG IF TRIGGERED'}</p>
      {fired.map((c) => (
        <p key={c.id} className="text-xs text-text-primary break-words">
          {c.text} · {checkText(c.check)} · observed {fmtValue(c.lastValue)} · {ageShort(c.checkedAt, now)} ago
        </p>
      ))}
      {invalidated && fired.length === 0 && <p className="text-xs text-text-secondary">no live invalidation shows as triggered; see the last revision’s reason</p>}
    </div>
  )
}

function ClaimTable({ title, claims, now }: { title: string; claims: LedgerClaim[]; now: number }) {
  const wrong = title === 'WRONG IF'
  return (
    <div className="table-scroll border-b border-border-subtle" data-claims={wrong ? 'wrongif' : 'claims'}>
      <table className="dt w-full table-fixed text-xs tabular border-collapse">
        <colgroup>
          <col className="w-[38%] sm:w-[50%]" />
          <col className="w-[34%] sm:w-[22%]" />
          <col />
        </colgroup>
        <thead>
          <tr className="border-b border-border">
            <th className="px-3 py-1 label text-left">{title}</th>
            <th className="px-2 py-1 label text-left">STATUS</th>
            <th className="px-2 py-1 label text-left">OBSERVED</th>
          </tr>
        </thead>
        <tbody>
          {claims.map((c) => (
            <tr key={c.id} data-claim={c.id} data-status={c.status} className={`border-b border-border-subtle align-top ${isTriggered(c) ? 'bg-red-bg' : ''}`}>
              <td className="px-3 py-1 min-w-0">
                <span className={`block break-words ${isTriggered(c) ? 'font-semibold text-red-text' : 'text-text-primary'}`}>{c.text}</span>
                <span className="block break-words text-text-secondary">{checkText(c.check)}</span>
              </td>
              <td className="px-2 py-1">
                <Badge tone={chipTone(c.status)}>{c.status}</Badge>
              </td>
              <td className="px-2 py-1 text-text-secondary break-words">{observedText(c, now)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function Evidence({ evidence, claims, coin, now }: { evidence: LedgerEvidence[]; claims: LedgerClaim[]; coin: string; now: number }) {
  return (
    <div className="flex flex-col min-w-0 border-b border-border-subtle" data-block="evidence">
      <p className="px-3 py-1 label">EVIDENCE</p>
      {evidence.length === 0 ? (
        <p className="px-3 pb-2 text-xs text-text-secondary">none recorded yet</p>
      ) : (
        <ul>
          {evidence.map((e) => (
            <EvidenceRow key={e.id} e={e} claim={evidenceClaimText(e, claims)} coin={coin} now={now} />
          ))}
        </ul>
      )}
    </div>
  )
}

function EvidenceRow({ e, claim, coin, now }: { e: LedgerEvidence; claim: string | null; coin: string; now: number }) {
  const pol = POLARITY[e.polarity]
  return (
    <li data-evidence={e.kind} data-polarity={e.polarity} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 px-3 py-1 text-xs min-w-0 border-t border-border-subtle first:border-t-0">
      <Badge tone={pol.tone} className="shrink-0">
        <span aria-hidden="true">{pol.mark}</span> {pol.label}
      </Badge>
      <span className="label shrink-0">{e.kind}</span>
      {e.kind === 'web' && e.source.observed && (
        <span className="label shrink-0 text-green-text" title={e.source.checkedAt ? `fetched by the server ${fmtTs(e.source.checkedAt)}${e.source.httpStatus ? ` · HTTP ${e.source.httpStatus}` : ''}` : undefined}>
          seen
        </span>
      )}
      <span className="min-w-0 break-words text-text-primary">{evidenceBody(e, coin)}</span>
      <span className="tabular text-text-secondary shrink-0" title={fmtTs(e.at)}>
        {ageShort(e.at, now)} ago
      </span>
      {claim && <span className="basis-full text-text-secondary break-words">↳ {claim}</span>}
      {e.note && <span className="basis-full text-text-secondary break-words">{e.note}</span>}
    </li>
  )
}

function evidenceBody(e: LedgerEvidence, coin: string) {
  if (e.kind === 'web') {
    const href = safeHref(e.source.url)
    const text = e.source.title || e.source.url
    return href ? (
      <a href={href} target="_blank" rel="noreferrer noopener" className={LINK}>
        {text}
      </a>
    ) : (
      text
    )
  }
  if (e.kind === 'tape') {
    const href = e.source.source.url ? safeHref(e.source.source.url) : null
    const label = href ? (
      <a href={href} target="_blank" rel="noreferrer noopener" className={LINK}>
        {e.source.source.label}
      </a>
    ) : (
      e.source.source.label
    )
    return (
      <>
        <span className="tabular">{fmtValue(e.source.value)}</span> · {label} · {fmtTs(e.source.ts)}
      </>
    )
  }
  const to = recordLink(e, coin)
  const ref = `${e.source.table.replace('_', ' ')} ${e.source.id}`
  return to ? (
    <Link to={to} className={LINK}>
      {ref} →
    </Link>
  ) : (
    ref
  )
}

function History({ m, now }: { m: ThesisMemory; now: number }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="flex flex-col min-w-0" data-block="history">
      <button type="button" aria-expanded={open} className="text-left px-3 py-1 min-h-[var(--tap-min)] text-xs text-text-secondary hover:text-text-primary" onClick={() => setOpen(!open)}>
        {open ? '▾' : '▸'} revision history ({m.revisions.length})
      </button>
      {open && (
        <ul>
          {m.revisions.map((r) => (
            <li key={r.rev} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 px-3 py-1 text-xs border-t border-border-subtle min-w-0">
              <span className="tabular text-text-primary shrink-0">rev {r.rev}</span>
              <span className="tabular text-text-secondary shrink-0" title={fmtTs(r.at)}>
                {ageShort(r.at, now)} ago
              </span>
              <span className="text-text-secondary shrink-0">{r.author}</span>
              <Badge tone={stanceTone(r.stance)}>{r.stance}</Badge>
              <span className="basis-full text-text-secondary break-words">{r.reason}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

