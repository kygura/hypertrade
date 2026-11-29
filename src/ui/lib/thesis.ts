import { z } from 'zod'
import { LedgerClaimSchema, LedgerThesisSchema, ThesisMemorySchema, ThesisRevisionSchema, type ThesisMemory } from '../../shared/thesisLedger'
import { api, ApiError, parseWith } from './api'

// Typed /api/thesis client (the thesis ledger, src/shared/thesisLedger.ts). Read-only: agents write, the operator
// reads. Parsed with the shared schemas. A coin with no thesis is a 404, returned as `null` rather than thrown.

export const ThesisListSchema = z.object({ items: z.array(z.object({ thesis: LedgerThesisSchema, head: ThesisRevisionSchema, claims: z.array(LedgerClaimSchema) })) })
export type ThesisListResponse = z.infer<typeof ThesisListSchema>
export type ThesisListItem = ThesisListResponse['items'][number]

const list = parseWith(ThesisListSchema, 'thesis list')
const memory = parseWith(ThesisMemorySchema, 'thesis')

export const THESIS_POLL_MS = 60_000
export const THESIS_LIST_LIMIT = 200

export const thesis = {
  /** `status` omitted: every status (the queue marks open and recently invalidated ones from the one call). */
  list: async (opts: { status?: 'open' | 'invalidated' | 'closed'; limit?: number } = {}): Promise<ThesisListResponse> => {
    const q = new URLSearchParams()
    if (opts.status) q.set('status', opts.status)
    q.set('limit', String(opts.limit ?? THESIS_LIST_LIMIT))
    return list(await api.get(`/thesis?${q}`))
  },
  /** The coin's thesis with revisions and evidence; null when it has none yet (404). */
  asset: async (coin: string): Promise<{ memory: ThesisMemory | null }> => {
    try {
      return { memory: memory(await api.get(`/thesis/asset/${encodeURIComponent(coin)}`)) }
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return { memory: null }
      throw e
    }
  },
}
