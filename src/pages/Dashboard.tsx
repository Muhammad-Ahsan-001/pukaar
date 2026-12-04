// Responder dashboard (spec §7; docs/CONTRACT-PUKAAR.md §2.2 W6, §6.2, §8.2, §11 W6). Owner: W6.
// Desktop: resizable Queue | Map | Detail (react-resizable-panels v4; drag, collapse, maximise / minimise the map,
// layout remembered per device; Leaflet re-measures after every resize). Phone: List | Map tabs, the detail opens full
// screen. A new emergency rings the full-screen alarm (looping siren, vibration, Acknowledge / Can't take, 60 s
// escalation countdown); calmer alerts (food, water) chime. "Start shift" unlocks audio and keeps the screen awake.
// Variants by organisation type: emergency (1122 / fire / police / water), hospital + blood bank (Qatra panel, W8),
// pharmacy (Mil Gayi view, W9), NGO (food with servings and the correct countdown, soonest expiry first).
import clsx from 'clsx'
import {
  ChevronRight, Clock, Droplet, LayoutList, List, Map as MapIcon, Maximize2, Minimize2, Minus, MousePointerClick,
  PanelLeftClose, PanelLeftOpen, PanelRightClose, PanelRightOpen, Pill, Power, RefreshCw, ShieldCheck, Volume2, VolumeX,
  type LucideIcon,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Group, Panel, Separator, useDefaultLayout, usePanelRef, type LayoutStorage } from 'react-resizable-panels'
import '../components/dashboard/dashboard.css'
import { chime, IncomingAlarm, setSoundEnabled, unlockAudio, useSoundEnabled } from '../components/alarm'
import { ackTimeoutS, type DeclineReason } from '../components/alarm/rules'
import { AttrChips } from '../components/attributes'
import { AlertToasts, type ToastItem } from '../components/dashboard/AlertToast'
import { cardState, type CardState } from '../components/dashboard/AssignmentCard'
import { DailyDigest } from '../components/dashboard/DailyDigest'
import { DashboardMap, type ServiceArea } from '../components/dashboard/DashboardMap'
import { DetailPanel } from '../components/dashboard/DetailPanel'
import { EnableAlertsButton } from '../components/dashboard/EnableAlertsButton'
import { ListPanel } from '../components/dashboard/ListPanel'
import { NoOrgCta, PendingApproval } from '../components/dashboard/OrgGate'
import { OrgTypeIcon, useOrgTypeLabel } from '../components/dashboard/orgTypes'
import { StatsRow } from '../components/dashboard/StatsRow'
import {
  tabOf, type AssignmentActionKind, type CategoryFilter, type DashAssignment, type DashOrg, type DashTab, type MapFocus,
  type UrgencyFilter,
} from '../components/dashboard/types'
import { useAssignments, type LiveState } from '../components/dashboard/useAssignments'
import { isSos, useSosLive } from '../components/dashboard/useSosLive'
import { formatKm, useMediaQuery } from '../components/dashboard/utils'
import { compareFoodExpiry } from '../components/food/time'
import { AppHeader } from '../components/layout/AppHeader'
import { PharmacyDashboard } from '../components/milgayi'
import { QatraHospitalPanel } from '../components/qatra'
import { AiLabel, Spinner } from '../components/ui'
import { useAuth } from '../hooks/useAuth'
import { useShift, type WakeState } from '../hooks/useShift'
import { assignmentAction } from '../lib/api/dashboard'
import { CATEGORY_META, EMERGENCY_CATEGORIES, URGENCY_META } from '../lib/categories'
import { useI18n } from '../lib/i18n'
import { TourLauncher } from '../components/tour'
import { supabase } from '../lib/supabase'
import type { Category, OrgType } from '../lib/types'

const HIGHLIGHT_MS = 45_000
/** On opening the dashboard, unacknowledged emergencies younger than this ring the alarm too. */
const ALARM_ON_LOAD_MS = 15 * 60_000
/** assignment-action `tick` (escalation timers, §8.2): every dashboard calls it every 20 s. */
const TICK_MS = 20_000
const LAYOUT_ID = 'pukaar.dashboard.layout.v1'
const MODULE_KEY = 'pukaar.dashboard.module'
const RAIL_PX = 48

const NGO_TYPES: ReadonlySet<OrgType> = new Set<OrgType>(['food_bank', 'shelter', 'health_ngo'])
const MODULE_ONLY_TYPES: ReadonlySet<OrgType> = new Set<OrgType>(['blood_bank', 'pharmacy'])

type Module = 'incidents' | 'qatra' | 'milgayi'
type PanelId = 'queue' | 'map' | 'detail'

const ts = (iso: string | null | undefined) => (iso ? Date.parse(iso) || 0 : 0)

let toastSeq = 0
const toastId = () => `t${Date.now().toString(36)}${(toastSeq++).toString(36)}`

const safeStorage: LayoutStorage = {
  getItem(k) { try { return localStorage.getItem(k) } catch { return null } },
  setItem(k, v) { try { localStorage.setItem(k, v) } catch { /* storage unavailable */ } },
}

function readModule(): Module | null {
  try {
    const v = localStorage.getItem(MODULE_KEY)
    return v === 'incidents' || v === 'qatra' || v === 'milgayi' ? v : null
  } catch { return null }
}

/** Waiting for this unit to say "I'm taking it". */
function waitingAck(a: DashAssignment): boolean {
  return a.status === 'alerted' && !a.acknowledged_at && !a.declined_at && a.cluster_status !== 'resolved'
}

/**
 * Emergencies ring the full-screen alarm; everything else chimes. Food rescue is always a calm alert (spec §14: the
 * NGO dashboard chimes), even when the AI rated it "high" because it spoils soon.
 */
function ringsAlarm(a: DashAssignment): boolean {
  if (isSos(a)) return true
  if (a.category === 'food') return false
  return a.urgency === 'critical' || a.urgency === 'high' || EMERGENCY_CATEGORIES.has(a.category) || a.dispatched_first
}

/** "Unconfirmed — routed early": dispatched before the AI checks, and not verified since (contract §5.8). */
function isUnconfirmedEarly(a: DashAssignment): boolean {
  return Boolean(a.dispatched_first) && a.cluster_status === 'unconfirmed'
}

const STATE_RANK: Record<CardState, number> = { resolved: 5, in_progress: 4, acknowledged: 3, new: 2, declined: 1 }

/** One card per incident for an organisation owner with several units (main org + temporary demo units). */
function dedupeByCluster(list: DashAssignment[]): DashAssignment[] {
  const best = new Map<string, DashAssignment>()
  for (const a of list) {
    const cur = best.get(a.cluster_id)
    if (!cur) { best.set(a.cluster_id, a); continue }
    const d = STATE_RANK[cardState(a)] - STATE_RANK[cardState(cur)]
    const nearer = (a.distance_m ?? Number.POSITIVE_INFINITY) < (cur.distance_m ?? Number.POSITIVE_INFINITY)
    if (d > 0 || (d === 0 && nearer)) best.set(a.cluster_id, a)
  }
  return list.filter((a) => best.get(a.cluster_id) === a)
}

