import clsx from 'clsx'
import type { CSSProperties, ReactNode, RefObject } from 'react'
import { useInView } from './useInView'

export type RevealVariant = 'up' | 'fade' | 'pop' | 'start'

/**
 * Scroll reveal with plain CSS (`.pk-reveal` in src/index.css): opacity + transform only, once, no motion library.
 * Reduced motion: shown at once. Use `delay` (ms) or `staggerDelay(i)` for lists.
 */
export function Reveal({ children, as = 'div', variant = 'up', delay = 0, className, style, id }: {
  children: ReactNode
  as?: 'div' | 'li' | 'section' | 'span' | 'article'
  variant?: RevealVariant
  delay?: number
  className?: string
  style?: CSSProperties
  id?: string
}) {
  const [ref, inView] = useInView<HTMLElement>()
  const Tag = as as 'div'
  return (
    <Tag
      ref={ref as RefObject<HTMLDivElement>}
      id={id}
      className={clsx('pk-reveal', `pk-reveal-${variant}`, inView && 'is-in', className)}
      style={{ ...style, ['--pk-delay' as string]: `${delay}ms` }}
    >
      {children}
    </Tag>
  )
}

/** Delay for item i of a list, capped so long lists do not crawl in. */
export function staggerDelay(i: number, step = 60, max = 6): number {
  return Math.min(i, max) * step
}
