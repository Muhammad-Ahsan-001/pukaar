/// <reference lib="webworker" />
// Pukaar service worker (vite-plugin-pwa injectManifest; built to /sw.js, scope "/"). Owner: W10.
// One worker does both jobs: Workbox precache/runtime caching AND Firebase Cloud Messaging background push.
// docs/CONTRACT-PUKAAR.md §4.5 / §6.8: registered only from /app pages; push links get "/app"; honours data.alarm,
// data.silent and the page's {type:'PUKAAR_DISGUISE', on} message (disguise = every notification silent).
// Internal identifiers (AWAAZ_NAVIGATE, awaaz-* caches and sync tags) keep the old name on purpose (DECISIONS).
import { clientsClaim, type WorkboxPlugin } from 'workbox-core'
import { ExpirationPlugin } from 'workbox-expiration'
import { cleanupOutdatedCaches, createHandlerBoundToURL, precacheAndRoute } from 'workbox-precaching'
import { NavigationRoute, registerRoute } from 'workbox-routing'
import { CacheFirst } from 'workbox-strategies'
import { initializeApp } from 'firebase/app'
import { getMessaging } from 'firebase/messaging/sw'

declare let self: ServiceWorkerGlobalScope

/** Message the page listens for (src/components/pwa/PushSync.tsx) to navigate inside the SPA without a reload. */
const NAVIGATE_MSG = 'AWAAZ_NAVIGATE'
const DISGUISE_MSG = 'PUKAAR_DISGUISE'
const FALLBACK_URL = '/app/home'
const APP_TITLE = 'Pukaar — پکار'
const ICON = '/icons/icon-192.png'
const BADGE = '/icons/badge-72.png'

// ---------------------------------------------------------------- disguise state (silent notifications)
// The page posts {type:'PUKAAR_DISGUISE', on} when disguise mode changes (src/components/pwa/PwaLayer.tsx, W7).
// Kept in memory and in a tiny cache entry, because the browser stops and restarts idle workers.
const STATE_CACHE = 'pukaar-sw-state'
const DISGUISE_KEY = '/__pukaar-sw-state/disguise'
let disguised = false
let disguiseExplicit = false
let disguiseLoad: Promise<void> | null = null

async function setDisguised(on: boolean): Promise<void> {
  disguised = on
  disguiseExplicit = true
  try {
    const cache = await caches.open(STATE_CACHE)
    await cache.put(DISGUISE_KEY, new Response(on ? '1' : '0', { headers: { 'Content-Type': 'text/plain' } }))
  } catch { /* storage unavailable: memory only */ }
}

/** Restore the last disguise state once per worker start (a message that arrived meanwhile wins). */
function loadDisguised(): Promise<void> {
  disguiseLoad ??= (async () => {
    try {
      const res = await (await caches.open(STATE_CACHE)).match(DISGUISE_KEY)
      const text = res ? await res.text() : '0'
      if (!disguiseExplicit) disguised = text === '1'
    } catch { /* keep the in-memory value */ }
  })()
  return disguiseLoad
}
void loadDisguised()

// ---------------------------------------------------------------- lifecycle
// registerType 'autoUpdate': a new worker activates straight away; the page shows UpdatePrompt (onNeedReload).
self.addEventListener('install', () => { void self.skipWaiting() })
self.addEventListener('message', (event) => {
  const data = event.data as { type?: string; on?: unknown } | null
  if (data?.type === 'SKIP_WAITING') void self.skipWaiting()
  if (data?.type === DISGUISE_MSG) event.waitUntil(setDisguised(data.on === true))
})
clientsClaim()

// ---------------------------------------------------------------- precache + SPA navigation
cleanupOutdatedCaches()
precacheAndRoute(self.__WB_MANIFEST)

