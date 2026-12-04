// Red round SOS button (MapPage, MePage panel; docs/CONTRACT-PUKAAR.md §6.2, §8.5). Owner: W7.
// Press and hold 2 s (a white ring fills, short vibration) -> /sos?trigger=hold, which shows the 5 s countdown with
// Cancel and Silent before anything is sent. A quick tap only shows the hint. An open SOS opens its live screen.
import clsx from 'clsx'
import { Siren } from 'lucide-react'
import { useCallback } from 'react'
import { useNavigate } from 'react-router-dom'
import { useI18n } from '../../lib/i18n'
import { SOS_HOLD_MS } from '../../lib/sos'
import { isSosOpen, useActiveSos } from '../../lib/sosDispatch'
import { SOS_RED } from './meta'
import { useHold } from './useHold'
import './sos.css'

export function SosButton({ size = 64, className }: { size?: number; className?: string }) {
  const { t } = useI18n()
  const nav = useNavigate()
  const active = useActiveSos()
  const open = isSosOpen(active)

  const go = useCallback(() => {
    nav(open ? '/sos' : '/sos?trigger=hold')
  }, [nav, open])

  const { holding, hint, bind } = useHold(SOS_HOLD_MS, go)

  const stroke = Math.max(4, Math.round(size * 0.07))
  const r = (size - stroke) / 2
  const c = 2 * Math.PI * r
  const iconSize = Math.round(size * 0.34)
  const fontSize = Math.max(11, Math.round(size * 0.2))

  return (
    <div className={clsx('relative inline-flex shrink-0 flex-col items-center', className)}>
      <button
        type="button"
        {...(open ? { onClick: go } : bind)}
        aria-label={open ? t('sos.openActive') : t('sos.holdLabel')}
        title={open ? t('sos.openActive') : t('sos.holdLabel')}
        className={clsx(
          'relative inline-flex select-none items-center justify-center rounded-full text-white shadow-lg ring-4 transition-transform duration-150',
          '[touch-action:none] [-webkit-touch-callout:none] [-webkit-user-select:none]',
          holding ? 'scale-95' : 'active:scale-95',
        )}
        style={{ width: size, height: size, background: SOS_RED, ['--tw-ring-color' as string]: `${SOS_RED}40` }}
      >
        {open && <span className="sos-pulse absolute inset-0 rounded-full" style={{ background: SOS_RED }} aria-hidden />}
        <svg className="pointer-events-none absolute inset-0 -rotate-90" width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden>
          <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="rgba(255,255,255,0.28)" strokeWidth={stroke} />
          <circle
            cx={size / 2} cy={size / 2} r={r} fill="none" stroke="#fff" strokeWidth={stroke} strokeLinecap="round"
            strokeDasharray={c}
            strokeDashoffset={holding ? 0 : c}
            style={{ transition: holding ? `stroke-dashoffset ${SOS_HOLD_MS}ms linear` : 'stroke-dashoffset 160ms ease-out' }}
          />
        </svg>
        <span className="pointer-events-none relative flex flex-col items-center gap-0.5 leading-none" aria-hidden>
          <Siren style={{ width: iconSize, height: iconSize }} />
          <span className="font-latin font-black tracking-wide" style={{ fontSize, lineHeight: 1 }}>{t('sos.sos')}</span>
        </span>
      </button>
      {(hint || holding) && !open && (
        <span
          role="status"
          className="pointer-events-none absolute top-full z-10 mt-1.5 whitespace-nowrap rounded-full bg-white px-3 py-1 text-xs font-bold text-red-700 shadow-lg ring-1 ring-red-200"
        >
          {holding ? t('sos.keepHolding') : t('sos.tapHint')}
        </span>
      )}
    </div>
  )
}
