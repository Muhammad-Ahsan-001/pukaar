// "Hamdard is listening / thinking / speaking" indicator (docs/CONTRACT-PUKAAR.md §2.3, §5.2). Owner: W3.
// A big calm orb (icon-first, readable without text) plus a short label read out by screen readers.
import clsx from 'clsx'
import { CloudOff, Keyboard, Loader2, Mic, MicOff } from 'lucide-react'
import type { ConversationMode } from '../../lib/contract'
import { useI18n } from '../../lib/i18n'
import type { HamdardStatus } from '../../hooks/useHamdardSession'
import './hamdard.css'

export function statusLabelKey(status: HamdardStatus, mode: ConversationMode, o?: { micMuted?: boolean; ended?: boolean }): string {
  if (o?.ended && status === 'idle') return 'hamdard.status_ended'
  if (o?.micMuted && mode === 'realtime' && status !== 'speaking' && status !== 'thinking') return 'hamdard.micMuted'
  if (status === 'idle') return `hamdard.status_idle_${mode}`
  return `hamdard.status_${status}`
}

export function StatusOrb({ status, mode, level = 0, size = 112, micMuted, className }: {
  status: HamdardStatus
  mode: ConversationMode
  /** mic level 0..1 (turn mode) */
  level?: number
  size?: number
  micMuted?: boolean
  className?: string
}) {
  const error = status === 'error'
  const icon = size * 0.38
  let inner
  if (status === 'connecting') inner = <Loader2 className="motion-safe:animate-spin" style={{ width: icon, height: icon }} aria-hidden />
  else if (status === 'thinking') inner = <span className="hd-dots" aria-hidden><i /><i /><i /></span>
  else if (status === 'speaking') inner = <span className="hd-bars" aria-hidden><i /><i /><i /><i /></span>
  else if (error) inner = <CloudOff style={{ width: icon, height: icon }} aria-hidden />
  else if (micMuted) inner = <MicOff style={{ width: icon, height: icon }} aria-hidden />
  else if (mode === 'text') inner = <Keyboard style={{ width: icon, height: icon }} aria-hidden />
  else inner = <Mic style={{ width: icon, height: icon }} aria-hidden />

  const active = status === 'listening' || status === 'speaking'
  return (
    <span
      className={clsx(
        'hd-orb shrink-0 transition-colors duration-200',
        error ? 'bg-slate-200 text-slate-500'
          : micMuted ? 'bg-slate-100 text-slate-600 ring-2 ring-slate-300'
            : active ? 'bg-brand-600 text-white shadow-lg' : 'bg-brand-700 text-white shadow-md',
        className,
      )}
      style={{ width: size, height: size }}
      data-status={status}
    >
      {/* halo: pulses while listening / connecting; follows the voice level in turn mode */}
      <span
        className={clsx('hd-ring', error || micMuted ? 'bg-transparent' : 'bg-brand-500/30')}
        style={level > 0 ? { transform: `scale(${1 + Math.min(1, level) * 0.45})`, opacity: 0.6, animation: 'none' } : undefined}
        aria-hidden
      />
      <span className="relative inline-flex items-center justify-center" style={{ height: size * 0.5, width: size * 0.5 }}>{inner}</span>
    </span>
  )
}

/** Orb + one-line status label (aria-live so the change is announced). */
export function StatusIndicator({ status, mode, level, micMuted, ended, size = 112, compact }: {
  status: HamdardStatus
  mode: ConversationMode
  level?: number
  micMuted?: boolean
  ended?: boolean
  size?: number
  compact?: boolean
}) {
  const { t } = useI18n()
  const label = t(statusLabelKey(status, mode, { micMuted, ended }))
  if (compact) {
    return (
      <div className="flex items-center gap-2" role="status" aria-live="polite">
        <StatusOrb status={status} mode={mode} level={level} micMuted={micMuted} size={36} />
        <span className="text-base font-semibold text-slate-700">{label}</span>
      </div>
    )
  }
  return (
    <div className="flex flex-col items-center gap-3" role="status" aria-live="polite">
      <StatusOrb status={status} mode={mode} level={level} micMuted={micMuted} size={size} />
      <span className="text-lg font-semibold text-slate-700">{label}</span>
    </div>
  )
}