// Offline-capable SPA shell for the app (/app/*) and the website (/, /track/...): one index.html serves both routers.
// In dev only "/" and "/app..." are handled so Vite's own routes keep working.
const navigationAllowlist = import.meta.env.DEV ? [/^\/$/, /^\/app(\/|$)/] : undefined
registerRoute(new NavigationRoute(createHandlerBoundToURL('index.html'), {
  allowlist: navigationAllowlist,
  // static files opened directly in a tab (/og.png, /sw.js, /favicon.svg) are not app routes; SPA routes
  // (/track/<token>, /app/pin/<uuid>) never contain a dot in their last path segment. Workbox tests
  // pathname + search, so the query string (e.g. ?email=a@b.com) is excluded from the check.
  denylist: [/^\/api\//, /^\/__/, /^\/voice\//, /^\/icons\//, /^[^?]*\/[^/?]+\.[a-z0-9]{2,5}(?:\?.*)?$/i],
}))

// ---------------------------------------------------------------- runtime caching
/** Only store real 200 responses (never opaque, never errors). */
const okOnly: WorkboxPlugin = {
  cacheWillUpdate: async ({ response }) => (response.status === 200 && response.type !== 'opaque' ? response : null),
}
/**
 * `<img>` tags (Leaflet tiles, report photos) request cross-origin images in no-cors mode, which gives opaque
 * responses that Chrome pads to ~7 MB each in the storage quota. Both OSM and Supabase Storage send
 * `Access-Control-Allow-Origin: *`, so fetch them in CORS mode instead (cheap to cache, status visible).
 * If the CORS fetch fails, fall back to the browser's original request without caching it.
 */
const corsUpgrade: WorkboxPlugin = {
  requestWillFetch: async ({ request }) => (request.mode === 'no-cors'
    ? new Request(request.url, {
      mode: 'cors', credentials: 'omit', referrer: request.referrer, referrerPolicy: request.referrerPolicy,
    })
    : request),
  handlerDidError: async ({ request }) => fetch(request).catch(() => undefined),
}

// Fonts are self-hosted (@fontsource woff2 files in the precache): no Google Fonts route any more.
// Google Fonts caches left by earlier versions are deleted on activate.
const RETIRED_CACHES = ['google-fonts-stylesheets', 'google-fonts-webfonts']
async function dropRetiredCaches(): Promise<void> {
  await Promise.all(RETIRED_CACHES.map((name) => caches.delete(name).catch(() => false)))
}

// Supabase Storage public images (report photos). Audio (TTS) is NOT cached here: media players use Range requests.
const supabaseOrigin = safeOrigin(import.meta.env.VITE_SUPABASE_URL as string | undefined)
registerRoute(
  ({ url, request }) => url.origin === supabaseOrigin && request.destination === 'image'
    && /^\/storage\/v1\/(object|render\/image)\/public\//.test(url.pathname),
  new CacheFirst({
    cacheName: 'supabase-public-images',
    plugins: [corsUpgrade, okOnly, new ExpirationPlugin({ maxEntries: 200, maxAgeSeconds: 7 * 24 * 3600, purgeOnQuotaError: true })],
  }),
)

// OpenStreetMap tiles (or VITE_MAP_TILE_URL's host): cache what the user actually viewed, never bulk-prefetch.
// OSM tile usage policy: honour the server's caching headers — never store no-store/private tiles, refetch a cached
// tile once its max-age / Expires has passed (while online), and still show the stale tile if that refetch fails.
// Google Maps tiles/APIs are never cached (ToS) — no route matches them.
const TILE_CACHE = 'map-tiles'
const STORED_AT = 'x-awaaz-stored-at'
const tileHost = tileHostPattern(import.meta.env.VITE_MAP_TILE_URL as string | undefined)
const honourCacheHeaders: WorkboxPlugin = {
  cacheWillUpdate: async ({ response }) => {
    if (/\b(no-store|private)\b/i.test(response.headers.get('cache-control') ?? '')) return null
    // CORS hides the Date header, so remember when we stored the tile (max-age is relative to that)
    const headers = new Headers(response.headers)
    headers.set(STORED_AT, String(Date.now()))
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
  },
  cachedResponseWillBeUsed: async ({ cachedResponse }) => {
    if (!cachedResponse) return null
    if (!self.navigator.onLine) return cachedResponse
    return isStale(cachedResponse, Date.now()) ? null : cachedResponse
  },
}
/** Refetch of a stale tile failed (lie-fi / offline): a stale tile beats a grey square. Runs before corsUpgrade's retry. */
const staleTileOnError: WorkboxPlugin = {
  handlerDidError: async ({ request }) => (await caches.match(request, { cacheName: TILE_CACHE })) ?? undefined,
}
registerRoute(
  ({ url, request }) => request.destination === 'image' && tileHost.test(url.hostname),
  new CacheFirst({
    cacheName: TILE_CACHE,
    plugins: [
      staleTileOnError, corsUpgrade, okOnly, honourCacheHeaders,
      new ExpirationPlugin({ maxEntries: 600, maxAgeSeconds: 7 * 24 * 3600, purgeOnQuotaError: true }),
    ],
  }),
)

/** HTTP freshness of a cached response: max-age (from when we stored it) wins over Expires; no info = fresh. */
function isStale(res: Response, now: number): boolean {
  const maxAge = /(?:^|[,\s])max-age=(\d+)/i.exec(res.headers.get('cache-control') ?? '')
  const storedAt = Number(res.headers.get(STORED_AT))
  if (maxAge && storedAt > 0) return now > storedAt + Number(maxAge[1]) * 1000
  const expires = Date.parse(res.headers.get('expires') ?? '')
  return Number.isFinite(expires) ? now > expires : false
}

// Pre-recorded voice prompts (/voice/<lang>/<id>.mp3, see src/lib/voice): small clips the illiterate-first UI plays
// everywhere, so cache them for offline use. Media elements ask for byte ranges: always fetch + cache the whole
// file, then answer a Range request with a 206 slice (Safari refuses to play a 200 answer to a range request).
const VOICE_CACHE = 'voice-prompts'
const VOICE_MANIFEST = '/voice/manifest.json'
const voiceExpiration = new ExpirationPlugin({ maxEntries: 60, maxAgeSeconds: 30 * 24 * 3600, purgeOnQuotaError: true })
const wholeFileForMedia: WorkboxPlugin = {
  requestWillFetch: async ({ request }) => (request.headers.has('range')
    ? new Request(request.url, { credentials: 'same-origin', referrer: request.referrer })
    : request),
  handlerWillRespond: async ({ request, response }) => {
    const range = request.headers.get('range')
    return range && response.status === 200 ? partialResponse(range, response) : response
  },
}
registerRoute(
  ({ url, sameOrigin }) => sameOrigin && /^\/voice\/[a-z]{2}\/[\w-]+\.mp3$/i.test(url.pathname),
  new CacheFirst({ cacheName: VOICE_CACHE, plugins: [wholeFileForMedia, okOnly, voiceExpiration] }),
)

/** 206 slice of a full 200 response for a `Range: bytes=a-b` request (single range; anything else = full file). */
async function partialResponse(range: string, full: Response): Promise<Response> {
  const blob = await full.blob()
  const size = blob.size
  const headers = new Headers(full.headers)
  const m = /^bytes=(\d*)-(\d*)$/i.exec(range.trim())
  if (!m || (m[1] === '' && m[2] === '')) return new Response(blob, { status: 200, statusText: 'OK', headers })
  let start: number
  let end: number
  if (m[1] === '') {
    start = Math.max(0, size - Number(m[2]))
    end = size - 1
  } else {
    start = Number(m[1])
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1)
  }
  if (start >= size || start > end) {
    return new Response(null, { status: 416, statusText: 'Range Not Satisfiable', headers: { 'Content-Range': `bytes */${size}` } })
  }
  headers.set('Content-Range', `bytes ${start}-${end}/${size}`)
  headers.set('Content-Length', String(end - start + 1))
  return new Response(blob.slice(start, end + 1), { status: 206, statusText: 'Partial Content', headers })
}

