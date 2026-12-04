import clsx from 'clsx'

export type VoiceState = 'idle' | 'listening' | 'thinking' | 'speaking'

/**
 * Five-bar voice indicator (`.pk-wave` in src/index.css). listening = quick small bars, speaking = tall bars,
 * thinking = slow ripple, idle = flat. Decorative: pair it with a text label (aria-live) next to it.
 */
export function VoiceWave({ state, className, barClassName = 'bg-brand-600' }: {
  state: VoiceState; className?: string; barClassName?: string
}) {
  return (
    <span aria-hidden className={clsx('pk-wave', `is-${state}`, className)}>
      {[0, 1, 2, 3, 4].map((i) => <span key={i} className={barClassName} />)}
    </span>
  )
}
