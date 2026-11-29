import { describe, expect, test } from 'bun:test'
import { RETIRED_ROUTES } from './App'

// The MARKET family pages render under MarketTabs + MetricsStrip (design §10.2); QUEUE and the coin page keep the
// tabs but never the strip: nothing above the content that is not the content.
describe('App routes', () => {
  const src = require('node:fs').readFileSync(`${import.meta.dir}/App.tsx`, 'utf8') as string
  test.each(['Moves', 'Vector'])('%s sits inside MarketLayout with the strip', (name) => {
    const re = new RegExp(`<MarketLayout>[\\s\\S]{0,120}<${name} />[\\s\\S]{0,80}</MarketLayout>`)
    expect(src).toMatch(re)
  })
  test.each(['Queue', 'CoinPage'])('%s sits inside MarketLayout without the strip', (name) => {
    const re = new RegExp(`<MarketLayout metrics=\\{false\\}>[\\s\\S]{0,120}<${name} />[\\s\\S]{0,80}</MarketLayout>`)
    expect(src).toMatch(re)
  })
})

// /desk is in the TRADE family: the tab row sits above it.
describe('App TRADE family', () => {
  const src = require('node:fs').readFileSync(`${import.meta.dir}/App.tsx`, 'utf8') as string
  test('Desk sits inside TradeLayout', () => {
    expect(src).toMatch(/<TradeLayout>[\s\S]{0,80}<Desk \/>[\s\S]{0,80}<\/TradeLayout>/)
  })
})

// The deleted screens (docs/TASKS.md) redirect to a surviving surface; none of them is a page again.
describe('App retired routes', () => {
  const src = require('node:fs').readFileSync(`${import.meta.dir}/App.tsx`, 'utf8') as string
  test('every retired path lands on a live route', () => {
    for (const to of new Set(Object.values(RETIRED_ROUTES))) expect(['/queue', '/moves', '/desk', '/lab/catalogue']).toContain(to)
    for (const from of Object.keys(RETIRED_ROUTES)) expect(Object.keys(RETIRED_ROUTES)).not.toContain(RETIRED_ROUTES[from]!)
  })
  test('the retired pages are not imported any more', () => {
    for (const name of ['Cockpit', 'Terminal', 'Theses', 'Query', 'Watch', 'Asset', 'Markets', 'Sectors', 'State', 'Cycles', 'Strategies', 'Decisions', 'Governor', 'LabPulse']) {
      expect(src).not.toMatch(new RegExp(`const ${name} = page`))
    }
  })
})