/**
 * Clip files keep their names when a prompt's text is re-recorded; public/voice/manifest.json holds a hash per clip.
 * On every new worker, drop only the cached clips whose hash changed (or everything if we have no earlier manifest).
 */
async function refreshVoiceCache(): Promise<void> {
  const res = await fetch(VOICE_MANIFEST, { cache: 'no-store' })
  if (!res.ok) return
  const next = (await res.clone().json()) as Record<string, string>
  const cache = await caches.open(VOICE_CACHE)
  const manifestKey = new URL(VOICE_MANIFEST, self.location.origin).href
  const prevRes = await cache.match(manifestKey)
  const prev = prevRes ? ((await prevRes.json().catch(() => null)) as Record<string, string> | null) : null
  if (prev) {
    const changed = Object.keys(prev).filter((id) => prev[id] !== next[id])
    await Promise.all(changed.map((id) => cache.delete(new URL(`/voice/${id}.mp3`, self.location.origin).href)))
  } else {
    await voiceExpiration.deleteCacheAndMetadata()
  }
  await (await caches.open(VOICE_CACHE)).put(manifestKey, res)
}
self.addEventListener('activate', (event) => {
  event.waitUntil(Promise.all([
    refreshVoiceCache().catch(() => { /* offline: keep what we have */ }),
    dropRetiredCaches(),
    loadDisguised(),
  ]))
})

