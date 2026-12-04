// Frontend config. Only PUBLIC values (VITE_*) — server secrets live in Supabase Edge Function secrets.
import { EMERGENCY_DIAL } from './lib/contract'

const env = import.meta.env
const customTiles = Boolean(env.VITE_MAP_TILE_URL)

export const config = {
  supabaseUrl: env.VITE_SUPABASE_URL as string,
  supabaseAnonKey: env.VITE_SUPABASE_ANON_KEY as string,
  /** Map tiles: Leaflet + OpenStreetMap (no key). Swap VITE_MAP_TILE_URL for another provider if traffic grows. */
  tiles: {
    url: (env.VITE_MAP_TILE_URL as string) || 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    attribution: (env.VITE_MAP_TILE_ATTRIBUTION as string) ||
      '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors',
    /** soft CSS filter on the default OSM tiles (calmer light look); off for a custom tile provider */
    softFilter: !customTiles,
  },
  firebase: {
    apiKey: env.VITE_FIREBASE_API_KEY as string,
    authDomain: env.VITE_FIREBASE_AUTH_DOMAIN as string,
    projectId: env.VITE_FIREBASE_PROJECT_ID as string,
    storageBucket: env.VITE_FIREBASE_STORAGE_BUCKET as string,
    messagingSenderId: env.VITE_FIREBASE_MESSAGING_SENDER_ID as string,
    appId: env.VITE_FIREBASE_APP_ID as string,
  },
  vapidKey: (env.VITE_FIREBASE_VAPID_KEY as string) || '',
  /** Default map centre: Islamabad */
  defaultCenter: { lat: 33.6844, lng: 73.0479 },
  defaultZoom: 12,
  /** Islamabad default + "far" threshold for the location modal (docs/CONTRACT-PUKAAR.md §5, §6.8) */
  islamabad: { lat: 33.6844, lng: 73.0479, zoom: 12, farKm: 40 },
  /** Emergency numbers (tel: links, SMS fallback): 1122 Rescue, 15 Police, 16 Fire, 115 Edhi ambulance */
  emergency: {
    rescue: EMERGENCY_DIAL.rescue.number,
    police: EMERGENCY_DIAL.police.number,
    fire: EMERGENCY_DIAL.fire.number,
    ambulance: EMERGENCY_DIAL.ambulance.number,
  },
} as const

export const firebaseEnabled = Boolean(config.firebase.apiKey && config.firebase.projectId && config.vapidKey)
