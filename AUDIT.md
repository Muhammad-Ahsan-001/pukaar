# AUDIT — Awaaz → Pukaar (2026-12-04)

Read-only audit from code. Hosted Supabase is paused, so nothing was reproduced live. Paths are repo-relative.

## Stack and map library
- Frontend: React 19 + Vite 8 + TypeScript 7 + Tailwind 4, PWA (vite-plugin-pwa injectManifest, `src/sw.ts`), react-router 7, Vercel.
- Backend: Supabase (Postgres + PostGIS + pgvector, Auth, Storage, Realtime), 11 Deno Edge Functions, 12 migrations.
- AI: OpenAI only at runtime (`_shared/openai.ts`, `ai.ts`, `models.ts`); Gemini still listed in comments/types (not wired).
- Push: Firebase Cloud Messaging (`_shared/fcm.ts`, `src/lib/push.ts`).
- Map: Leaflet 1.9.4 + react-leaflet 5 + leaflet.markercluster; shared base `src/components/leaflet/BaseMap.tsx`.
- Tiles: standard OSM (`src/config.ts:9`), overridable by `VITE_MAP_TILE_URL`. Not CARTO yet (keyless CARTO tiles are watermarked).
- Geocoding: Nominatim client (`src/lib/geocode.ts`); server Nominatim + an inactive Google Geocoding branch (`_shared/geocode.ts:89-153`).
- i18n: `src/lib/i18n/*` (ur default, en), RTL via provider; 6 startup + 5 lazy namespaces.
- Build today: `tsc -b`, `vite build`, `deno check`, oxlint all pass (0 errors, 9 lint warnings). No test runner.

## Modules that exist
- Report: voice / photo / text + AI intake chat (`ReportSheet.tsx`, `report-chat`), clustering, verification, routing. Exists.
- Categories enum: hazard, fire, flood, water, food, health, safety, other. Missing: accident; crime = safety.
- Food rescue: countdown, NGO food alerts, expiry on map (`components/food/*`, `..._food_nearby.sql`). Exists.
- SOS: hold 1.5 s → listening mode, Guardian threat check (8 s chunks), police-only routing, partial disguise. Partial.
- Water, health: generic flow only, no playbook UI. Partial.
- Qatra (blood), Mil Gayi (medicine): missing (no tables, no org types).
- Command Centre: missing (only the admin console). Admin console: exists, fairly polished.
- Website: `pages/Landing.tsx` (globe → live map). Missing Hamdard, features, Quick Access, SDGs, FAQ, team, OG tags.
- Dispatch: straight-line distance only; no capabilities, availability, ETA, escalation or demo units.

## Login / signup bugs (all from code)
- H: Same phone ≠ same account. Mock OTP checked only in the browser, then `signInAnonymously()`; nothing looks up the phone (`onboarding/SmsStep.tsx:59,70,75`, `progress.ts:120`). A different number on the same device reuses the old account.
- H: Phones not normalised or unique: free text (`..._schema.sql:19`), `complete_onboarding` stores as typed (`..._phase1b.sql:427-449`), direct client write (`SmsStep.tsx:75`, grant in `..._grants.sql:22`); `0092…` cannot be typed (`progress.ts:98-103`).
- H: Sign-out is `scope:'global'` (`hooks/useAuth.tsx:92`): one judge signing out of a shared demo account kills every other judge's session.
- H: Sign-out errors ignored (`useAuth.tsx:91-95`): offline/5xx keeps the session but clears the profile → endless spinners.
- H: Device keeps the previous account's push alarms after logout; `device_tokens` row never deleted (`lib/push.ts:62-80`). Onboarding progress (`sessionStorage awaaz.onb.v1`) carries over between users.
- H: Demo password ships in the client bundle (`lib/demoAccounts.ts:4`) and git history (repo now public); demo admin can `admin_set_role` anyone and read all phones/emails (`..._admin.sql:197-231`, `UsersPanel.tsx:77`).
- M: "Create account" as guest creates a new account and orphans reports (`MePage.tsx:509`, `useAuth.tsx:85-90`); should be `updateUser`.
- M: Signup with an existing email shows "Check your email" (`Login.tsx:118-123`; `signUp` drops `data`).
- M: No `emailRedirectTo` (`useAuth.tsx:86`): confirmation links go to the old domain.
- M: Role guard renders restricted routes when profile is null or stale (`App.tsx:70`); email-login fallback role hard-coded `citizen` (`Login.tsx:93`); `from` always honoured, query string dropped (`Login.tsx:69`, `App.tsx:69`); guest button while signed in goes to dashboard (`Login.tsx:146`).
- M: Profile load swallows errors, keeps previous user's profile, loads twice on start and on every token refresh (`useAuth.tsx:35-61`).
- M: `/sos` bounces to `/login` when guest sign-in fails (`App.tsx:55`) — an emergency route must render without a session.
- M: Hosted per-IP auth rate limits (guest + password sign-ins) can block judges on one venue Wi-Fi; raise in dashboard.
- L: Anyone, incl. guests, can `set_my_role('responder')` (`..._rpc.sql:267`); signup trusts metadata role (`..._helpers_triggers.sql:74`).
- L: Paused server shows "No internet" (`auth/errors.ts:30-34`); RPC codes `invalid_phone`, `org_type_role_mismatch` fall to a generic error; no forgot-password; `org_directory` exposes `owner_id` + `phone` to anon (`..._views.sql:65-81`).
- Gaps: no phone-by-voice; no command role; no hospital / blood_bank / pharmacy org types or demo accounts; no Quick Access on the website; no "Switch role".