/** Newest "New info" fact (answers that arrived after dispatch) in the cluster JSON. */
function latestNewInfo(a: DashAssignment): { at: string; label_en: string; label_ur: string; value_en: string; value_ur: string } | null {
  if (!a.attributes) return null
  let best: { at: string; label_en: string; label_ur: string; value_en: string; value_ur: string } | null = null
  for (const v of Object.values(a.attributes)) {
    const loose = v as unknown as { new_info?: boolean; at?: string | null }
    if (!v || !loose.new_info || !loose.at) continue
    if (!best || loose.at > best.at) best = { at: loose.at, label_en: v.label_en, label_ur: v.label_ur, value_en: v.value_en, value_ur: v.value_ur }
  }
  return best
}

function sortQueue(list: DashAssignment[], tab: DashTab, ngo: boolean): DashAssignment[] {
  const prio = (a: DashAssignment) => (isSos(a) ? 9 : URGENCY_META[a.urgency]?.rank ?? 1)
  return [...list].sort((a, b) => {
    if (tab === 'done') return ts(b.resolved_at ?? b.declined_at ?? b.alerted_at) - ts(a.resolved_at ?? a.declined_at ?? a.alerted_at)
    const p = (prio(b) >= 2 ? prio(b) : 0) - (prio(a) >= 2 ? prio(a) : 0)
    if (p) return p
    if (ngo && (a.safe_until || b.safe_until)) {
      const f = compareFoodExpiry(a.safe_until, b.safe_until)
      if (f) return f
    }
    return ts(b.alerted_at) - ts(a.alerted_at)
  })
}

/** Responder / NGO dashboard: live alert queue + map + detail for the signed-in organisation (admin / command: all). */
export default function Dashboard() {
  const { user, profile, role, orgs: authOrgs, refreshProfile } = useAuth()
  const seesAll = role === 'admin' || role === 'command'
  const uid = user?.id
  const profileReady = Boolean(profile)
  const [orgList, setOrgList] = useState<DashOrg[] | null>(null)
  const [checking, setChecking] = useState(false)

  // useAuth().orgs is the primary source; this read of org_directory confirms it (no "register" flash while the auth
  // context loads) and gives admin / command every organisation. Expired temporary demo units are dropped.
  const loadOrgs = useCallback(async () => {
    if (!uid || !profileReady) return
    try {
      let q = supabase.from('org_directory').select('*').order('name')
      if (!seesAll) q = q.eq('owner_id', uid)
      const { data, error } = await q
      setOrgList(error ? (authOrgs as DashOrg[]) : ((data ?? []) as DashOrg[]))
    } catch {
      setOrgList(authOrgs as DashOrg[])
    }
  }, [uid, profileReady, seesAll, authOrgs])

  useEffect(() => { void loadOrgs() }, [loadOrgs])

  const recheck = useCallback(async () => {
    setChecking(true)
    try {
      await refreshProfile()
      await loadOrgs()
    } finally {
      setChecking(false)
    }
  }, [refreshProfile, loadOrgs])

  const raw = orgList ?? (!seesAll && authOrgs.length ? (authOrgs as DashOrg[]) : null)
  const orgs = useMemo(() => {
    if (!raw) return null
    const now = Date.now()
    return raw.filter((o) => !o.expires_at || ts(o.expires_at) > now)
  }, [raw])

  // an alert arrived for a unit this page does not know yet (a temporary demo unit created after the page loaded)
  const reloadOrgs = useCallback(() => { void loadOrgs() }, [loadOrgs])

  if (!profileReady || orgs === null) {
    return <Shell><div className="flex justify-center p-12 text-brand-700"><Spinner className="size-10" /></div></Shell>
  }
  if (!seesAll) {
    if (orgs.length === 0) return <Shell><NoOrgCta /></Shell>
    const approved = orgs.filter((o) => o.approved !== false)
    if (approved.length === 0) {
      return <Shell><PendingApproval orgs={orgs} onRecheck={() => { void recheck() }} checking={checking} /></Shell>
    }
    return <DashboardBody orgs={approved} pendingOrgs={orgs.filter((o) => o.approved === false)} seesAll={false} onUnknownOrg={reloadOrgs} />
  }
  return <DashboardBody orgs={orgs} pendingOrgs={[]} seesAll />
}

function Shell({ children }: { children: ReactNode }) {
  return (
    <div className="flex h-dvh flex-col bg-[var(--color-bg,#FBF8F3)]">
      <AppHeader />
      <main className="min-h-0 flex-1 overflow-y-auto">{children}</main>
    </div>
  )
}