function safeOrigin(u: string | undefined): string {
  try { return u ? new URL(u).origin : '' } catch { return '' }
}

/** Hostname matcher for the tile server(s); `{s}`-style placeholders in the template host match any label. */
function tileHostPattern(template: string | undefined): RegExp {
  const hosts = ['tile.openstreetmap.org', '{s}.tile.openstreetmap.org']
  const configured = template?.match(/^https?:\/\/([^/]+)/i)?.[1]?.replace(/:\d+$/, '')
  if (configured) hosts.push(configured)
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const alternatives = hosts.map((h) => h.split(/\{[a-z0-9_-]+\}/i).map(escape).join('[a-z0-9-]+'))
  return new RegExp(`^(?:${alternatives.join('|')})$`, 'i')
}

// ---------------------------------------------------------------- notification clicks
// Registered BEFORE getMessaging(): it handles both our own notifications and the ones FCM auto-displays
// (those carry data.FCM_MSG). The SDK's own handler only focuses the window without navigating, so we stop it.
interface FcmInternalPayload {
  fcmOptions?: { link?: string }
  notification?: { click_action?: string }
  data?: Record<string, string>
}

function targetPath(data: unknown): string {
  const d = (data ?? {}) as { url?: unknown; path?: unknown; FCM_MSG?: FcmInternalPayload }
  const candidates: unknown[] = [
    d.url, d.path, d.FCM_MSG?.fcmOptions?.link, d.FCM_MSG?.data?.url, d.FCM_MSG?.data?.path, d.FCM_MSG?.notification?.click_action,
  ]
  const raw = candidates.find((c): c is string => typeof c === 'string' && c.length > 0) ?? FALLBACK_URL
  try {
    // links may point at another deployment of the app (APP_URL); always open the path on THIS origin
    const u = new URL(raw, self.location.origin)
    // the app lives under /app: add it to legacy paths ("/pin/1"); website pages ("/", "/track/...") stay as they are
    const isApp = u.pathname === '/app' || u.pathname.startsWith('/app/')
    const isSite = u.pathname === '/' || u.pathname.startsWith('/track/')
    const pathname = isApp || isSite ? u.pathname : `/app${u.pathname}`
    return `${pathname}${u.search}${u.hash}` || FALLBACK_URL
  } catch {
    return FALLBACK_URL
  }
}

const isAppUrl = (u: string) => {
  const p = new URL(u, self.location.origin).pathname
  return p === '/app' || p.startsWith('/app/')
}

async function openOrFocus(path: string): Promise<void> {
  const href = new URL(path, self.location.origin).href
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  const ours = windows.filter((c) => new URL(c.url).origin === self.location.origin)
  // prefer a window that already runs the app router (it can navigate in-app without a reload)
  const pick = (list: WindowClient[]) => list.find((c) => c.focused) ?? list.find((c) => c.visibilityState === 'visible') ?? list[0]
  const client = pick(ours.filter((c) => isAppUrl(c.url))) ?? pick(ours)
  if (client) {
    const focused = await client.focus().catch(() => client)
    if (focused.url === href) return
    if (isAppUrl(focused.url) && isAppUrl(href)) {
      // the app's PushSync turns this into an in-app navigation (no reload)
      focused.postMessage({ type: NAVIGATE_MSG, url: path })
      return
    }
    // website pages have no in-app navigation listener: a real navigation (only for windows this worker controls)
    const moved = await focused.navigate(href).catch(() => null)
    if (moved) return
  }
  await self.clients.openWindow(href)
}

