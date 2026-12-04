// Pukaar wordmark (docs/CONTRACT-PUKAAR.md §6.3). Owner: W10.
// Text only (hosts place <Logo/> next to it when they want the mark). The name shows in the current language, with
// the other script beside it from size md up, so both Urdu and English readers recognise the brand.
import clsx from 'clsx'
import { translate, useI18n } from '../../lib/i18n'

const NAME = {
  sm: { ur: 'text-xl leading-[1.6]', en: 'text-lg leading-tight' },
  md: { ur: 'text-2xl leading-[1.6]', en: 'text-2xl leading-tight' },
  lg: { ur: 'text-5xl leading-[1.55]', en: 'text-5xl leading-none' },
} as const
const OTHER = { sm: '', md: 'text-sm', lg: 'text-xl' } as const
const TAG = { sm: 'text-xs', md: 'text-sm', lg: 'text-lg' } as const

export function Wordmark({ size = 'md', withTagline = false }: { size?: 'sm' | 'md' | 'lg'; withTagline?: boolean }) {
  const { t, lang } = useI18n()
  const other = lang === 'ur' ? 'en' : 'ur'
  return (
    <span className="inline-flex min-w-0 flex-col">
      <span className="inline-flex items-baseline gap-2">
        <span
          lang={lang}
          className={clsx(
            'font-black tracking-tight text-brand-700',
            lang === 'ur' ? 'font-urdu' : 'font-latin',
            NAME[size][lang],
          )}
        >
          {t('common.appName')}
        </span>
        {size !== 'sm' && (
          <span
            lang={other}
            aria-hidden
            className={clsx('font-bold text-brand-600/80', other === 'ur' ? 'font-urdu leading-[1.6]' : 'font-latin leading-none', OTHER[size])}
          >
            {translate(other, 'common.appName')}
          </span>
        )}
      </span>
      {withTagline && (
        <span className={clsx('font-semibold text-muted', TAG[size], lang === 'ur' ? 'leading-[1.9]' : 'leading-snug')}>
          {t('common.tagline')}
        </span>
      )}
    </span>
  )
}