export function DashboardBody({ orgs, pendingOrgs, seesAll, onUnknownOrg }: {
  orgs: DashOrg[]
  pendingOrgs: DashOrg[]
  seesAll: boolean
  /** an assignment arrived for an organisation that is not in `orgs` (e.g. a temporary demo unit made after load) */
  onUnknownOrg?: () => void
}) {
  const { t, pick, lang, dir } = useI18n()
  const isDesktop = useMediaQuery('(min-width: 1024px)')

  // ---- organisation scope ----
  // the "primary" org (a permanent one before temporary demo units) names the header
  const primaryOrgs = useMemo(() => {
    const permanent = orgs.filter((o) => !o.expires_at)
    return permanent.length ? permanent : orgs
  }, [orgs])
  // Default scope = every unit of this account (never pinned to the single org known at load time): a Quick Access
  // account gains temporary demo units while the page is open (My-location mode), and their alerts must still ring.
  const [orgFilter, setOrgFilter] = useState<string>('all')
  const filterOrg = orgFilter === 'all' ? null : orgs.find((o) => o.id === orgFilter) ?? null
  const orgId = filterOrg?.id ?? null
  const headerOrg = filterOrg ?? (!seesAll && primaryOrgs.length === 1 ? primaryOrgs[0] : null)
  /** the daily digest keeps its per-organisation scope for a one-organisation account */
  const digestOrgId = orgId ?? (!seesAll && primaryOrgs.length === 1 ? primaryOrgs[0].id : null)
  const ngo = !seesAll && orgs.every((o) => NGO_TYPES.has(o.org_type))

  // ---- variants / modules ----
  const hospitalOrgs = useMemo(() => orgs.filter((o) => o.org_type === 'hospital' || o.org_type === 'blood_bank'), [orgs])
  const pharmacyOrgs = useMemo(() => orgs.filter((o) => o.org_type === 'pharmacy'), [orgs])
  const modules = useMemo<Module[]>(() => {
    const m: Module[] = []
    const incidentOrgs = orgs.filter((o) => !MODULE_ONLY_TYPES.has(o.org_type) || (o.categories?.length ?? 0) > 0)
    if (seesAll || incidentOrgs.length) m.push('incidents')
    if (!seesAll && hospitalOrgs.length) m.push('qatra')
    if (!seesAll && pharmacyOrgs.length) m.push('milgayi')
    return m.length ? m : ['incidents']
  }, [orgs, seesAll, hospitalOrgs, pharmacyOrgs])
  const [moduleChoice, setModuleChoice] = useState<Module | null>(readModule)
  const module: Module = moduleChoice && modules.includes(moduleChoice)
    ? moduleChoice
    : modules.includes('incidents') && !orgs.every((o) => o.org_type === 'blood_bank') ? 'incidents' : modules[0]
  const pickModule = (m: Module) => {
    setModuleChoice(m)
    try { localStorage.setItem(MODULE_KEY, m) } catch { /* storage unavailable */ }
  }

  // ---- view state ----
  const [tab, setTab] = useState<DashTab>('new')
  const [category, setCategory] = useState<CategoryFilter>('all')
  const [urgency, setUrgency] = useState<UrgencyFilter>('all')
  const [search, setSearch] = useState('')
  const [selectedCluster, setSelectedCluster] = useState<string | null>(null)
  const [focus, setFocus] = useState<MapFocus | null>(null)
  const [view, setView] = useState<'list' | 'map' | 'detail'>('list')
  const [mapWanted, setMapWanted] = useState(false)
  const [followCluster, setFollowCluster] = useState<string | null>(null)
  const [highlight, setHighlight] = useState<ReadonlySet<string>>(() => new Set())
  const [toasts, setToasts] = useState<ToastItem[]>([])
  const [alarmQ, setAlarmQ] = useState<string[]>([])          // cluster ids waiting on the full-screen alarm
  const [seen, setSeen] = useState<Record<string, string>>({}) // assignment id -> newest "New info" the user has seen
  const sound = useSoundEnabled()
  const shift = useShift(orgs)

  const pushToast = useCallback((toast: ToastItem) => setToasts((x) => [...x.slice(-4), toast]), [])
  const dismissToast = useCallback((id: string) => setToasts((x) => x.filter((y) => y.id !== id)), [])

  const unhighlight = useCallback((id: string) => {
    setHighlight((prev) => {
      if (!prev.has(id)) return prev
      const next = new Set(prev)
      next.delete(id)
      return next
    })
  }, [])

  // ---- new alerts: emergencies ring the alarm, the rest chime + toast ----
  const onNew = useCallback((fresh: DashAssignment[]) => {
    const ids = fresh.map((f) => f.assignment_id)
    setHighlight((prev) => new Set([...prev, ...ids]))
    window.setTimeout(() => {
      setHighlight((prev) => {
        const next = new Set(prev)
        for (const id of ids) next.delete(id)
        return next
      })
    }, HIGHLIGHT_MS)
    const ringers = seesAll ? [] : fresh.filter((a) => ringsAlarm(a) && waitingAck(a))
    const calm = fresh.filter((a) => !ringers.includes(a))
    if (ringers.length) {
      setAlarmQ((q) => {
        const add = ringers.map((a) => a.cluster_id).filter((c) => !q.includes(c))
        return add.length ? [...q, ...new Set(add)] : q
      })
    }
    if (calm.length) {
      if (!ringers.length) chime('new')
      const top = sortQueue(calm, 'new', false)[0]
      pushToast({
        id: toastId(), kind: 'new', sos: isSos(top), assignmentId: top.assignment_id, category: top.category,
        urgency: top.urgency, title_en: top.title_en, title_ur: top.title_ur, more: calm.length - 1,
      })
    }
  }, [pushToast, seesAll])

  const { items, loading, error, live, version, loadedKey, pending, act, refresh } = useAssignments(orgId, onNew)

  // reset the selection when switching organisation
  useEffect(() => { setSelectedCluster(null); setCategory('all'); setFollowCluster(null) }, [orgId])

  // alerts for a unit the page does not know yet: reload the organisation list once per new set of unknown units
  const knownOrgIds = useMemo(() => new Set([...orgs, ...pendingOrgs].map((o) => o.id)), [orgs, pendingOrgs])
  const unknownAsked = useRef('')
  useEffect(() => {
    if (seesAll || !onUnknownOrg || loading) return
    const unknown = [...new Set(items.filter((a) => !knownOrgIds.has(a.org_id)).map((a) => a.org_id))].sort().join(',')
    if (unknown && unknown !== unknownAsked.current) {
      unknownAsked.current = unknown
      onUnknownOrg()
    }
  }, [items, knownOrgIds, seesAll, onUnknownOrg, loading])

  const rows = useMemo(() => (seesAll ? items : dedupeByCluster(items)), [items, seesAll])
  const byCluster = useMemo(() => {
    const m = new Map<string, DashAssignment>()
    for (const a of rows) if (!m.has(a.cluster_id)) m.set(a.cluster_id, a)
    return m
  }, [rows])
  const repOf = useCallback((assignmentId: string): DashAssignment | null => {
    const a = items.find((x) => x.assignment_id === assignmentId)
    return a ? byCluster.get(a.cluster_id) ?? a : null
  }, [items, byCluster])

  // unacknowledged recent emergencies already waiting when the dashboard opens ring too
  const seededFor = useRef<string | null>(null)
  useEffect(() => {
    if (seesAll || loading || loadedKey === null || seededFor.current === loadedKey) return
    seededFor.current = loadedKey
    const now = Date.now()
    const waiting = rows.filter((a) => ringsAlarm(a) && waitingAck(a) && now - ts(a.alerted_at) < ALARM_ON_LOAD_MS)
    if (waiting.length) setAlarmQ((q) => [...new Set([...q, ...waiting.map((a) => a.cluster_id)])])
  }, [seesAll, loading, loadedKey, rows])

  // drop alarms that no longer wait (acknowledged here or by a teammate, declined, resolved)
  useEffect(() => {
    setAlarmQ((q) => {
      const next = q.filter((c) => { const a = byCluster.get(c); return a ? waitingAck(a) : loading })
      return next.length === q.length ? q : next
    })
  }, [byCluster, loading])

  const alarm = useMemo(() => {
    // never ring for stale alerts (old demo / test rows touched by a realtime update): 3 h, same as escalation max age
    const fresh = (a: DashAssignment) => Date.now() - ts(a.alerted_at) < 3 * 60 * 60 * 1000
    const list = alarmQ.map((c) => byCluster.get(c)).filter((a): a is DashAssignment => Boolean(a && waitingAck(a) && fresh(a)))
    // newest first within the same tier: an alert that just arrived must not hide behind an older one still ringing
    list.sort((a, b) => Number(isSos(b)) - Number(isSos(a))
      || (URGENCY_META[b.urgency]?.rank ?? 1) - (URGENCY_META[a.urgency]?.rank ?? 1)
      || ts(b.alerted_at) - ts(a.alerted_at))
    return { top: list[0] ?? null, more: Math.max(0, list.length - 1) }
  }, [alarmQ, byCluster])

  const dropAlarm = useCallback((clusterId: string) => setAlarmQ((q) => q.filter((c) => c !== clusterId)), [])

  // ---- "New info": answers that arrive after dispatch flash in (chime + toast + badge until opened) ----
  const lastInfo = useRef(new Map<string, string>())
  useEffect(() => {
    const prev = lastInfo.current
    const next = new Map<string, string>()
    let arrived: { a: DashAssignment; info: NonNullable<ReturnType<typeof latestNewInfo>> } | null = null
    for (const a of rows) {
      const info = latestNewInfo(a)
      next.set(a.assignment_id, info?.at ?? '')
      const before = prev.get(a.assignment_id)
      if (info && before !== undefined && info.at > before && (!arrived || info.at > arrived.info.at)) arrived = { a, info }
    }
    lastInfo.current = next
    if (arrived && arrived.a.status !== 'resolved') {
      chime('info')
      const label = pick(arrived.info.label_en, arrived.info.label_ur)
      const value = pick(arrived.info.value_en, arrived.info.value_ur)
      pushToast({ id: toastId(), kind: 'info', assignmentId: arrived.a.assignment_id, message: t('dashboard.newInfoToast', { label, value }) })
    }
  }, [rows, pick, pushToast, t])

  const newInfoIds = useMemo(() => {
    const s = new Set<string>()
    for (const a of rows) {
      const info = latestNewInfo(a)
      if (info && a.status !== 'resolved' && info.at > (seen[a.assignment_id] ?? '')) s.add(a.assignment_id)
    }
    return s
  }, [rows, seen])

  const markSeen = useCallback((a: DashAssignment) => {
    const at = latestNewInfo(a)?.at ?? a.alerted_at
    setSeen((s) => (s[a.assignment_id] === at ? s : { ...s, [a.assignment_id]: at }))
  }, [])

  // ---- escalation timers: every dashboard ticks every 20 s (§8.2); a paused server backs off quietly ----
  const tickFails = useRef(0)
  useEffect(() => {
    let n = 0
    const run = () => {
      n++
      if (document.visibilityState !== 'visible') return
      if (tickFails.current >= 3 && n % 3 !== 0) return
      assignmentAction({ action: 'tick' })
        .then((r) => {
          tickFails.current = 0
          if (r?.escalated?.length) refresh()
        })
        .catch(() => { tickFails.current++ })
    }
    const first = window.setTimeout(run, 4000)
    const id = window.setInterval(run, TICK_MS)
    return () => { window.clearTimeout(first); window.clearInterval(id) }
  }, [refresh])

  // ---- SOS: active alerts are pinned above every tab, with live location from their sessions ----
  const pinned = useMemo(() => rows
    .filter((a) => isSos(a) && a.status !== 'resolved')
    .sort((x, y) => (x.status === 'alerted' ? 0 : 1) - (y.status === 'alerted' ? 0 : 1) || ts(y.alerted_at) - ts(x.alerted_at)),
  [rows])
  const regular = useMemo(() => rows.filter((a) => !(isSos(a) && a.status !== 'resolved')), [rows])
  const sosSessionIds = useMemo(() => pinned.map((a) => a.sos_session_id).filter((x): x is string => Boolean(x)), [pinned])
  const { live: sosLive } = useSosLive(sosSessionIds)

  // ---- filters ----
  const q = search.trim().toLowerCase()
  const matches = useCallback((a: DashAssignment) => {
    if (category !== 'all' && a.category !== category) return false
    if (urgency !== 'all' && a.urgency !== urgency) return false
    if (!q) return true
    const cat = CATEGORY_META[a.category]
    const hay = [a.title_en, a.title_ur, a.summary_en, a.summary_ur, a.address_text, a.org_name, cat?.en, cat?.ur, a.food_type]
      .filter(Boolean).join(' ').toLowerCase()
    return hay.includes(q)
  }, [category, urgency, q])

  const byTab = useMemo(() => {
    const g: Record<DashTab, DashAssignment[]> = { new: [], active: [], done: [] }
    for (const a of regular) g[tabOf(a)].push(a)
    return g
  }, [regular])

  const counts = useMemo<Record<DashTab, number>>(() => ({
    new: byTab.new.filter(matches).length,
    active: byTab.active.filter(matches).length,
    done: byTab.done.filter(matches).length,
  }), [byTab, matches])

  const categoryCounts = useMemo(() => {
    const c: Partial<Record<Category, number>> = {}
    for (const a of regular) c[a.category] = c[a.category] ?? 0
    for (const a of byTab[tab]) c[a.category] = (c[a.category] ?? 0) + 1
    if (category !== 'all') c[category] = c[category] ?? 0
    return c
  }, [regular, byTab, tab, category])

  const visible = useMemo(() => sortQueue(byTab[tab].filter(matches), tab, ngo), [byTab, tab, matches, ngo])

  const attention = useMemo(() => {
    const s = new Set<DashTab>()
    for (const a of regular) if (highlight.has(a.assignment_id) || newInfoIds.has(a.assignment_id)) s.add(tabOf(a))
    return s
  }, [regular, highlight, newInfoIds])

  const selected = selectedCluster ? byCluster.get(selectedCluster) ?? null : null

  // the map shows every open incident (New + Active, same filters) whatever tab is open, plus SOS and the selection
  const mapItems = useMemo(() => {
    const list = tab === 'done' ? visible : [...byTab.new, ...byTab.active].filter(matches)
    const out = [...pinned, ...list]
    if (selected) out.push(selected)
    const seenIds = new Set<string>()
    return out.filter((a) => (seenIds.has(a.assignment_id) ? false : (seenIds.add(a.assignment_id), true)))
  }, [tab, visible, byTab, matches, pinned, selected])

  const areas = useMemo<ServiceArea[]>(
    () => (filterOrg ? [filterOrg] : seesAll ? [] : primaryOrgs)
      .map((o) => ({ id: o.id, name: o.name, lat: o.lat, lng: o.lng, radius_m: o.radius_m })),
    [filterOrg, seesAll, primaryOrgs],
  )

  // ---- panels (desktop) ----
  const queueRef = usePanelRef()
  const mapRef = usePanelRef()
  const detailRef = usePanelRef()
  const [collapsed, setCollapsed] = useState<Record<PanelId, boolean>>({ queue: false, map: false, detail: false })
  const onPanelResize = useCallback((id: PanelId) => (size: { inPixels: number }) => {
    const c = size.inPixels <= RAIL_PX + 12
    setCollapsed((prev) => (prev[id] === c ? prev : { ...prev, [id]: c }))
  }, [])
  const expand = useCallback((id: PanelId) => {
    const ref = id === 'queue' ? queueRef : id === 'map' ? mapRef : detailRef
    try { ref.current?.expand() } catch { /* not mounted */ }
  }, [queueRef, mapRef, detailRef])
  const collapse = useCallback((id: PanelId) => {
    const ref = id === 'queue' ? queueRef : id === 'map' ? mapRef : detailRef
    try { ref.current?.collapse() } catch { /* not mounted */ }
  }, [queueRef, mapRef, detailRef])
  const mapMaxed = collapsed.queue && collapsed.detail && !collapsed.map
  const toggleMaxMap = useCallback(() => {
    if (mapMaxed) { expand('queue'); expand('detail') } else { expand('map'); collapse('queue'); collapse('detail') }
  }, [mapMaxed, expand, collapse])

  // ---- interactions ----
  const scrollToCard = (id: string) => {
    requestAnimationFrame(() => {
      document.getElementById(`dash-card-${id}`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    })
  }

  /** where an alert is right now (SOS: the live location of the person) */
  const pointOf = useCallback((a: DashAssignment): MapFocus => {
    const l = a.sos_session_id ? sosLive.get(a.sos_session_id) : undefined
    return l && l.lat != null && l.lng != null ? { lat: l.lat, lng: l.lng } : { lat: a.lat, lng: a.lng }
  }, [sosLive])

  const open = useCallback((a: DashAssignment, o: { toggle?: boolean; scroll?: boolean } = {}) => {
    const closing = o.toggle && selectedCluster === a.cluster_id && isDesktop
    setSelectedCluster(closing ? null : a.cluster_id)
    if (!closing) {
      setFocus(pointOf(a))
      markSeen(a)
      if (isDesktop) { if (collapsed.detail) expand('detail') } else setView('detail')
    }
    unhighlight(a.assignment_id)
    if (o.scroll) scrollToCard(a.assignment_id)
  }, [selectedCluster, isDesktop, pointOf, markSeen, collapsed.detail, expand, unhighlight])

  const selectCard = useCallback((a: DashAssignment) => open(a, { toggle: true }), [open])

  const selectFromMap = useCallback((id: string) => {
    const a = repOf(id)
    if (a) open(a, { scroll: true })
  }, [repOf, open])

  const openFromToast = useCallback((id: string) => {
    const a = repOf(id)
    if (!a) return
    setCategory('all'); setUrgency('all'); setSearch('')
    if (!isSos(a) || a.status === 'resolved') setTab(tabOf(a))
    if (module !== 'incidents') pickModule('incidents')
    open(a, { scroll: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repOf, open, module])

  // keep the selected incident visible in the detail after it moves tab
  const onAction = useCallback(async (a: DashAssignment, action: AssignmentActionKind, reason?: DeclineReason) => {
    const prevTab = tab
    const nextTab: DashTab = action === 'resolve' || action === 'decline' ? 'done' : 'active'
    const staysPinned = isSos(a) && action !== 'resolve'
    setSelectedCluster(a.cluster_id)
    if (!staysPinned) setTab(nextTab)
    unhighlight(a.assignment_id)
    if (action === 'ack' || action === 'decline' || action === 'claim') dropAlarm(a.cluster_id)
    scrollToCard(a.assignment_id)
    const res = await act(a, action, reason)
    if (res.ok) {
      pushToast({ id: toastId(), kind: 'ok', message: t(isSos(a) ? `dashboard.sosDone_${action}` : `dashboard.done_${action}`) })
    } else {
      if (!staysPinned) setTab(prevTab)
      pushToast({ id: toastId(), kind: 'error', message: t('dashboard.actionFailed') })
    }
  }, [act, pushToast, t, tab, unhighlight, dropAlarm])

  const onActionVoid = useCallback((a: DashAssignment, action: AssignmentActionKind, reason?: DeclineReason) => {
    void onAction(a, action, reason)
  }, [onAction])

  // ---- SOS follow-on-map ----
  const onFollow = useCallback((a: DashAssignment) => {
    setFollowCluster((cur) => (cur === a.cluster_id ? null : a.cluster_id))
    setSelectedCluster(a.cluster_id)
    if (!isDesktop) { setView('map'); setMapWanted(true) }
  }, [isDesktop])
  const followItem = followCluster ? byCluster.get(followCluster) ?? null : null
  const follow = followItem ? pointOf(followItem) : null

  const toggleSound = () => {
    const next = !sound
    setSoundEnabled(next)
    if (next) { unlockAudio(); chime('info') }
  }

  const showView = (v: 'list' | 'map') => {
    setView(v)
    if (v === 'map') setMapWanted(true)
  }

  const showOrgOnCards = seesAll ? !filterOrg : orgs.length > 1 && !filterOrg && primaryOrgs.length > 1

  // ---- pieces ----
  const shiftBanner = !seesAll && !shift.onShift ? (
    <div className="flex items-center gap-3 border-b border-amber-200 bg-amber-50 px-3 py-2">
      <Power className="size-6 shrink-0 text-amber-700" aria-hidden />
      <p className="min-w-0 flex-1 text-sm font-semibold text-amber-950">{t('dashboard.shiftHint')}</p>
      <button type="button" data-tour="shift" onClick={() => { void shift.start() }} disabled={shift.busy}
        className="inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-2xl bg-green-600 px-3 text-sm font-black text-white shadow-sm active:scale-[0.98] disabled:opacity-60">
        <Power className="size-4" /> {t('dashboard.shiftStart')}
      </button>
    </div>
  ) : null

  const list = (
    <div className="flex h-full min-h-0 flex-col">
      {shiftBanner}
      <div className="min-h-0 flex-1">
        <ListPanel
          tab={tab}
          onTab={setTab}
          counts={counts}
          attention={attention}
          search={search}
          onSearch={setSearch}
          urgency={urgency}
          onUrgency={setUrgency}
          category={category}
          onCategory={setCategory}
          categoryCounts={categoryCounts}
          items={visible}
          loading={loading}
          error={error}
          onRetry={refresh}
          selectedId={selected?.assignment_id ?? null}
          highlightIds={highlight}
          newInfoIds={newInfoIds}
          showOrg={showOrgOnCards}
          onSelect={selectCard}
          pinned={pinned}
        />
      </div>
    </div>
  )

  const map = (
    <DashboardMap
      items={mapItems}
      selectedId={selected?.assignment_id ?? null}
      highlightIds={highlight}
      areas={areas}
      focus={focus}
      fitKey={orgId ?? 'all'}
      ready={!loading && loadedKey === (orgId ?? 'all')}
      onSelect={selectFromMap}
      onBackgroundClick={isDesktop ? undefined : () => setSelectedCluster(null)}
      sosLive={sosLive}
      follow={follow}
      onFollowCancel={() => setFollowCluster(null)}
    />
  )

  const detail = (back: boolean) => selected ? (
    <DetailPanel
      a={selected}
      live={selected.sos_session_id ? sosLive.get(selected.sos_session_id) : undefined}
      pending={pending.has(selected.assignment_id)}
      seenAt={seen[selected.assignment_id] ?? null}
      showOrg={showOrgOnCards}
      following={followCluster === selected.cluster_id}
      onAction={onActionVoid}
      onFollow={onFollow}
      onBack={back ? () => setView('list') : undefined}
      onClose={back ? undefined : () => setSelectedCluster(null)}
    />
  ) : null

  const detailEmpty = (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto bg-[var(--color-bg,#FBF8F3)]">
      <div className="flex flex-col items-center gap-2 px-6 pt-10 pb-6 text-center text-slate-500">
        <MousePointerClick className="size-12 text-slate-300" aria-hidden />
        <p className="text-base font-bold text-slate-700">{t('dashboard.detailEmpty')}</p>
        <p className="max-w-xs text-sm">{t('dashboard.detailEmptyBody')}</p>
      </div>
      <div className="border-t border-slate-200 bg-white">
        <StatsRow orgId={orgId} refreshKey={version} onPickTab={setTab} />
      </div>
      <DailyDigest orgId={digestOrgId} orgName={filterOrg?.name ?? headerOrg?.name} />
    </div>
  )

  const alarmTop = alarm.top
  const moduleBody = module === 'qatra'
    ? <ModuleScroll><QatraHospitalPanel orgs={hospitalOrgs} /></ModuleScroll>
    : module === 'milgayi' ? <ModuleScroll><PharmacyDashboard orgs={pharmacyOrgs} /></ModuleScroll> : null

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-[var(--color-bg,#FBF8F3)]">
      <AppHeader />

      {/* organisation + device controls */}
      <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 bg-white px-3 py-2">
        <OrgHeading org={headerOrg} seesAll={seesAll} ngo={ngo} unitCount={orgs.length} />
        {(seesAll || primaryOrgs.length > 1 || orgs.length > 1) && (
          <label className="flex min-w-0 items-center">
            <span className="sr-only">{t('dashboard.orgFilter')}</span>
            <select
              value={filterOrg ? filterOrg.id : 'all'}
              onChange={(e) => setOrgFilter(e.target.value)}
              className="min-h-11 max-w-[15rem] rounded-xl border border-slate-300 bg-white px-3 text-sm font-semibold"
            >
              <option value="all">{seesAll ? t('dashboard.allOrgs') : t('dashboard.allMyOrgs')}</option>
              {orgs.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name}{o.approved === false ? ` (${t('dashboard.pendingShort')})` : ''}{o.expires_at ? ` · ${t('dashboard.tempUnit')}` : ''}
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="flex-1" />
        <LiveIndicator live={live} onRefresh={refresh} />
        {/* phones: while off shift the banner above the queue carries the button (one band less) */}
        {!seesAll && (shift.onShift || isDesktop) && (
          <ShiftButton onShift={shift.onShift} wake={shift.wake} busy={shift.busy}
            onStart={() => { void shift.start() }} onEnd={() => { void shift.end() }} />
        )}
        <button
          type="button"
          onClick={toggleSound}
          aria-pressed={sound}
          aria-label={sound ? t('dashboard.soundOn') : t('dashboard.soundOff')}
          title={sound ? t('dashboard.soundOn') : t('dashboard.soundOff')}
          className={clsx(
            'inline-flex size-11 items-center justify-center rounded-full border',
            sound ? 'border-brand-600 bg-brand-50 text-brand-700' : 'border-slate-300 bg-white text-slate-500',
          )}
        >
          {sound ? <Volume2 className="size-6" /> : <VolumeX className="size-6" />}
        </button>
        <EnableAlertsButton />
      </div>

      {modules.length > 1 && (
        <div role="tablist" className="flex gap-1.5 overflow-x-auto border-b border-slate-200 bg-white px-3 py-2">
          {modules.map((m) => {
            const Icon: LucideIcon = m === 'qatra' ? Droplet : m === 'milgayi' ? Pill : LayoutList
            const active = module === m
            const n = m === 'incidents' ? byTab.new.length + pinned.filter(waitingAck).length : 0
            return (
              <button key={m} type="button" role="tab" aria-selected={active} onClick={() => pickModule(m)}
                className={clsx(
                  'inline-flex min-h-11 shrink-0 items-center gap-2 rounded-2xl px-4 text-[15px] font-bold transition',
                  active ? 'bg-brand-700 text-white shadow-sm' : 'bg-slate-100 text-slate-700 hover:bg-slate-200',
                )}>
                <Icon className="size-5" aria-hidden /> {t(`dashboard.module_${m}`)}
                {n > 0 && <span className={clsx('font-latin rounded-full px-1.5 text-xs font-extrabold', active ? 'bg-white/25' : 'bg-white')}>{n}</span>}
              </button>
            )
          })}
        </div>
      )}

      {pendingOrgs.length > 0 && (
        <div role="status" className="flex items-center gap-2 border-b border-amber-200 bg-amber-50 px-3 py-2 text-sm font-semibold text-amber-900">
          <Clock className="size-5 shrink-0" />
          <span className="min-w-0 truncate">{t('dashboard.pendingSome', { names: pendingOrgs.map((o) => o.name).join(', ') })}</span>
        </div>
      )}

      {moduleBody ?? (isDesktop ? (
        <DeskLayout
          rtl={dir === 'rtl'}
          dir={dir}
          collapsed={collapsed}
          onPanelResize={onPanelResize}
          expand={expand}
          collapse={collapse}
          refs={{ queue: queueRef, map: mapRef, detail: detailRef }}
          mapMaxed={mapMaxed}
          onToggleMax={toggleMaxMap}
          queue={list}
          map={map}
          detail={detail(false) ?? detailEmpty}
          queueBadge={counts.new + pinned.length}
          hasSelection={Boolean(selected)}
        />
      ) : (
        <>
          {view !== 'detail' && (
            <div className="grid grid-cols-2 gap-1.5 border-b border-slate-200 bg-white px-3 py-2" role="tablist">
              {([['list', List, 'dashboard.viewList'], ['map', MapIcon, 'dashboard.viewMap']] as const).map(([v, Icon, key]) => (
                <button
                  key={v}
                  type="button"
                  role="tab"
                  aria-selected={view === v}
                  onClick={() => showView(v)}
                  className={clsx(
                    'inline-flex min-h-12 items-center justify-center gap-2 rounded-2xl font-bold',
                    view === v ? 'bg-brand-700 text-white shadow-sm' : 'bg-slate-100 text-slate-700',
                  )}
                >
                  <Icon className="size-5" /> {t(key)}
                  {v === 'list' && attention.size > 0 && view !== 'list' && (
                    <span aria-hidden className="awaaz-dash-blink size-3 rounded-full bg-brand-600" />
                  )}
                </button>
              ))}
            </div>
          )}
          <div className="relative min-h-0 flex-1">
            <div className={clsx('absolute inset-0', view === 'list' ? 'block' : 'hidden')}>{list}</div>
            {(mapWanted || view === 'map') && (
              <div className={clsx('absolute inset-0', view === 'map' ? 'block' : 'invisible')} aria-hidden={view !== 'map'}>
                {map}
                {view === 'map' && selected && (
                  <button type="button" onClick={() => setView('detail')}
                    className="absolute inset-x-3 bottom-3 z-10 flex min-h-14 items-center gap-3 rounded-2xl bg-white p-3 text-start shadow-xl ring-1 ring-slate-200">
                    <span className="min-w-0 flex-1">
                      <span dir="auto" className="block truncate text-[15px] font-bold text-ink">
                        {pick(selected.title_en, selected.title_ur) || (lang === 'ur' ? CATEGORY_META[selected.category]?.ur : CATEGORY_META[selected.category]?.en)}
                      </span>
                      <span className="block text-sm text-slate-500">{t('dashboard.openDetails')}</span>
                    </span>
                    <ChevronRight className="size-6 shrink-0 text-slate-400 rtl:rotate-180" />
                  </button>
                )}
              </div>
            )}
            {view === 'detail' && (
              <div className="absolute inset-0 bg-white">{detail(true) ?? list}</div>
            )}
          </div>
        </>
      ))}

      <TourLauncher id="dashboard" ready={!alarmTop} />
      <IncomingAlarm
        open={Boolean(alarmTop)}
        title={alarmTop ? (pick(alarmTop.title_en, alarmTop.title_ur) || (lang === 'ur' ? CATEGORY_META[alarmTop.category]?.ur : CATEGORY_META[alarmTop.category]?.en) || '') : ''}
        body={alarmTop ? pick(alarmTop.summary_en, alarmTop.summary_ur) : ''}
        urgency={alarmTop?.urgency ?? 'high'}
        category={alarmTop?.category ?? null}
        sos={alarmTop ? isSos(alarmTop) : false}
        alertedAt={alarmTop?.alerted_at ?? null}
        escalateAfterS={alarmTop ? ackTimeoutS(alarmTop.category, alarmTop.urgency) : null}
        escalated={Boolean(alarmTop?.escalated_at)}
        unconfirmed={alarmTop ? isUnconfirmedEarly(alarmTop) : false}
        more={alarm.more}
        pending={alarmTop ? pending.has(alarmTop.assignment_id) : false}
        details={alarmTop ? <AlarmDetails a={alarmTop} /> : null}
        onAck={() => { if (alarmTop) { void onAction(alarmTop, 'ack'); open(alarmTop) } }}
        onDeclineReason={(r) => { if (alarmTop) void onAction(alarmTop, 'decline', r) }}
        onView={() => { if (alarmTop) { dropAlarm(alarmTop.cluster_id); open(alarmTop, { scroll: true }) } }}
      />
      <AlertToasts toasts={toasts} onOpen={openFromToast} onDismiss={dismissToast} />
    </div>
  )
}

/** Where + facts on the alarm screen. */
function AlarmDetails({ a }: { a: DashAssignment }) {
  const { t } = useI18n()
  const km = formatKm(a.distance_m, t)
  const eta = a.eta_s != null && a.eta_s > 0 ? Math.max(1, Math.round(a.eta_s / 60)) : null
  // the title and summary above are written by the AI (labelled, spec §15)
  const aiText = Boolean(a.title_en || a.title_ur || a.summary_en || a.summary_ur)
  return (
    <div className="flex flex-col gap-2">
      {aiText && <AiLabel className="self-start" />}
      <p className="flex flex-wrap items-center gap-x-2 text-base text-slate-600">
        <span dir="auto" className="font-semibold text-ink">{a.address_text || t('dashboard.placeUnknown')}</span>
        {km && <span className="font-latin">· {t('dashboard.awayFromYou', { km })}</span>}
        {eta && <span className="font-latin">· {t('dashboard.etaMin', { n: eta })}</span>}
      </p>
      <AttrChips attributes={a.attributes} max={6} />
      {a.org_name && <p className="text-sm text-slate-500">{t('dashboard.alertedUnit', { org: a.org_name })}</p>}
    </div>
  )
}

function ModuleScroll({ children }: { children: ReactNode }) {
  return <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">{children}</div>
}

// ------------------------------------------------------------------ desktop: Queue | Map | Detail
function DeskLayout(p: {
  rtl: boolean
  dir: 'ltr' | 'rtl'
  collapsed: Record<PanelId, boolean>
  onPanelResize: (id: PanelId) => (size: { inPixels: number }) => void
  expand: (id: PanelId) => void
  collapse: (id: PanelId) => void
  refs: Record<PanelId, ReturnType<typeof usePanelRef>>
  mapMaxed: boolean
  onToggleMax: () => void
  queue: ReactNode
  map: ReactNode
  detail: ReactNode
  queueBadge: number
  hasSelection: boolean
}) {
  const { t } = useI18n()
  const { defaultLayout, onLayoutChanged } = useDefaultLayout({ id: LAYOUT_ID, storage: safeStorage })
  const order: PanelId[] = p.rtl ? ['detail', 'map', 'queue'] : ['queue', 'map', 'detail']
  const meta: Record<PanelId, { icon: LucideIcon; label: string; size: string; min: number | string }> = {
    queue: { icon: List, label: t('dashboard.panelQueue'), size: '30', min: 320 },
    map: { icon: MapIcon, label: t('dashboard.panelMap'), size: '40', min: '18' },
    detail: { icon: ShieldCheck, label: t('dashboard.panelDetail'), size: '30', min: 320 },
  }

  const content: Record<PanelId, ReactNode> = {
    queue: p.queue,
    map: (
      <div className="relative h-full w-full">
        {p.map}
        {/* map toolbar: hide / show the side panels, big map, hide map (the group is always LTR) */}
        <div dir="ltr" className="pointer-events-none absolute top-3 right-3 z-10 flex justify-end gap-2">
          <span className="flex gap-2">
            <ToolbarButton
              onClick={() => (p.collapsed[order[0]] ? p.expand(order[0]) : p.collapse(order[0]))}
              label={t(p.collapsed[order[0]] ? 'dashboard.panelExpand' : 'dashboard.panelCollapse', { name: meta[order[0]].label })}
              icon={p.collapsed[order[0]] ? PanelLeftOpen : PanelLeftClose}
            />
            <ToolbarButton
              onClick={p.onToggleMax}
              label={p.mapMaxed ? t('dashboard.mapRestore') : t('dashboard.mapMaximise')}
              icon={p.mapMaxed ? Minimize2 : Maximize2}
              wide
            />
            <ToolbarButton onClick={() => p.collapse('map')} label={t('dashboard.mapMinimise')} icon={Minus} />
            <ToolbarButton
              onClick={() => (p.collapsed[order[2]] ? p.expand(order[2]) : p.collapse(order[2]))}
              label={t(p.collapsed[order[2]] ? 'dashboard.panelExpand' : 'dashboard.panelCollapse', { name: meta[order[2]].label })}
              icon={p.collapsed[order[2]] ? PanelRightOpen : PanelRightClose}
            />
          </span>
        </div>
      </div>
    ),
    detail: p.detail,
  }

  const children: ReactNode[] = []
  order.forEach((id, i) => {
    if (i > 0) {
      children.push(
        <Separator
          key={`sep-${id}`}
          className="group relative flex w-2.5 shrink-0 items-center justify-center bg-slate-100 outline-none hover:bg-brand-100 focus-visible:bg-brand-200"
        >
          <span aria-hidden className="h-12 w-1 rounded-full bg-slate-300 transition group-hover:bg-brand-500" />
        </Separator>,
      )
    }
    const m = meta[id]
    const isCollapsed = p.collapsed[id]
    const Icon = m.icon
    children.push(
      <Panel
        key={id}
        id={id}
        panelRef={p.refs[id]}
        defaultSize={m.size}
        minSize={m.min}
        collapsible
        collapsedSize={RAIL_PX}
        onResize={p.onPanelResize(id)}
        className="h-full"
      >
        <div dir={p.dir} data-tour={`panel-${id}`} className="relative h-full min-h-0 overflow-hidden bg-white">
          {isCollapsed ? (
            <button
              type="button"
              onClick={() => p.expand(id)}
              aria-label={t('dashboard.panelExpand', { name: m.label })}
              title={t('dashboard.panelExpand', { name: m.label })}
              className="flex h-full w-full flex-col items-center gap-3 bg-white py-3 text-slate-600 hover:bg-slate-50"
            >
              <Icon className="size-6 shrink-0" />
              <span className="text-sm font-bold" style={{ writingMode: 'vertical-rl' }}>{m.label}</span>
              {id === 'queue' && p.queueBadge > 0 && (
                <span className="font-latin inline-flex h-6 min-w-6 items-center justify-center rounded-full bg-brand-600 px-1.5 text-xs font-extrabold text-white">{p.queueBadge}</span>
              )}
              {id === 'detail' && p.hasSelection && <span className="size-2.5 rounded-full bg-brand-600" aria-hidden />}
            </button>
          ) : (
            content[id]
          )}
        </div>
      </Panel>,
    )
  })

  return (
    <div className="flex min-h-0 flex-1" dir="ltr">
      <Group
        id="pukaar-dashboard"
        orientation="horizontal"
        defaultLayout={defaultLayout}
        onLayoutChanged={onLayoutChanged}
        className="h-full w-full"
      >
        {children}
      </Group>
    </div>
  )
}

function ToolbarButton({ onClick, label, icon: Icon, wide }: { onClick: () => void; label: string; icon: LucideIcon; wide?: boolean }) {
  return (
    <button type="button" onClick={onClick} aria-label={label} title={label}
      className={clsx(
        'pointer-events-auto inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded-full bg-white text-sm font-bold text-ink shadow-md ring-1 ring-slate-200 hover:bg-slate-50',
        wide && 'px-3',
      )}>
      <Icon className="size-5 shrink-0" />
      {wide && <span className="hidden xl:inline">{label}</span>}
    </button>
  )
}

// ------------------------------------------------------------------ header pieces
function OrgHeading({ org, seesAll, ngo, unitCount }: { org: DashOrg | null; seesAll: boolean; ngo: boolean; unitCount: number }) {
  const { t } = useI18n()
  const typeLabel = useOrgTypeLabel()
  if (!org) {
    return (
      <div className="flex min-w-0 items-center gap-2">
        <span className="inline-flex size-11 shrink-0 items-center justify-center rounded-full bg-brand-600 text-white shadow-sm">
          <ShieldCheck className="size-5" />
        </span>
        <div className="min-w-0">
          <div className="truncate text-base font-extrabold">{seesAll ? t('dashboard.adminTitle') : t('dashboard.title')}</div>
          <div className="truncate text-sm text-slate-500">
            {seesAll ? t('dashboard.adminSubtitle') : t('dashboard.unitsCount', { n: unitCount })}
          </div>
        </div>
      </div>
    )
  }
  const radius = org.radius_m ? formatKm(org.radius_m, t) : null
  return (
    <div className="flex min-w-0 items-center gap-2">
      <OrgTypeIcon type={org.org_type} size={44} />
      <div className="min-w-0">
        <div className="truncate text-base font-extrabold">{org.name}</div>
        <div className="truncate text-sm text-slate-500">
          {typeLabel(org.org_type)}
          {ngo && <> · {t('dashboard.variantNgo')}</>}
          {radius ? <> · {t('dashboard.serviceRadius', { km: radius })}</> : null}
        </div>
      </div>
    </div>
  )
}

function ShiftButton({ onShift, wake, busy, onStart, onEnd }: {
  onShift: boolean; wake: WakeState; busy: boolean; onStart: () => void; onEnd: () => void
}) {
  const { t } = useI18n()
  if (!onShift) {
    return (
      <button type="button" data-tour="shift" onClick={onStart} disabled={busy}
        className="inline-flex min-h-11 items-center gap-2 rounded-full bg-green-600 px-4 text-sm font-black text-white shadow-sm active:scale-[0.98] disabled:opacity-60">
        <Power className="size-5" /> {t('dashboard.shiftStart')}
      </button>
    )
  }
  const wakeNote = wake === 'on' ? t('dashboard.shiftScreenOn') : wake === 'unsupported' ? t('dashboard.shiftNoWake') : t('dashboard.shiftScreenOff')
  return (
    <button type="button" onClick={onEnd} disabled={busy} title={`${wakeNote} · ${t('dashboard.shiftEnd')}`}
      className="inline-flex min-h-11 items-center gap-2 rounded-full border border-green-300 bg-green-50 px-3 text-sm font-bold text-green-800 hover:bg-green-100 disabled:opacity-60">
      <span className="relative inline-flex size-3">
        <span className="absolute inset-0 rounded-full bg-green-500 opacity-60 motion-safe:animate-ping" />
        <span className="relative inline-flex size-3 rounded-full bg-green-600" />
      </span>
      <span>{t('dashboard.shiftOn')}</span>
      <span className="hidden text-xs font-semibold text-green-700 sm:inline">· {wakeNote}</span>
    </button>
  )
}

function LiveIndicator({ live, onRefresh }: { live: LiveState; onRefresh: () => void }) {
  const { t } = useI18n()
  const color = live === 'live' ? '#16A34A' : live === 'connecting' ? '#CA8A04' : '#B45309'
  const label = live === 'live' ? t('dashboard.live') : live === 'connecting' ? t('dashboard.connecting') : t('dashboard.offlineRetry')
  return (
    <button
      type="button"
      onClick={onRefresh}
      title={`${label} · ${t('dashboard.refresh')}`}
      aria-label={`${label} · ${t('dashboard.refresh')}`}
      className="inline-flex min-h-11 items-center gap-2 rounded-full border border-slate-200 bg-white px-3 text-sm font-bold hover:bg-slate-50"
      style={{ color }}
    >
      <span className="relative inline-flex size-3">
        {live === 'live' && <span className="absolute inset-0 rounded-full opacity-60 motion-safe:animate-ping" style={{ background: color }} />}
        <span className="relative inline-flex size-3 rounded-full" style={{ background: color }} />
      </span>
      <span className="hidden sm:inline">{label}</span>
      <RefreshCw className="size-4 text-slate-400" />
    </button>
  )
}