self.addEventListener('notificationclick', (event) => {
  event.stopImmediatePropagation()
  event.notification.close()
  event.waitUntil(openOrFocus(targetPath(event.notification.data)))
})

// ---------------------------------------------------------------- Background Sync (offline report queue)
// The page queues reports in IndexedDB (src/lib/offlineQueue.ts) and registers this tag. Uploads need the page's
// Supabase session (localStorage, not readable here), so the worker only wakes the open page(s) and waits for their
// answer: {remaining} reports still waiting → reject so the browser retries the sync later with its own backoff.
// No page open: show a gentle "open Pukaar to send your saved report" notification (when allowed) and finish.
const SYNC_TAG = 'awaaz-report-sync'
const SYNC_MSG = 'awaaz-sync'
const SYNC_REPLY_MS = 25_000
const QUEUE_NOTE_TAG = 'awaaz-queue'

interface SyncEventLike extends ExtendableEvent { readonly tag: string; readonly lastChance?: boolean }

self.addEventListener('sync', (event) => {
  const e = event as SyncEventLike
  if (e.tag !== SYNC_TAG) return
  e.waitUntil(syncQueuedReports(Boolean(e.lastChance)))
})

async function syncQueuedReports(lastChance: boolean): Promise<void> {
  const windows = (await self.clients.matchAll({ type: 'window', includeUncontrolled: true }))
    .filter((c) => new URL(c.url).origin === self.location.origin)
  if (!windows.length) {
    await nudgeToOpen()
    return
  }
  const replies = await Promise.all(windows.map(askPageToFlush))
  if (replies.some((left) => left === 0)) return
  // still waiting (server down / no session yet): let the browser try again later
  if (!lastChance) throw new Error('awaaz: reports still waiting')
}

/** Post {type:'awaaz-sync'} with a reply port; resolves with the page's remaining count (null = no answer). */
function askPageToFlush(client: Client): Promise<number | null> {
  return new Promise((resolve) => {
    const channel = new MessageChannel()
    const timer = setTimeout(() => resolve(null), SYNC_REPLY_MS)
    channel.port1.onmessage = (ev: MessageEvent<{ remaining?: unknown }>) => {
      clearTimeout(timer)
      resolve(typeof ev.data?.remaining === 'number' ? ev.data.remaining : null)
    }
    try {
      client.postMessage({ type: SYNC_MSG }, [channel.port2])
    } catch {
      clearTimeout(timer)
      resolve(null)
    }
  })
}

async function nudgeToOpen(): Promise<void> {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return
  const options: ShowOptions = {
    // bilingual on purpose: the worker cannot read the page's language setting
    body: 'انٹرنیٹ آ گیا ہے۔ محفوظ رپورٹ بھیجنے کے لیے پکار کھولیں۔\nYou are back online. Open Pukaar to send your saved report.',
    icon: ICON,
    badge: BADGE,
    tag: QUEUE_NOTE_TAG,
    renotify: false,
    dir: 'auto',
    timestamp: Date.now(),
    // a vibrate pattern next to silent:true is a TypeError (Notifications spec): leave it out when silent
    ...(disguised ? { silent: true } : { vibrate: [120] }),
    data: { url: FALLBACK_URL, type: 'offline_queue' },
  }
  await self.registration.showNotification(APP_TITLE, options).catch(() => undefined)
}

// ---------------------------------------------------------------- push (FCM web push)
// Our own push handler, registered BEFORE getMessaging() so it runs first and stops the SDK's handler: the SDK cannot
// show silent or alarm notifications (docs/CONTRACT-PUKAAR.md §4.5). It keeps the SDK's contract with the page:
// a visible window gets the payload as a 'push-received' message (src/lib/push.ts onMessage → toast / alarm);
// otherwise we show the notification ourselves, for both `notification` and data-only FCM messages.
type ShowOptions = NotificationOptions & { renotify?: boolean; vibrate?: number[]; timestamp?: number }

interface FcmPushPayload {
  notification?: { title?: string; body?: string; tag?: string; click_action?: string }
  data?: Record<string, string>
  fcmOptions?: { link?: string }
  from?: string
  collapse_key?: string
  fcmMessageId?: string
}