## What is messy on the dashboards
- Fixed layout: list hard-coded `lg:w-[440px]` (`pages/Dashboard.tsx:456`); no resizable panels, no map maximise, no collapse, no saved layout, no Detail panel (cards expand inline, `AssignmentCard.tsx:148-166`).
- Five bands above the first card: header, org bar, 5-tile StatsRow, AI digest expanded by default, status tabs + category chips.
- Incident card ≈ 8 rows (`AssignmentCard.tsx:70-174`): two status pills (cluster + assignment), NEW badge, unconfirmed banner, AI %, meta, food line, thumbnail, big button.
- Too many colours per card (status border, category, urgency, status pill, AI violet, red NEW); admin KPI tiles use 8 hues.
- Small text: card body 12-14 px; admin uses `text-[11px]` ~20×; admin tables `min-w-[880px]`/`920px` scroll sideways on phones.
- Alarm: 0.45 s beep for every alert incl. critical fire; SOS siren is one-shot 3 s repeated ≤5× only while visible and sound on; toasts vanish after 9 s; no full-screen alarm.
- No Acknowledge / Can't take (SOS "ack" is local state only); `assignment_status` has no ack/decline; no 60 s escalation; no Start shift / Wake Lock.
- Missing filters: urgency, search, shift toggle. No "Why this?" / agent trace.
- Realtime: every change triggers a full refetch (≤500 rows) + stats RPC; attribute updates re-render silently (no "New info").
- SOS live trail only holds points received while the dashboard was open (`useSosLive.ts:24`).
- Google Maps directions links (`dashboard/utils.ts:100-103`, `map/PinSheet.tsx:490`).
- One dashboard for all org types: no hospital, blood bank, pharmacy or NGO variants.

## Food-photo bug — root cause
- Photo-only report never asks Hamdard: `onPhotoFiles` (`ReportSheet.tsx:785-806`) does not call `report-chat`; `category_hint` is undefined.
- Server builds a fake claim `photoOnlyClaim(undefined)` → category `other` (`process-report/index.ts:388-405, 645-676`).
- `PHOTO_SCHEMA` has no category field (`_shared/ai.ts:394-405`); mismatch → `matches_claim=false`, severity low; `detail:'low'` for non-food claims (`ai.ts:434`).
- Extraction sees vision notes as "Typed text", loses the "not spam because empty" guard (`ai.ts:316-319`) → often `is_spam=true` (no pin) or category `other` → not routed (`_shared/route.ts:64-67`).
- Quota errors not fatal (`openai.ts:20-22,131`) → wasted fallback call → `basicExtraction` sets `other`.
- `report-chat` sends the model only `hasImage:true` (`report-chat/index.ts:243,295`).

