import { useEffect, useRef, useState, type RefObject } from 'react'

export interface InViewOptions {
  /** stop observing after the first time it is seen (default true) */
  once?: boolean
  /** share of the element that must be visible, 0..1 (default 0.15) */
  amount?: number
  rootMargin?: string
}

/**
 * IntersectionObserver hook. Without IntersectionObserver (old browsers) the element counts as in view at once,
 * so nothing ever stays hidden.
 */
export function useInView<T extends Element = HTMLDivElement>(opts: InViewOptions = {}): [RefObject<T | null>, boolean] {
  const { once = true, amount = 0.15, rootMargin = '0px 0px -8% 0px' } = opts
  const ref = useRef<T | null>(null)
  const [inView, setInView] = useState(false)

  useEffect(() => {
    const el = ref.current
    if (!el) return
    if (typeof IntersectionObserver === 'undefined') { setInView(true); return }
    const io = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) {
        setInView(true)
        if (once) io.disconnect()
      } else if (!once) {
        setInView(false)
      }
    }, { threshold: amount, rootMargin })
    io.observe(el)
    return () => io.disconnect()
  }, [once, amount, rootMargin])

  return [ref, inView]
}
