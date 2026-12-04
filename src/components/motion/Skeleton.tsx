import clsx from 'clsx'

/** Warm shimmer placeholder (`.pk-skeleton` in src/index.css). Size it with utility classes. */
export function Skeleton({ className }: { className?: string }) {
  return <span aria-hidden className={clsx('pk-skeleton block rounded-xl', className)} />
}

/** A few lines of placeholder text; the last line is shorter. */
export function SkeletonText({ lines = 3, className }: { lines?: number; className?: string }) {
  return (
    <span aria-hidden className={clsx('flex flex-col gap-2', className)}>
      {Array.from({ length: lines }, (_, i) => (
        <span key={i} className={clsx('pk-skeleton block h-3.5 rounded-full', i === lines - 1 ? 'w-2/3' : 'w-full')} />
      ))}
    </span>
  )
}

/** Card-shaped placeholder: icon tile + two lines. */
export function SkeletonCard({ className }: { className?: string }) {
  return (
    <span aria-hidden className={clsx('pk-card flex items-center gap-3 p-4', className)}>
      <span className="pk-skeleton block size-11 shrink-0 rounded-2xl" />
      <span className="flex flex-1 flex-col gap-2">
        <span className="pk-skeleton block h-3.5 w-3/4 rounded-full" />
        <span className="pk-skeleton block h-3 w-1/2 rounded-full" />
      </span>
    </span>
  )
}
