import { lazy, Suspense, type ComponentType } from 'react'
import { BrowserRouter, Navigate, Route, Routes, useLocation, useParams } from 'react-router'
import { rootRedirect } from './lib/research'
import { AppShell } from './components/AppShell'
import { ErrorBoundary } from './components/ErrorBoundary'
import { Login } from './pages/Login'
import { SkeletonRows } from './components/state'
import { TerminalTabs } from './components/intel/TerminalTabs'
import { MarketTabs } from './components/market/MarketTabs'
import { MetricsStrip } from './components/market/MetricsStrip'
import { LabTabs } from './components/lab/LabTabs'
import { LabDataProvider } from './components/lab/LabData'
import { PageContainer } from './components/PageContainer'

// QUEUE (home) and the coin page: loaded with their routes.
// Every page is its own chunk, so the entry bundle carries the shell only. Once the first page has
// painted and the browser is idle, the other chunks are fetched, so a later navigation does not wait
// for one (skipped when the browser asks to save data).
const pageLoaders: Array<() => Promise<unknown>> = []
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function page<T extends ComponentType<any>>(load: () => Promise<{ default: T }>) {
  pageLoaders.push(load)
  return lazy(load)
}
if (typeof window !== 'undefined') {
  const idle: (cb: () => void) => void = window.requestIdleCallback ?? ((cb) => setTimeout(cb, 2000))
  const warm = () => idle(() => pageLoaders.forEach((load) => void load().catch(() => {})))
  const saveData = (navigator as { connection?: { saveData?: boolean } }).connection?.saveData
  if (!saveData) {
    if (document.readyState === 'complete') warm()
    else window.addEventListener('load', warm, { once: true })
  }
}

const Queue = page(() => import('./pages/queue/Queue').then((m) => ({ default: m.Queue })))
const CoinPage = page(() => import('./pages/coin/CoinPage').then((m) => ({ default: m.CoinPage })))
// The analyst page (also the ASK drawer's parts): its own chunk, loaded with /analyst or the first ASK open.
const Analyst = page(() => import('./pages/Analyst').then((m) => ({ default: m.Analyst })))
// BTC Vector regime screen (ported from hl-cycles): canvas chart, loaded with the route.
const Vector = page(() => import('./pages/Vector').then((m) => ({ default: m.Vector })))
// Lab (docs/design/README.md §10.9): research view, loaded with its routes.
const Lab = page(() => import('./pages/Lab').then((m) => ({ default: m.Lab })))
const LabRule = page(() => import('./pages/LabRule').then((m) => ({ default: m.LabRule })))
const LAB_TAB_PATHS = ['/lab/study', '/lab/search', '/lab/runs', '/lab/runs/:runId', '/lab/catalogue']
// Research board (docs/RESEARCH.md "Board") at `/board`. `/` is no page: Root sends it to the landing
// `/queue`, an old board link (`/?coin=…`) to `/board`.
const Board = page(() => import('./pages/research/Board').then((m) => ({ default: m.Board })))
// TRADE family: `/desk` (the Desk), `/order` and `/journal`; each is its own route, loaded with it.
const Journal = page(() => import('./pages/terminal/Journal').then((m) => ({ default: m.Journal })))
const Order = page(() => import('./pages/terminal/Order').then((m) => ({ default: m.Order })))
// MOVES (docs/design/README.md §10.13): attribution table; the triage lives in QUEUE, the landing.
const Moves = page(() => import('./pages/moves/Moves').then((m) => ({ default: m.Moves })))
const Branches = page(() => import('./pages/Branches').then((m) => ({ default: m.Branches })))
const BranchDetail = page(() => import('./pages/BranchDetail').then((m) => ({ default: m.BranchDetail })))
const Desk = page(() => import('./pages/Desk').then((m) => ({ default: m.Desk })))
const TOP_PAGES = [
  { path: '/board', Page: Board },
  { path: '/journal', Page: Journal },
  { path: '/order', Page: Order },
]

// Router — docs/SPEC.md route map. All routes except /login render inside
// AppShell. Auth guard: AppShell's /auth/me probe on mount plus the api.ts
// 401 -> /login redirect on every later call.

// `/markets/:coin` moved onto the coin page (PerpHeader, chart and funding live there).
function CoinRedirect() {
  const { coin = '' } = useParams()
  const tf = new URLSearchParams(useLocation().search).get('tf')
  return <Navigate to={`/coin/${encodeURIComponent(coin)}?chart=price${tf ? `&tf=${encodeURIComponent(tf)}` : ''}`} replace />
}

// Screens folded away (docs/TASKS.md): each path lands on the surface that now answers its question. The
// parameterised ones (`/asset/:coin`, `/cycles/:coin` → `/coin/:coin`, `/feed` → coin page or queue) are routes below.
export const RETIRED_ROUTES: Record<string, string> = {
  '/terminal': '/queue',
  '/watch': '/queue',
  '/theses': '/queue',
  '/query': '/queue',
  '/overview': '/moves',
  '/markets': '/moves',
  '/sectors': '/moves',
  '/state': '/moves',
  '/cycles': '/moves',
  '/strategies': '/desk',
  '/strategies/:id': '/desk',
  '/decisions': '/desk',
  '/decisions/:id': '/desk',
  '/governor': '/desk',
  '/lab/pulse': '/lab/catalogue',
}

