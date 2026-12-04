import { lazy, Suspense, useEffect, type ComponentType } from 'react'
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom'
import { RequireAuth } from './components/auth/RequireAuth'
import { LocationModeGate } from './components/location'
import { loadMapCanvas } from './components/map/loadMapCanvas'
import { PwaLayer } from './components/pwa/PwaLayer'
import { Spinner } from './components/ui'
import { AuthProvider, homeFor, useAuth } from './hooks/useAuth'
import { LocationModeProvider } from './hooks/useLocationMode'
import { I18nProvider, loadNamespaces, type LazyNamespace } from './lib/i18n'

/**
 * Two routers chosen by pathname (docs/CONTRACT-PUKAAR.md §6.1, DECISIONS): the website at `/` (no basename) and the
 * app at `/app` (basename "/app"). Inside the app router every path is router-relative ('/map', not '/app/map');
 * crossing between website and app uses window.location.assign. Legacy root paths (/map, /sos, ...) redirect to /app.
 */

/**
 * A lazy page whose area strings (lazy i18n namespaces) download in parallel with its chunk, so it never renders
 * raw keys. A failed strings chunk is not fatal: translate() retries it and the page re-renders when it arrives.
 */
function lazyPage<P extends object>(load: () => Promise<{ default: ComponentType<P> }>, ...ns: LazyNamespace[]) {
  if (ns.length === 0) return lazy(load)
  return lazy(() => Promise.all([load(), loadNamespaces(...ns).catch(() => undefined)]).then(([m]) => m))
}

// ---- website router pages
const Website = lazyPage(() => import('./pages/Website'), 'website', 'landing', 'quick')
const TrackPage = lazy(() => import('./pages/TrackPage'))

// ---- app router pages
const Login = lazyPage(() => import('./pages/Login'), 'auth', 'quick')
const Onboarding = lazyPage(() => import('./pages/Onboarding'), 'onboarding')
// the Leaflet canvas chunk starts downloading together with the map page (no waterfall); the shell paints first
const MapPage = lazy(() => {
  void loadMapCanvas().catch(() => undefined)
  return import('./pages/MapPage')
})
const MePage = lazyPage(() => import('./pages/MePage'), 'auth', 'qatra')
const Dashboard = lazyPage(() => import('./pages/Dashboard'), 'dashboard', 'trace', 'qatra', 'milgayi')
const Command = lazyPage(() => import('./pages/Command'), 'command', 'dashboard', 'trace')
const OrgRegister = lazyPage(() => import('./pages/OrgRegister'), 'auth')
const OrgPending = lazyPage(() => import('./pages/OrgPending'), 'auth')
const Admin = lazyPage(() => import('./pages/Admin'), 'admin', 'auth')
const SosPage = lazy(() => import('./pages/SosPage'))
const HamdardHome = lazy(() => import('./pages/HamdardHome'))
const HamdardPage = lazyPage(() => import('./pages/HamdardPage'), 'trace')
const Qatra = lazyPage(() => import('./pages/Qatra'), 'qatra')
const QatraRequest = lazyPage(() => import('./pages/QatraRequest'), 'qatra', 'trace')
const MilGayi = lazyPage(() => import('./pages/MilGayi'), 'milgayi')
const MilGayiRequest = lazyPage(() => import('./pages/MilGayiRequest'), 'milgayi', 'trace')

function FullScreenSpinner() {
  return <div className="flex h-full items-center justify-center text-brand-700"><Spinner className="size-10" /></div>
}

/** True for `/app` and everything under it. */
function isAppPath(pathname: string): boolean {
  return pathname === '/app' || pathname.startsWith('/app/')
}

/** Old root paths (bookmarks, old service workers, old push links): leave the website router for the same page under /app. */
function LegacyRedirect() {
  const loc = useLocation()
  useEffect(() => {
    window.location.replace('/app' + loc.pathname + loc.search + loc.hash)
  }, [loc.pathname, loc.search, loc.hash])
  return <FullScreenSpinner />
}

const LEGACY_PATHS = ['/map', '/report', '/pin/*', '/me', '/dashboard', '/admin', '/sos', '/login', '/onboarding', '/org/*']

