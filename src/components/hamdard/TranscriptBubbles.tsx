// Live transcript bubbles for both sides (docs/CONTRACT-PUKAAR.md §2.3, §5.2). Owner: W3.
// Hamdard on the reading-start side, the user on the end side (flips with RTL). A bubble whose text is still empty
// shows typing dots (a committed voice turn waiting for its transcript). Tool steps show as small centred pills so the
// user sees what Hamdard did ("Report sent"); system notes are for the server only.
import clsx from 'clsx'
import { Check, HeartHandshake, X } from 'lucide-react'
import { useEffect, useRef } from 'react'
import type { ConversationTurn } from '../../lib/contract'
import { useI18n } from '../../lib/i18n'
import './hamdard.css'

function HamdardAvatar() {
  return (
    <span className="mt-1 inline-flex size-8 shrink-0 items-center justify-center rounded-full bg-brand-700 text-white" aria-hidden>
      <HeartHandshake className="size-4" />
    </span>
  )
}

function Typing() {
  return <span className="hd-typing text-slate-500" aria-hidden><i /><i /><i /></span>
}

export function TranscriptBubbles({ turns, autoScroll = true, className }: {
  turns: ConversationTurn[]
  autoScroll?: boolean
  className?: string
}) {
  const { t } = useI18n()
  const end = useRef<HTMLLIElement>(null)
  const last = turns[turns.length - 1]
  const lastKey = last ? `${last.id}:${last.text.length}:${turns.length}` : ''

  useEffect(() => {
    if (!autoScroll || !lastKey) return
    end.current?.scrollIntoView({ block: 'end', behavior: 'smooth' })
  }, [lastKey, autoScroll])

  return (
    <ol className={clsx('flex flex-col gap-3', className)} aria-live="polite" aria-relevant="additions text">
      {turns.map((turn) => {
        if (turn.role === 'system') return null
        if (turn.role === 'tool') {
          const ok = turn.tool?.ok !== false
          const name = turn.tool?.name ?? turn.text
          return (
            <li key={turn.id} className="hd-pop flex justify-center">
              <span className={clsx(
                'inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-sm font-semibold',
                ok ? 'bg-green-50 text-green-800' : 'bg-slate-100 text-slate-600',
              )}>
                {ok ? <Check className="size-4" aria-hidden /> : <X className="size-4" aria-hidden />}
                {t(`hamdard.tool_${name}`)}
                {!ok && <span className="font-normal">({t('hamdard.tool_failed')})</span>}
              </span>
            </li>
          )
        }
        const mine = turn.role === 'user'
        return (
          <li key={turn.id} data-turn={turn.role} className={clsx('hd-pop flex items-start gap-2', mine ? 'justify-end' : 'justify-start')}>
            {!mine && <HamdardAvatar />}
            <div
              className={clsx(
                'max-w-[85%] rounded-3xl px-4 py-2.5 text-[17px] leading-relaxed shadow-sm',
                mine ? 'rounded-ee-md bg-brand-50 text-ink ring-1 ring-brand-100' : 'rounded-ss-md bg-white text-ink ring-1 ring-slate-200',
              )}
            >
              <span className="sr-only">{mine ? t('hamdard.you') : t('hamdard.title')}: </span>
              {turn.text ? <p dir="auto" className="whitespace-pre-wrap break-words">{turn.text}</p> : <Typing />}
            </div>
          </li>
        )
      })}
      <li ref={end} className="h-0" aria-hidden />
    </ol>
  )
}
