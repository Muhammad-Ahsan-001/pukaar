// Pukaar logo mark (docs/CONTRACT-PUKAAR.md §6.3). Owner: W10.
// Inline SVG (no network request, crisp at any size, works offline): a warm tile with a map pin that carries a mic,
// and call waves on both sides — "one call (pukaar), placed on the map, reaches everyone".
// Same artwork as public/icons/icon.svg and public/favicon.svg.
import { useId } from 'react'

export function Logo({ size = 40 }: { size?: number }) {
  const id = useId().replace(/:/g, '')
  const grad = `pk-logo-${id}`
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 512 512"
      aria-hidden
      focusable="false"
      className="shrink-0"
      style={{ filter: size >= 32 ? 'drop-shadow(0 4px 10px rgb(180 77 32 / .25))' : undefined }}
    >
      <defs>
        <linearGradient id={grad} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#EC8A55" />
          <stop offset="0.55" stopColor="#D9622B" />
          <stop offset="1" stopColor="#B44D20" />
        </linearGradient>
      </defs>
      <rect width="512" height="512" rx="120" fill={`url(#${grad})`} />
      <g transform="translate(256 256) scale(0.92) translate(-256 -260)">
        <g fill="none" stroke="#FFFFFF" strokeLinecap="round">
          <path d="M116.5 147.8A158 158 0 0 0 116.5 296.2" strokeWidth="22" opacity="0.95" />
          <path d="M395.5 147.8A158 158 0 0 1 395.5 296.2" strokeWidth="22" opacity="0.95" />
          <path d="M73.3 140.7A200 200 0 0 0 73.3 303.3" strokeWidth="18" opacity="0.55" />
          <path d="M438.7 140.7A200 200 0 0 1 438.7 303.3" strokeWidth="18" opacity="0.55" />
        </g>
        <path d="M256 96C186 96 130 152 130 222C130 310 256 424 256 424C256 424 382 310 382 222C382 152 326 96 256 96Z" fill="#FFFFFF" />
        <rect x="228" y="142" width="56" height="108" rx="28" fill="#B44D20" />
        <path d="M200 218a56 56 0 0 0 112 0" fill="none" stroke="#B44D20" strokeWidth="16" strokeLinecap="round" />
        <path d="M256 276v24M228 300h56" fill="none" stroke="#B44D20" strokeWidth="16" strokeLinecap="round" />
      </g>
    </svg>
  )
}
