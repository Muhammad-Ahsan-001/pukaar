import clsx from 'clsx'
import { useI18n } from '../../lib/i18n'
import type { Lang } from '../../lib/types'
import { Logo as Mark, Wordmark } from '../brand'

const LANG_LABEL: Record<Lang, string> = { ur: 'اردو', en: 'English' }

/** Brand lockup for the website sections (mark + wordmark). */
export function Logo({ className }: { className?: string }) {
  return (
    <span className={clsx('inline-flex items-center gap-2', className)}>
      <Mark size={40} />
      <Wordmark size="sm" />
    </span>
  )
}

/** Both scripts always visible, so anyone can find their own language. White pill on the light page. */
export function LangToggle({ className }: { className?: string }) {
  const { lang, toggleLang, t } = useI18n()
  return (
    <div role="radiogroup" aria-label={t('landing.langLabel')}
      className={clsx('flex shrink-0 rounded-full bg-white p-1 shadow-card ring-1 ring-line', className)}>
      {(['ur', 'en'] as const).map((l) => (
        <button key={l} type="button" role="radio" aria-checked={lang === l} lang={l}
          onClick={() => { if (lang !== l) toggleLang() }}
          className={clsx(
            'min-h-10 rounded-full px-3 text-sm font-bold transition',
            l === 'ur' ? 'font-urdu leading-none' : 'font-latin',
            lang === l
              ? 'bg-brand-700 text-white shadow-sm'
              : 'text-ink/70 hover:bg-brand-50 hover:text-brand-700',
          )}>
          {LANG_LABEL[l]}
        </button>
      ))}
    </div>
  )
}
