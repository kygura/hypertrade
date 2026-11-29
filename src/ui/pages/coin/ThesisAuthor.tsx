import { useId, useState } from 'react'
import { Badge, Button, ErrorBlock } from '../../components'
import { errorText } from '../../lib/lab'
import { thesis } from '../../lib/thesis'
import { THESIS_LIMITS, type ThesisDraft, type ThesisStance } from '../../../shared/thesisLedger'
import { checkText, stanceTone } from './thesisLogic'

// The operator writes or revises the coin's thesis (docs/THESIS.md): their view and stance go through the Intel
// extraction as a preview (POST /draft, nothing written), they read the claims and WRONG IF lines it found, then confirm
// (POST /revise, author operator). No invalidation extracted: confirm stays off, the ledger would refuse it.
// ThesisAuthorView is stateless so every state renders in tests; ThesisAuthor holds the state.

export type AuthorBusy = 'draft' | 'confirm' | null

export interface ThesisAuthorViewProps {
  coin: string
  /** A thesis is open: the preview replaces its claims. */
  hasThesis: boolean
  text: string
  stance: ThesisStance
  draft: ThesisDraft | null
  busy: AuthorBusy
  error: string | null
  onText: (t: string) => void
  onStance: (s: ThesisStance) => void
  onDraft: () => void
  onEdit: () => void
  onConfirm: () => void
  onCancel: () => void
}

const STANCES: ThesisStance[] = ['long', 'short', 'neutral']

export function ThesisAuthorView(p: ThesisAuthorViewProps) {
  const id = useId()
  const busy = p.busy !== null
  if (p.draft) return <DraftPreview {...p} draft={p.draft} />
  return (
    <form
      data-author="edit"
      className="flex flex-col gap-2 px-3 py-2 border-b border-border-subtle min-w-0"
      onSubmit={(e) => {
        e.preventDefault()
        if (p.text.trim() && !busy) p.onDraft()
      }}
    >
      <label className="label" htmlFor={`${id}-text`}>
        {p.hasThesis ? 'REVISE THE VIEW' : 'YOUR VIEW'}
      </label>
      <textarea
        id={`${id}-text`}
        value={p.text}
        onChange={(e) => p.onText(e.target.value)}
        rows={4}
        maxLength={THESIS_LIMITS.summary}
        disabled={busy}
        placeholder={`What you think ${p.coin} does, why, and what would prove you wrong.`}
        className="w-full resize-y text-sm"
      />
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={`${id}-stance`} className="label">
          STANCE
        </label>
        <select id={`${id}-stance`} value={p.stance} disabled={busy} onChange={(e) => p.onStance(e.target.value as ThesisStance)}>
          {STANCES.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
        <span className="flex-1" />
        <Button tier="ghost" type="button" onClick={p.onCancel} disabled={busy}>
          CANCEL
        </Button>
        <Button tier="neutral" type="submit" disabled={busy || !p.text.trim()}>
          {p.busy === 'draft' ? <span className="pulse-label">EXTRACTING…</span> : 'PREVIEW CLAIMS'}
        </Button>
      </div>
      {p.error && <ErrorBlock message={p.error} />}
    </form>
  )
}

function DraftPreview(p: ThesisAuthorViewProps & { draft: ThesisDraft }) {
  const { input, left, hasInvalidation } = p.draft
  const claims = input.addClaims.filter((c) => c.kind === 'claim')
  const wrongIf = input.addClaims.filter((c) => c.kind === 'invalidation')
  const busy = p.busy !== null
  return (
    <div data-author="preview" className="flex flex-col gap-2 px-3 py-2 border-b border-border-subtle min-w-0">
      <div className="flex flex-wrap items-center gap-2">
        <span className="label">PREVIEW · NOT SAVED</span>
        <Badge tone={stanceTone(input.stance)}>{input.stance}</Badge>
      </div>
      <p className="text-sm text-text-primary break-words whitespace-pre-wrap">{input.summary}</p>
      <PreviewList title="CLAIMS" lines={claims} empty="no checkable claim extracted" />
      <PreviewList title="WRONG IF" lines={wrongIf} empty="no invalidation extracted" />
      {!hasInvalidation && (
        <p role="alert" data-state="no-invalidation" className="text-xs text-red-text break-words">
          Nothing here says what would prove this wrong, and the ledger needs at least one WRONG IF line. Edit the view to name a level or event that would end it.
        </p>
      )}
      {(input.retireClaimIds.length > 0 || left > 0) && (
        <p className="text-xs text-text-secondary">
          {input.retireClaimIds.length > 0 && `replaces the ${input.retireClaimIds.length} live claims of the current thesis. `}
          {left > 0 && `${left} more extracted lines left out (${THESIS_LIMITS.addClaims} per revision).`}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex-1" />
        <Button tier="ghost" type="button" onClick={p.onEdit} disabled={busy}>
          EDIT
        </Button>
        <Button tier="neutral" type="button" onClick={p.onConfirm} disabled={busy || !hasInvalidation}>
          {p.busy === 'confirm' ? <span className="pulse-label">SAVING…</span> : p.hasThesis ? 'CONFIRM REVISION' : 'CONFIRM THESIS'}
        </Button>
      </div>
      {p.error && <ErrorBlock message={p.error} />}
    </div>
  )
}

function PreviewList({ title, lines, empty }: { title: string; lines: ThesisDraft['input']['addClaims']; empty: string }) {
  return (
    <div className="flex flex-col gap-0.5 min-w-0" data-preview={title === 'WRONG IF' ? 'wrongif' : 'claims'}>
      <span className="label">{title}</span>
      {lines.length === 0 ? (
        <span className="text-xs text-text-secondary">{empty}</span>
      ) : (
        <ul className="flex flex-col gap-0.5">
          {lines.map((c, i) => (
            <li key={i} className="text-xs min-w-0">
              <span className="block break-words text-text-primary">{c.text}</span>
              <span className="block break-words text-text-secondary">{checkText(c.check)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/** The stateful form. `onSaved` refetches the panel; the form closes itself. */
export function ThesisAuthor({ coin, hasThesis, initialStance, onClose, onSaved }: { coin: string; hasThesis: boolean; initialStance?: ThesisStance; onClose: () => void; onSaved: () => void }) {
  const [text, setText] = useState('')
  const [stance, setStance] = useState<ThesisStance>(initialStance ?? 'neutral')
  const [draft, setDraft] = useState<ThesisDraft | null>(null)
  const [busy, setBusy] = useState<AuthorBusy>(null)
  const [error, setError] = useState<string | null>(null)
  const run = async (kind: Exclude<AuthorBusy, null>, f: () => Promise<void>) => {
    setBusy(kind)
    setError(null)
    try {
      await f()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(null)
    }
  }
  return (
    <ThesisAuthorView
      coin={coin}
      hasThesis={hasThesis}
      text={text}
      stance={stance}
      draft={draft}
      busy={busy}
      error={error}
      onText={setText}
      onStance={setStance}
      onDraft={() => void run('draft', async () => setDraft(await thesis.draft(coin, { text: text.trim(), stance })))}
      onEdit={() => {
        setDraft(null)
        setError(null)
      }}
      onConfirm={() =>
        void run('confirm', async () => {
          if (!draft) return
          await thesis.revise(coin, draft.input)
          onSaved()
          onClose()
        })
      }
      onCancel={onClose}
    />
  )
}