/** Types that buzz harder (an alert someone should act on). */
const URGENT_TYPES = new Set([
  'new_assignment', 'nearby_alert', 'food_alert', 'sos_alert', 'escalation', 'new_info',
  'blood_request', 'donor_request', 'medicine_request',
])
/** data.alarm = '1': long siren-like buzz, stays on screen until touched. */
const ALARM_VIBRATE = [700, 250, 700, 250, 700, 250, 1200]

function readPush(event: PushEvent): FcmPushPayload | null {
  try {
    const json: unknown = event.data?.json()
    return json && typeof json === 'object' ? (json as FcmPushPayload) : null
  } catch {
    return null // not JSON: not an FCM message
  }
}

self.addEventListener('push', (event) => {
  const payload = readPush(event)
  if (!payload) return
  event.stopImmediatePropagation()
  event.waitUntil(handlePush(payload))
})

async function handlePush(payload: FcmPushPayload): Promise<void> {
  const windows = (await self.clients.matchAll({ type: 'window', includeUncontrolled: true }))
    .filter((c) => !c.url.startsWith('chrome-extension://'))
  // Only app pages (/app/...) turn a push into a toast / alarm (src/components/pwa/Toaster.tsx). A visible website tab
  // (/, /track/...) has no listener, so it must not swallow the push: show the system notification instead.
  if (windows.some((c) => c.visibilityState === 'visible' && isAppUrl(c.url))) {
    // same hand-off as the Firebase SDK (isFirebaseMessaging + messageType), so onMessage() in the page fires
    for (const c of windows) c.postMessage({ ...payload, isFirebaseMessaging: true, messageType: 'push-received' })
    return
  }
  await loadDisguised()
  const data = payload.data ?? {}
  const n = payload.notification ?? {}
  const type = data.type || 'notification'
  const silent = disguised || data.silent === '1'
  const alarm = !silent && data.alarm === '1'
  const tag = data.cluster_id || data.tag || n.tag || data.blood_request_id || data.medicine_request_id || undefined
  const title = n.title || data.title || APP_TITLE
  const body = n.body || data.body || ''
  const target = {
    url: data.url || data.path || payload.fcmOptions?.link || n.click_action || FALLBACK_URL,
    type,
    cluster_id: data.cluster_id,
  }
  const options: ShowOptions = {
    body,
    icon: ICON,
    badge: BADGE,
    tag,
    renotify: Boolean(tag) && !silent,
    lang: data.lang || undefined,
    dir: 'auto',
    timestamp: Date.now(),
    requireInteraction: alarm,
    // Notifications spec: `vibrate` together with silent:true throws a TypeError, so a silent / disguised
    // notification carries no vibrate member at all (an empty array still counts as present).
    ...(silent ? { silent: true } : { vibrate: alarm ? ALARM_VIBRATE : URGENT_TYPES.has(type) ? [200, 100, 200] : [120] }),
    data: target,
  }
  try {
    await self.registration.showNotification(title, options)
  } catch (err) {
    // an option this browser rejects must never cost the alert: retry with the bare minimum (still silent if asked)
    console.warn('[sw] notification options rejected, retrying plain:', err)
    await self.registration.showNotification(title, { body, icon: ICON, tag, data: target, ...(silent ? { silent: true } : {}) })
  }
}

// ---------------------------------------------------------------- Firebase Cloud Messaging (subscription upkeep)
// getMessaging() is still initialised: the SDK keeps the push subscription / token fresh (pushsubscriptionchange).
// Its own push and notificationclick listeners never run for our messages (both are stopped above).
const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY as string | undefined,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN as string | undefined,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID as string | undefined,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET as string | undefined,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID as string | undefined,
  appId: import.meta.env.VITE_FIREBASE_APP_ID as string | undefined,
}

if (firebaseConfig.apiKey && firebaseConfig.projectId && firebaseConfig.messagingSenderId && firebaseConfig.appId) {
  try {
    // Must run synchronously during the worker's first evaluation: the SDK adds its listeners here.
    getMessaging(initializeApp(firebaseConfig))
  } catch (err) {
    // Unsupported browser or bad config: caching still works, push simply stays off.
    console.warn('[sw] FCM disabled:', err)
  }
}
