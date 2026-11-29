import { useState } from 'react'
import { Button, DialogShell, ErrorBlock, StaleStrip } from '../../components'
import { VenueBadge } from '../../components/intel/VenueBadge'
import { venueWord, type DeskVenue } from '../../components/intel/order'
import { fmtPx, fmtUsd } from '../../lib/format'
import type { OpportunityDetail as Detail, OpportunityStatus } from '../../../shared/platform'
import { fmtSigned } from './logic'

// TicketDialog / RejectDialog and the approve/reject gates: what the coin page's SETUP block (../coin/Approve.tsx)
// opens. Presentational; Approve.tsx owns the POSTs. (The Cockpit's opportunity detail left with `/feed`.)

type Venue = DeskVenue | null
const bp = (n: number) => fmtSigned(n, 'bp')

export const canApprove = (s: OpportunityStatus) => s === 'ready'
export const canReject = (s: OpportunityStatus) => s === 'ready' || s === 'approved'

export function TicketDialog({
  detail,
  venue,
  busy,
  error,
  stale,
  onConfirm,
  onCancel,
}: {
  detail: Detail
  venue: Venue
  busy: boolean
  error: string | null
  /** 409 stale_feed: the server string, verbatim. */
  stale: string | null
  onConfirm: () => void
  onCancel: () => void
}) {
  const t = detail.ticket
  const o = detail.opportunity
  const rows: [string, string][] = [
    ['SIDE', t.side.toUpperCase()],
    ['SIZE', t.sizeUsd == null ? 'size unavailable' : fmtUsd(t.sizeUsd)],
    ['ENTRY REF', fmtPx(t.entryPx)],
    ['STOP', fmtPx(t.stopPx)],
    ['TARGET', fmtPx(t.targetPx)],
    ['NET EDGE', o.netEdgeBps == null ? '—' : bp(o.netEdgeBps)],
  ]
  return (
    <DialogShell
      className="md:max-w-[400px]"
      title={
        <>
          APPROVE — {venue ? venueWord(venue) : '…'} <VenueBadge venue={venue} />
        </>
      }
      onClose={onCancel}
    >
      <p className="text-md text-text-muted">
        {o.coin} · {o.direction.toUpperCase()} · {o.setupKind}
      </p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm tabular">
        {rows.map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="label">{k}</dt>
            <dd className="text-right text-text-primary">{v}</dd>
          </div>
        ))}
      </dl>
      {stale && (
        <div className="flex items-center justify-between gap-2 bg-amber-bg">
          <StaleStrip>{stale}</StaleStrip>
          <Button tier="ghost" onClick={onConfirm} disabled={busy} className="flex-shrink-0">
            RETRY
          </Button>
        </div>
      )}
      {error && !stale && <ErrorBlock message={error} />}
      <div className="flex justify-end gap-2">
        <Button tier="ghost" onClick={onCancel} disabled={busy} data-autofocus>
          CANCEL
        </Button>
        <Button tier="neutral" onClick={onConfirm} disabled={busy || stale != null || t.sizeUsd == null}>
          <span className={busy ? 'pulse-label' : undefined}>{busy ? 'CONFIRM…' : 'CONFIRM'}</span>
        </Button>
      </div>
    </DialogShell>
  )
}

export function RejectDialog({ busy, error, onConfirm, onCancel }: { busy: boolean; error: string | null; onConfirm: (reason: string) => void; onCancel: () => void }) {
  const [reason, setReason] = useState('')
  return (
    <DialogShell title="REJECT" onClose={onCancel} className="md:max-w-[400px]">
      <label className="flex flex-col gap-1">
        <span className="label">REASON</span>
        <textarea data-autofocus required rows={3} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={2000} className="w-full" />
      </label>
      {error && <ErrorBlock message={error} />}
      <div className="flex justify-end gap-2">
        <Button tier="ghost" onClick={onCancel} disabled={busy}>
          CANCEL
        </Button>
        <Button tier="danger" onClick={() => onConfirm(reason.trim())} disabled={busy || reason.trim() === ''}>
          <span className={busy ? 'pulse-label' : undefined}>{busy ? 'CONFIRM…' : 'CONFIRM'}</span>
        </Button>
      </div>
    </DialogShell>
  )
}
