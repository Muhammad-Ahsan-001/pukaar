// MePage SOS section (docs/CONTRACT-PUKAAR.md §6.2, §8.5). Owner: W7.
// Hold-2s SOS button, Guardian Listening, "How SOS works", ways to start (shake / app icon / hidden triple-tap /
// volume = disabled "Coming soon in the Android app"), trusted SMS contact, disguise PIN, and "My SOS log".
import clsx from 'clsx'
import {
  Check, Ear, EyeOff, Hand, KeyRound, Loader2, MapPinned, MessageSquareText, MousePointerClick, Phone, Smartphone, TimerReset,
  Vibrate, Volume2, type LucideIcon,
} from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { CATEGORY_META, URGENCY_META } from '../../lib/categories'
import { clearDisguisePin, hasDisguisePin, setDisguisePin } from '../../lib/disguise'
import { getTrustedContact, setTrustedContact } from '../../lib/emergency'
import { useI18n } from '../../lib/i18n'
import { maskPhone } from '../../lib/phone'
import { STATUS_META } from '../../lib/status'
import type { AppNotification } from '../../lib/types'
import { SOS_RED } from './meta'
import { motionSupported, requestMotionPermission, setSosSetting, useSosSettings } from './settings'
import { SosButton } from './SosButton'
import { SosLog } from './SosLog'
import { PinPad } from './SosScreenParts'
import { vibrate } from './sosClient'
import './sos.css'

const STEPS: { icon: LucideIcon; color: string; key: string }[] = [
  { icon: Hand, color: SOS_RED, key: 'sos.how1' },
  { icon: TimerReset, color: URGENCY_META.high.color, key: 'sos.how2' },
  { icon: MapPinned, color: CATEGORY_META.safety.color, key: 'sos.how3' },
  { icon: Phone, color: STATUS_META.verified.color, key: 'sos.how4' },
]

function Toggle({ on, busy, disabled, onToggle, label }: {
  on: boolean; busy?: boolean; disabled?: boolean; onToggle: () => void; label: string
}) {
  return (
    <button
      type="button" role="switch" aria-checked={on} aria-label={label} onClick={onToggle} disabled={busy || disabled}
      className={clsx(
        'inline-flex h-12 w-20 shrink-0 items-center rounded-full p-1 transition disabled:opacity-50',
        on ? 'justify-end bg-green-600' : 'justify-start bg-slate-300',
      )}
    >
      <span className="inline-flex size-10 items-center justify-center rounded-full bg-white shadow">
        {busy ? <Loader2 className="size-5 animate-spin text-slate-500" /> : on ? <Check className="size-5 text-green-600" /> : null}
      </span>
    </button>
  )
}

function Row({ icon: Icon, title, body, muted, children }: { icon: LucideIcon; title: string; body: ReactNode; muted?: boolean; children?: ReactNode }) {
  return (
    <div className={clsx('flex items-center gap-3 py-2', muted && 'opacity-60')}>
      <span className={clsx('inline-flex size-12 shrink-0 items-center justify-center rounded-2xl text-white', muted ? 'bg-slate-400' : '')}
        style={muted ? undefined : { background: CATEGORY_META.safety.color }}>
        <Icon className="size-6" />
      </span>
      <div className="min-w-0 flex-1">
        <div className="font-bold">{title}</div>
        <div className="text-sm text-slate-600">{body}</div>
      </div>
      {children}
    </div>
  )
}