## Food times — root cause
- T1: stated duration never parsed: `safe_until = now + (safe_hours || 4)h` (`process-report/index.ts:842-844`, `ai.ts:276,352`, `config.ts:21`). "6 ghante" at 21:00 PKT stored as 01:00 instead of 03:00.
- T2: prompts have no current time; nothing computes in Asia/Karachi on the server.
- T3: absolute times rendered in device timezone (`ResultCard.tsx:36-37`, `MePage.tsx:314`, `admin/context.ts:84,92`, `SosEvidence.tsx:27`, `SosLog.tsx:167`) → 5 h off on UTC devices.
- T4: chips freeze relative text ("6 hours") next to a different countdown (`AttributeChips.tsx:24-38`, `FoodPanel.tsx:44,97-100`).
- T5: offline replay drops `created_at` (`offlineQueue.ts:259-278`) → server uses replay time.
- T6: `today()` uses the UTC date (`pwa/NearbyAlert.tsx:61`).
- Already correct: columns are `timestamptz`; countdown math uses epoch ms; `map_pins` hides food 1 h after expiry.

## Food fix (owned by W5, see docs/CONTRACT-PUKAAR.md)
- `_shared/time.ts` + `src/lib/time.ts`: `parseSafeFor`, `fmtPk`, `pkDateKey`; fixed +05:00, roll to tomorrow; never `setHours()` on the server.
- `safe_until` order: stated duration (attributes / transcript) → `extraction.food.safe_hours` → default; base = min(now, captured_at); record source.
- Photo-only: one `classifyPhoto` vision call (category + food type + servings, `detail:'auto'`) → category hint into extraction, keep the anti-spam guard; then Hamdard asks the missing slots.
- Add "Current time in Pakistan" to prompts; display with `fmtPk`; send `captured_at` from the offline queue; Deno test for the cases above.
- Quota: `insufficient_quota` type + billing codes are fatal → HTTP 503 `ai_quota` with a friendly message; keyword fallback keeps reports flowing.

## Volume-button finding
- `SosTriggers.tsx:9-12,24-26,71-84` listens for `AudioVolumeUp/Down` keydowns; setting defaults ON (`sos/settings.ts:2,10`); UI claims it works "on some Android phones" (`i18n/sos.ts:48-49,71-72`).
- Browsers and installed PWAs never receive hardware volume-button events (the OS consumes them). The trigger can never fire.
- Action: remove listener + setting; show a disabled row "Coming soon in the Android app".

## Forbidden-provider leftovers
- Gemini: `_shared/models.ts` (GEMINI_BASE, `gemini:` entries), `GEMINI_FALLBACK_HOOK` (`ai.ts:75-81`, `threat.ts:210`), `Provider` type (`_shared/types.ts:8`, `src/lib/types.ts:199,223`), `.env.example:30-31`, README, docs. Hosted secret `GEMINI_API_KEY` exists (unused).
- Google: Geocoding branch (`_shared/geocode.ts`), `VITE_GOOGLE_MAPS_*` in `.env.example`, Maps directions links, Google Fonts (`index.html:10-12`, `sw.ts:65-79`). FCM is Google but kept (push transport).
- Untracked, new on 2026-12-04: `scripts/gcp-generate-data.mjs` calls Gemini on Google Cloud (`aiplatform.googleapis.com`) and wrote `data/gcp/*` (places, medicine catalogue, test utterances); it reads `gcp_gemini.key` from the repo root, which `.gitignore` does not cover (public repo). Lead decision pending (contract §2.4).
- Docs that still claim Gemini: `README.md:64,101,126`, `docs/pitch/deck.html` + `build-deck.mjs` ("Google Gemini … model registry"), `docs/CONTRACT.md` (historical).

## Privacy leaks found in review
- Phone numbers can reach public views through free text: attribute values (`clusters.attributes` → `map_pins`) and AI titles/summaries (`map_pins`, `public_reports`). Fixed for attributes in F0 (`redact_phones()` on insert); summaries are W5 (§10.2).
- Organisation phones are readable by any signed-in user straight from the `organizations` table (RLS row filter only, no column filter); `org_directory` masks them. Low risk (org contact numbers; demo orgs have none) — tighten with a column grant in Phase 3.

## Pipeline speed (why < 5 s pin is not met today)
- Voice ≈ 8-15 s, photo-only ≈ 10-20 s: transcribe → extract → vision + embed → match → verify (AI, 9 s cap) → route. Dispatch is the last step.
- Transcription failure returns 502 and nothing is stored; extraction failure drops urgency to medium so a critical report may not route.
