// Text chat input for Hamdard: always available, Urdu / Roman Urdu / English (dir="auto") (§2.3). Owner: W3.
import clsx from 'clsx'
import { SendHorizontal } from 'lucide-react'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useI18n } from '../../lib/i18n'

export function TextComposer({ onSend, disabled, autoFocus, className }: {
  onSend(text: string): void
  disabled?: boolean
  autoFocus?: boolean
  className?: string
}) {
  const { t } = useI18n()
  const [text, setText] = useState('')
  const input = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    if (autoFocus) input.current?.focus({ preventScroll: true })
  }, [autoFocus])

  const submit = (e?: FormEvent) => {
    e?.preventDefault()
    const v = text.trim()
    if (!v || disabled) return
    onSend(v)
    setText('')
    input.current?.focus({ preventScroll: true })
  }

  return (
    <form onSubmit={submit} className={clsx('flex items-end gap-2', className)}>
      <label className="sr-only" htmlFor="hamdard-composer">{t('hamdard.typeHere')}</label>
      <textarea
        id="hamdard-composer"
        ref={input}
        dir="auto"
        rows={1}
        value={text}
        maxLength={600}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) submit(e)
        }}
        placeholder={t('hamdard.typeHere')}
        enterKeyHint="send"
        className="max-h-32 min-h-12 flex-1 resize-none rounded-3xl border border-slate-200 bg-white px-4 py-3 hd-ur-lh text-[17px] leading-snug text-ink shadow-sm outline-none placeholder:text-slate-400 focus:border-brand-500 focus:ring-2 focus:ring-brand-100"
      />
      <button
        type="submit"
        disabled={disabled || !text.trim()}
        aria-label={t('hamdard.send')}
        title={t('hamdard.send')}
        className="inline-flex size-12 shrink-0 items-center justify-center rounded-full bg-brand-700 text-white shadow-md transition active:scale-95 disabled:opacity-40"
      >
        <SendHorizontal className="size-5 rtl:rotate-180" aria-hidden />
      </button>
    </form>
  )
}