function ContactRow() {
  const { t } = useI18n()
  const [saved, setSaved] = useState<string | null>(getTrustedContact)
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState('')
  const [error, setError] = useState(false)

  const save = () => {
    if (!value.trim()) { setTrustedContact(null); setSaved(null); setEditing(false); return }
    const v = setTrustedContact(value)
    if (!v) { setError(true); return }
    setSaved(v)
    setEditing(false)
    setError(false)
    vibrate(30)
  }

  return (
    <div className="py-2">
      <Row icon={MessageSquareText} title={t('sos.contactTitle')} body={saved ? <span dir="ltr" className="font-latin">{maskPhone(saved)}</span> : t('sos.contactBody')}>
        {!editing && (
          <button type="button" onClick={() => { setEditing(true); setValue(''); setError(false) }}
            className="min-h-12 shrink-0 rounded-2xl bg-white px-4 font-bold text-brand-700 ring-1 ring-slate-200 active:bg-slate-50">
            {saved ? t('sos.change') : t('sos.add')}
          </button>
        )}
      </Row>
      {editing && (
        <div className="mt-1 flex gap-2">
          <input
            type="tel" inputMode="tel" autoComplete="tel" dir="ltr" value={value} onChange={(e) => { setValue(e.target.value); setError(false) }}
            placeholder="03XX XXXXXXX" aria-label={t('sos.contactTitle')} aria-invalid={error}
            className={clsx('font-latin min-h-12 min-w-0 flex-1 rounded-2xl border bg-white px-4 text-lg', error ? 'border-red-400' : 'border-slate-300')}
          />
          <button type="button" onClick={save} className="min-h-12 shrink-0 rounded-2xl bg-brand-700 px-4 font-bold text-white">{t('sos.save')}</button>
        </div>
      )}
      {error && <p role="alert" className="mt-1 text-sm font-semibold text-red-700">{t('sos.contactInvalid')}</p>}
    </div>
  )
}

function PinRow() {
  const { t } = useI18n()
  const [has, setHas] = useState(hasDisguisePin)
  const [editing, setEditing] = useState(false)
  const [done, setDone] = useState(false)
  return (
    <div className="py-2">
      <Row icon={KeyRound} title={t('sos.pinRowTitle')} body={done ? t('sos.pinSaved') : has ? t('sos.pinRowSet') : t('sos.pinRowNone')}>
        {!editing && (
          <button type="button" onClick={() => { setEditing(true); setDone(false) }}
            className="min-h-12 shrink-0 rounded-2xl bg-white px-4 font-bold text-brand-700 ring-1 ring-slate-200 active:bg-slate-50">
            {has ? t('sos.change') : t('sos.add')}
          </button>
        )}
      </Row>
      {editing && (
        <div className="mt-2 flex flex-col items-center gap-2">
          <PinPad
            title={t('sos.pinCreate')} sub={t('sos.pinCreateSub')}
            onComplete={async (pin) => { await setDisguisePin(pin); setHas(true); setEditing(false); setDone(true); vibrate(30); return true }}
            onCancel={() => setEditing(false)}
          />
          {has && (
            <button type="button" onClick={() => { clearDisguisePin(); setHas(false); setEditing(false) }}
              className="min-h-11 text-sm font-semibold text-slate-600 underline">{t('sos.pinRemove')}</button>
          )}
        </div>
      )}
    </div>
  )
}

