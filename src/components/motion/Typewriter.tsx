import { useEffect, useMemo, useRef, useState } from 'react'
import { useReducedMotion } from './useReducedMotion'

type Segmenter = { segment(s: string): Iterable<{ segment: string }> }

/** Split into graphemes (keeps Urdu letters with their marks together) or words. */
function split(text: string, by: 'char' | 'word'): string[] {
  if (by === 'word') return text.split(/(\s+)/).filter((s) => s.length > 0)
  const Seg = (Intl as unknown as { Segmenter?: new (l?: string, o?: { granularity: string }) => Segmenter }).Segmenter
  if (Seg) return Array.from(new Seg(undefined, { granularity: 'grapheme' }).segment(text), (s) => s.segment)
  return Array.from(text)
}

/**
 * Types `text` in, then calls `onDone`. The full text is laid out invisibly underneath so the bubble never jumps
 * while typing; screen readers get the whole sentence once. Reduced motion: shown at once.
 * Urdu (Nastaliq joins letters): pass by="word" so words appear whole.
 */
export function Typewriter({ text, by = 'char', speed, start = true, caret = true, onDone, className }: {
  text: string
  by?: 'char' | 'word'
  /** ms per piece (default 22 per char, 110 per word) */
  speed?: number
  start?: boolean
  caret?: boolean
  onDone?: () => void
  className?: string
}) {
  const reduced = useReducedMotion()
  const parts = useMemo(() => split(text, by), [text, by])
  const [n, setN] = useState(reduced ? parts.length : 0)
  const doneRef = useRef(onDone)
  doneRef.current = onDone
  const step = speed ?? (by === 'word' ? 110 : 22)

  useEffect(() => { setN(reduced ? parts.length : 0) }, [parts, reduced])

  useEffect(() => {
    if (!start) return
    if (n >= parts.length) { doneRef.current?.(); return }
    const id = window.setTimeout(() => setN((x) => x + 1), step)
    return () => window.clearTimeout(id)
  }, [n, parts.length, start, step])

  const done = n >= parts.length
  return (
    <span className={className}>
      <span className="sr-only">{text}</span>
      <span aria-hidden className="grid">
        <span className="invisible col-start-1 row-start-1">{text}</span>
        <span className="col-start-1 row-start-1">
          {parts.slice(0, n).join('')}
          {caret && start && !done && <span className="pk-caret" />}
        </span>
      </span>
    </span>
  )
}
