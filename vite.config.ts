import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'

// Vendor chunk groups (Rolldown `output.codeSplitting`). A group also captures its modules' dependencies
// (includeDependenciesRecursively), so the startup groups (react, supabase) get the highest priority — otherwise
// e.g. react would be pulled into the leaflet chunk and leaflet would load on first paint.
// firebase / leaflet / motion stay lazy: only lazily-imported chunks reference them (the citizen map's Leaflet
// canvas is its own chunk, see src/components/map/loadMapCanvas.ts; area i18n namespaces load per page).
const VENDOR_GROUPS: { name: string; test: RegExp; priority: number }[] = [
  { name: 'react', test: /node_modules[\\/](react|react-dom|scheduler|react-router|react-router-dom|cookie|set-cookie-parser)[\\/]/, priority: 40 },
  { name: 'supabase', test: /node_modules[\\/](@supabase|tslib|isows)[\\/]/, priority: 30 },
  { name: 'leaflet', test: /node_modules[\\/](leaflet|leaflet\.markercluster|react-leaflet|@react-leaflet)[\\/]/, priority: 20 },
  // landing / admin animations only (lazy): without this group the chunk is named after `motion/react`
  { name: 'motion', test: /node_modules[\\/](motion|framer-motion|motion-dom|motion-utils)[\\/]/, priority: 15 },
  { name: 'firebase', test: /node_modules[\\/](firebase|@firebase|idb)[\\/]/, priority: 10 },
]

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      registerType: 'autoUpdate',
      injectRegister: false, // registered manually in src/main.tsx via virtual:pwa-register
      includeManifestIcons: false, // icons the app itself uses are matched by globPatterns below
      devOptions: { enabled: true, type: 'module', navigateFallback: 'index.html' },
      injectManifest: {
        globPatterns: ['**/*.{js,css,html,svg,png,ico,woff2}'],
        // large OS-only icons are fetched by the OS on install, not by the app: keep them out of the precache
        globIgnores: ['**/icons/maskable-*.png', '**/icons/maskable.svg', '**/icons/apple-touch-icon-*.png', '**/icons/icon-512.png'],
        maximumFileSizeToCacheInBytes: 3 * 1024 * 1024,
      },
      // the installable app is /app (docs/CONTRACT-PUKAAR.md §6.8); the website at / is outside the PWA scope.
      // The service worker itself stays /sw.js at scope / (keeps FCM tokens valid; see DECISIONS).
      manifest: {
        id: '/app/',
        name: 'Pukaar — پکار',
        short_name: 'Pukaar',
        description:
          'Pukaar: talk to Hamdard, its AI agent, by voice in Urdu or English. Report emergencies, food, water and health problems, request blood or find medicine; the right responders are alerted. پکار: بول کر بتائیں، مدد پہنچے۔',
        start_url: '/app/',
        scope: '/app/',
        display: 'standalone',
        orientation: 'portrait',
        theme_color: '#D9622B',
        background_color: '#FBF8F3',
        lang: 'ur',
        // dir: omitted on purpose — the manifest default is 'auto' (plugin typings only accept 'ltr' / 'rtl')
        categories: ['utilities', 'social', 'navigation'],
        prefer_related_applications: false,
        icons: [
          { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: '/icons/maskable-192.png', sizes: '192x192', type: 'image/png', purpose: 'maskable' },
          { src: '/icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
          { src: '/icons/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
        ],
        shortcuts: [
          {
            // long-press the app icon → SOS (hold-to-send countdown, police alert, call buttons)
            name: 'SOS',
            short_name: 'SOS',
            description: 'Emergency SOS: alert police and share your live location',
            url: '/app/sos?trigger=shortcut',
            icons: [{ src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' }],
          },
          {
            name: 'Talk to Hamdard',
            short_name: 'Hamdard',
            description: 'Tell Hamdard what happened, by voice',
            url: '/app/hamdard?mode=voice',
            icons: [{ src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' }],
          },
          {
            name: 'Live map',
            short_name: 'Map',
            url: '/app/map',
            icons: [{ src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' }],
          },
        ],
      },
    }),
  ],
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: VENDOR_GROUPS,
        },
      },
    },
  },
})