// `/asset/:coin` and `/cycles/:coin` live on the coin page now.
function CoinPageRedirect() {
  const { coin = '' } = useParams()
  return <Navigate to={`/coin/${encodeURIComponent(coin)}`} replace />
}

// The Cockpit feed (`/feed?id=…&coin=…`) is gone: a link that names a coin lands on its page, any other on the queue.
function FeedRedirect() {
  const coin = new URLSearchParams(useLocation().search).get('coin')
  return <Navigate to={coin ? `/coin/${encodeURIComponent(coin)}` : '/queue'} replace />
}

function Root() {
  return <Navigate to={rootRedirect(useLocation().search)} replace />
}

function Shell({ children }: { children: React.ReactNode }) {
  const { pathname } = useLocation()
  return (
    <AppShell>
      <ErrorBoundary key={pathname}>
        <Suspense fallback={<SkeletonRows />}>{children}</Suspense>
      </ErrorBoundary>
    </AppShell>
  )
}

// TRADE family page that does not render its own tab row (Desk).
function TradeLayout({ children }: { children: React.ReactNode }) {
  return (
    <Shell>
      <PageContainer>
        <TerminalTabs />
      </PageContainer>
      <Suspense fallback={<SkeletonRows />}>{children}</Suspense>
    </Shell>
  )
}

// MARKET family page: MarketTabs + the MetricsStrip above the page.
// `metrics={false}`: QUEUE and the coin page carry nothing above the content (the strip is terminal furniture).
function MarketLayout({ children, metrics = true }: { children: React.ReactNode; metrics?: boolean }) {
  return (
    <Shell>
      <PageContainer>
        <MarketTabs />
        {metrics && <MetricsStrip />}
      </PageContainer>
      <Suspense fallback={<SkeletonRows />}>{children}</Suspense>
    </Shell>
  )
}

// RESEARCH family page outside /lab (Branches): the Lab tab row above it.
function ResearchLayout({ children }: { children: React.ReactNode }) {
  return (
    <Shell>
      <LabDataProvider>
        <PageContainer>
          <LabTabs />
        </PageContainer>
      </LabDataProvider>
      <Suspense fallback={<SkeletonRows />}>{children}</Suspense>
    </Shell>
  )
}

export default function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route path="/" element={<Root />} />
        {TOP_PAGES.map(({ path, Page }) => (
          <Route
            key={path}
            path={path}
            element={
              <Shell>
                <Page />
              </Shell>
            }
          />
        ))}
        <Route path="/feed" element={<FeedRedirect />} />
        <Route path="/asset/:coin" element={<CoinPageRedirect />} />
        <Route path="/cycles/:coin" element={<CoinPageRedirect />} />
        {Object.entries(RETIRED_ROUTES).map(([from, to]) => (
          <Route key={from} path={from} element={<Navigate to={to} replace />} />
        ))}
        <Route path="/vector" element={<Navigate to="/htf" replace />} />
        <Route
          path="/branches"
          element={
            <ResearchLayout>
              <Branches />
            </ResearchLayout>
          }
        />
        <Route
          path="/branches/:id"
          element={
            <ResearchLayout>
              <BranchDetail />
            </ResearchLayout>
          }
        />
        <Route
          path="/moves"
          element={
            <MarketLayout>
              <Moves />
            </MarketLayout>
          }
        />
        <Route path="/markets/:coin" element={<CoinRedirect />} />
        <Route
          path="/queue"
          element={
            <MarketLayout metrics={false}>
              <Queue />
            </MarketLayout>
          }
        />
        <Route
          path="/coin/:coin"
          element={
            <MarketLayout metrics={false}>
              <CoinPage />
            </MarketLayout>
          }
        />
        <Route
          path="/htf"
          element={
            <MarketLayout>
              <Vector />
            </MarketLayout>
          }
        />
        <Route
          path="/analyst"
          element={
            <Shell>
              <Analyst />
            </Shell>
          }
        />
        <Route
          path="/desk"
          element={
            <TradeLayout>
              <Desk />
            </TradeLayout>
          }
        />
        <Route path="/lab" element={<Navigate to="/lab/search" replace />} />
        {LAB_TAB_PATHS.map((path) => (
          <Route
            key={path}
            path={path}
            element={
              <Shell>
                <Lab />
              </Shell>
            }
          />
        ))}
        <Route
          path="/lab/rules/:id"
          element={
            <Shell>
              <LabRule />
            </Shell>
          }
        />
        <Route path="*" element={<Navigate to="/queue" replace />} />
      </Routes>
    </BrowserRouter>
  )
}