export function SosPanel({ uid, notifications }: { uid: string | undefined; notifications: AppNotification[] | null }) {
  const { t } = useI18n()
  const nav = useNavigate()
  const settings = useSosSettings()
  const [shakeBusy, setShakeBusy] = useState(false)
  const [shakeMsg, setShakeMsg] = useState<string | null>(null)
  const canShake = motionSupported()

  async function toggleShake() {
    setShakeMsg(null)
    if (settings.shake) { setSosSetting('shake', false); return }
    setShakeBusy(true)
    try {
      // must run inside the tap (iOS permission prompt)
      const p = await requestMotionPermission()
      if (p === 'granted') { setSosSetting('shake', true); vibrate([40, 40, 40]) }
      else setShakeMsg(p === 'denied' ? 'sos.shakeDenied' : 'sos.shakeUnsupported')
    } finally {
      setShakeBusy(false)
    }
  }

  return (
    <section aria-labelledby="sos-panel-title" className="sos-screen overflow-hidden rounded-3xl bg-white shadow-sm ring-1 ring-slate-200">
      <div className="flex items-center gap-4 bg-red-50 p-4">
        <SosButton size={84} />
        <div className="min-w-0 flex-1">
          <h2 id="sos-panel-title" className="text-lg font-black text-red-700">{t('sos.meTitle')}</h2>
          <p className="mt-1 text-sm text-slate-700">{t('sos.meIntro')}</p>
        </div>
      </div>

      <div className="px-4 pt-3">
        <button
          type="button" onClick={() => nav('/sos?mode=guardian')}
          className="flex min-h-16 w-full items-center gap-3 rounded-2xl bg-violet-50 p-3 text-start ring-1 ring-violet-200 active:bg-violet-100"
        >
          <span className="inline-flex size-12 shrink-0 items-center justify-center rounded-2xl bg-violet-600 text-white"><Ear className="size-6" /></span>
          <span className="min-w-0 flex-1">
            <span className="block font-black">{t('sos.guardianStart')}</span>
            <span className="block text-sm text-slate-600">{t('sos.guardianStartSub')}</span>
          </span>
        </button>
        <button
          type="button" onClick={() => nav('/sos')}
          className="mt-2 flex min-h-14 w-full items-center gap-3 rounded-2xl bg-white p-3 text-start ring-1 ring-slate-200 active:bg-slate-50"
        >
          <span className="inline-flex size-10 shrink-0 items-center justify-center rounded-xl bg-slate-800 text-white"><EyeOff className="size-5" /></span>
          <span className="min-w-0 flex-1 font-bold">{t('sos.openSosScreen')}</span>
        </button>
      </div>

      {/* how it works: four icon steps */}
      <div className="px-4 pt-3">
        <h3 className="text-sm font-bold text-slate-500">{t('sos.howTitle')}</h3>
        <ol className="mt-2 grid grid-cols-4 gap-2">
          {STEPS.map(({ icon: Icon, color, key }, i) => (
            <li key={key} className="flex flex-col items-center gap-1.5 text-center">
              <span className="relative inline-flex size-12 items-center justify-center rounded-2xl text-white" style={{ background: color }}>
                <Icon className="size-6" />
                <span className="font-latin absolute -end-1.5 -top-1.5 inline-flex size-5 items-center justify-center rounded-full bg-white text-[11px] font-black text-slate-700 ring-1 ring-slate-200">
                  {i + 1}
                </span>
              </span>
              <span className="text-xs text-slate-700">{t(key)}</span>
            </li>
          ))}
        </ol>
      </div>

      {/* other ways to start SOS */}
      <div className="px-4 pt-3">
        <h3 className="text-sm font-bold text-slate-500">{t('sos.waysTitle')}</h3>
        <Row
          icon={Vibrate} title={t('sos.shakeTitle')}
          body={shakeMsg ? <span className="font-semibold text-amber-700">{t(shakeMsg)}</span> : canShake ? t('sos.shakeBody') : t('sos.shakeUnsupported')}
        >
          <Toggle on={settings.shake && canShake} busy={shakeBusy} disabled={!canShake} onToggle={() => { void toggleShake() }} label={t('sos.shakeTitle')} />
        </Row>
        <div className="h-px bg-slate-100" />
        <Row icon={MousePointerClick} title={t('sos.tripleTitle')} body={t('sos.tripleBody')} />
        <div className="h-px bg-slate-100" />
        <Row icon={Smartphone} title={t('sos.shortcutTitle')} body={t('sos.shortcutBody')} />
        <div className="h-px bg-slate-100" />
        {/* volume keys never reach a browser / PWA (AUDIT): honest disabled row, not wired */}
        <Row icon={Volume2} title={t('sos.volTitle')} body={t('sos.volComingSoon')} muted>
          <Toggle on={false} disabled onToggle={() => undefined} label={t('sos.volTitle')} />
        </Row>
      </div>

      <div className="px-4 pt-1">
        <div className="h-px bg-slate-100" />
        <ContactRow />
        <div className="h-px bg-slate-100" />
        <PinRow />
      </div>

      <SosLog uid={uid} notifications={notifications} />
    </section>
  )
}
