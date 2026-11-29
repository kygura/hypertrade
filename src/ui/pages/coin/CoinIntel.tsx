import { useMemo, useState } from 'react'
import type { AssetDetailResponse } from '../../../shared/intel'
import { EventList } from '../../components/intel/EventList'
import { ExposureGraph } from '../../components/intel/ExposureGraph'
import { Panel, PanelBody, PanelHeader } from '../../components/Panel'
import { AsyncBody } from '../../components/state'
import { ApiError } from '../../lib/api'
import { intel, INTEL_POLL_MS, useIntel } from '../../lib/intel'

// The two blocks `/asset/:coin` showed that the coin page did not: the coin's events (alerts, flow hits, research,
// catalysts) over the last 7 days and its exposure graph (edges and paths to held or watched assets). The asset's
// price/OI/funding timeline is not carried over: the chart, funding and PRICED IN blocks above read the same series.

const DAYS = 7

/** 404 → 'missing' (a coin the collector does not track): the blocks stay quiet. */
async function fetchAsset(coin: string): Promise<AssetDetailResponse | 'missing'> {
  try {
    return await intel.asset(coin, DAYS)
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return 'missing'
    throw err
  }
}

export function CoinIntel({ coin, now }: { coin: string; now: number }) {
  const asset = useIntel(() => fetchAsset(coin), [coin], { intervalMs: INTEL_POLL_MS.asset, enabled: coin !== '' })
  const [hot, setHot] = useState<string | null>(null)
  const d = asset.data === 'missing' ? null : asset.data
  const events = useMemo(() => (d ? [...d.events].sort((a, b) => b.ts.localeCompare(a.ts)) : []), [d])
  const upcoming = useMemo(() => {
    if (!d) return []
    const seen = new Set(events.filter((e) => e.kind === 'catalyst').map((e) => e.title))
    return d.catalysts.filter((c) => Date.parse(c.scheduledAt) > now && !seen.has(c.title)).sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt))
  }, [d, events, now])
  if (asset.data === 'missing') return null
  return (
    <div className="grid grid-cols-1 gap-3 min-w-0 lg:grid-cols-12 lg:items-start">
      <div className="min-w-0 lg:col-span-7">
        <Panel>
          <PanelHeader title={`EVENTS · ${DAYS}D`} />
          <PanelBody>
            <AsyncBody
              loading={asset.loading}
              data={d}
              error={asset.error}
              offline={asset.offline}
              onRetry={asset.refetch}
              staleError={false}
              rows={2}
              empty={{ label: `no events in ${DAYS} days` }}
              isEmpty={() => events.length === 0 && upcoming.length === 0}
            >
              {() => <EventList events={events} upcoming={upcoming} hot={hot} onHover={setHot} now={now} />}
            </AsyncBody>
          </PanelBody>
        </Panel>
      </div>
      <div className="min-w-0 lg:col-span-5">
        <Panel>
          <PanelHeader title="EXPOSURE">
            {d && (
              <span className="label">
                {d.graph.edges.length} EDGES · {d.graph.paths.length} PATHS
              </span>
            )}
          </PanelHeader>
          <PanelBody className="px-3 pb-3">
            <AsyncBody loading={asset.loading} data={d} error={asset.error} offline={asset.offline} rows={2} staleError={false} onRetry={asset.refetch}>
              {(x) => <ExposureGraph asset={coin} edges={x.graph.edges} paths={x.graph.paths} onChanged={asset.refetch} />}
            </AsyncBody>
          </PanelBody>
        </Panel>
      </div>
    </div>
  )
}