function WebsiteRouter() {
  return (
    <LocationModeProvider>
      <BrowserRouter>
        {/* demo script: a judge opening the site gets the location modal on `/` (gate allows only `/` here) */}
        <LocationModeGate />
        <Suspense fallback={<FullScreenSpinner />}>
          <Routes>
            <Route path="/" element={<Website />} />
            {/* public live SOS tracking (token, no auth) */}
            <Route path="/track/:token" element={<TrackPage />} />
            {LEGACY_PATHS.map((p) => <Route key={p} path={p} element={<LegacyRedirect />} />)}
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </Suspense>
      </BrowserRouter>
    </LocationModeProvider>
  )
}

/** /app: no session → /login; otherwise the role's home (homeFor, W1). */
function AppIndex() {
  const { session, role, loading } = useAuth()
  if (loading) return <FullScreenSpinner />
  if (!session) return <Navigate to="/login" replace />
  return <Navigate to={homeFor(role)} replace />
}

function AppRouter() {
  return (
    <LocationModeProvider>
      <BrowserRouter basename="/app">
        {/* global PWA UI: offline pill, update + install prompts, toasts (incl. foreground push), push token sync */}
        <PwaLayer />
        {/* first-load location explainer / far-from-Islamabad modal (W2) */}
        <LocationModeGate />
        <Suspense fallback={<FullScreenSpinner />}>
          <Routes>
            <Route path="/" element={<AppIndex />} />
            {/* citizen home; other roles are sent to their own home */}
            <Route path="/home" element={<RequireAuth roles={['citizen']}><HamdardHome /></RequireAuth>} />
            <Route path="/hamdard" element={<RequireAuth anon><HamdardPage /></RequireAuth>} />
            {/* MapPage renders the report sheet (/report) and pin sheet (/pin/:id) over the map */}
            <Route path="/map" element={<RequireAuth><MapPage /></RequireAuth>} />
            <Route path="/report" element={<RequireAuth><MapPage /></RequireAuth>} />
            <Route path="/pin/:id" element={<RequireAuth><MapPage /></RequireAuth>} />
            <Route path="/me" element={<RequireAuth><MePage /></RequireAuth>} />
            <Route path="/login" element={<Login />} />
            {/* no session needed: onboarding signs in after the (mock) SMS step */}
            <Route path="/onboarding" element={<Onboarding />} />
            <Route path="/org/register" element={<RequireAuth roles={['ngo', 'responder']}><OrgRegister /></RequireAuth>} />
            <Route path="/org/pending" element={<RequireAuth roles={['ngo', 'responder']}><OrgPending /></RequireAuth>} />
            <Route path="/dashboard" element={<RequireAuth roles={['ngo', 'responder', 'admin', 'command']}><Dashboard /></RequireAuth>} />
            <Route path="/command" element={<RequireAuth roles={['command', 'admin']}><Command /></RequireAuth>} />
            {/* SOS must render even with no session (call buttons + SMS work offline / signed out) */}
            <Route path="/sos" element={<RequireAuth anon allowNoSession><SosPage /></RequireAuth>} />
            <Route path="/qatra" element={<RequireAuth anon><Qatra /></RequireAuth>} />
            <Route path="/qatra/:id" element={<RequireAuth><QatraRequest /></RequireAuth>} />
            <Route path="/milgayi" element={<RequireAuth anon><MilGayi /></RequireAuth>} />
            <Route path="/milgayi/:id" element={<RequireAuth><MilGayiRequest /></RequireAuth>} />
            <Route path="/admin" element={<RequireAuth roles={['admin']}><Admin /></RequireAuth>} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </Suspense>
      </BrowserRouter>
    </LocationModeProvider>
  )
}

export default function App() {
  // chosen once per page load: website ↔ app navigation is a full page load (window.location.assign)
  const app = isAppPath(window.location.pathname)
  return (
    <I18nProvider>
      <AuthProvider>
        {app ? <AppRouter /> : <WebsiteRouter />}
      </AuthProvider>
    </I18nProvider>
  )
}
