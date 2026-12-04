# Pukaar — پکار

**Ek pukaar, sab tak · One call reaches everyone who can help.**

Pukaar is a voice-first emergency and community network for Islamabad and Rawalpindi. You talk to **Hamdard**, its AI
agent, in Urdu, Roman Urdu or English. Hamdard asks only what matters, puts the report on a live map and alerts the right
people in seconds: Rescue 1122, police, fire, hospitals, blood donors (**Qatra**), pharmacies (**Mil Gayi**) and food
NGOs. SOS works silently, even in disguise mode.

- **Demo video:** we ran into some issues with the video recording; the full demo video will be uploaded to
  [this Google Drive folder](https://drive.google.com/drive/folders/1v2_ZiLg_yYvtuZ0PUZrJNR-QZrUo64an?usp=sharing) at the
  earliest. Meanwhile, every feature can be tried live at https://pukaar.avezea.com (Judge Quick Access, no password).
- **Website:** https://pukaar.avezea.com · **App (installable PWA):** https://pukaar.avezea.com/app
- **Team AVEZEA:** Muhammad Ahsan · Uswa Minael

## Screenshots

| Website | Citizen home | Talk to Hamdard |
|---|---|---|
| <img src="docs/screenshots/website-mobile.jpg" width="260" alt="Pukaar website: Ek pukaar, sab tak, with Talk to Hamdard and SOS"> | <img src="docs/screenshots/hamdard-home-mobile.jpg" width="260" alt="Citizen home: Talk to Hamdard, quick report tiles and SOS"> | <img src="docs/screenshots/hamdard-chat-mobile.jpg" width="260" alt="Hamdard conversation: what Hamdard understood (80 servings, safe until) and the location confirmation card"> |

**Responder dashboard** (incident queue, live map, AI-assessed daily summary)

<img src="docs/screenshots/dashboard-desktop.jpg" width="820" alt="Rescue 1122 responder dashboard with incident queue, map and today's summary">

**Command Centre** (live counters, Command Advisor next-best actions, 1122 coverage-gap map)

<img src="docs/screenshots/command-centre-desktop.jpg" width="820" alt="Command Centre with advisor cards and the Rescue 1122 coverage-gap layer">

## How Hamdard works (agents)

- **Hamdard** is the only agent people talk to: OpenAI Realtime speech-to-speech over WebRTC, with automatic fallback to
  turn-based voice (transcribe → agent → TTS) and text chat.
- An **orchestrator** runs specialist agents in parallel, each with its own prompt, Structured Outputs and tools:
  **Intake & Triage** (category, urgency, missing slots, place), **Verification** (duplicates by PostGIS + embeddings,
  photo check, confidence + reason), **Dispatch & Resources** (suitability × availability × road ETA, alarms, escalation),
  **Care Coordinator** (cross-module: accident → hospital → blood standby) and **Command Advisor** (next-best-action cards).
- **Safety-critical logic is code, not AI:** SOS dispatch, blood compatibility, the 90-day donor rule, routing and
  escalation timers. An SOS or critical report never waits for an AI.
- Every agent step is written to `agent_trace` and shown as **"Why this?"** on dashboards.

## Tech stack

React 19 · Vite · TypeScript · Tailwind CSS 4 · Supabase (Postgres + PostGIS + pgvector, Edge Functions on Deno, Realtime,
RLS on every table) · OpenAI (Realtime voice, transcription, GPT models for intake/vision/reasoning, embeddings, TTS) ·
Leaflet + OpenStreetMap (Nominatim, OSRM) · Firebase Cloud Messaging (push) · Vercel.

## Run it locally

```bash
npm install
cp .env.example .env.local   # fill in the values
npm run dev                  # website at /, app at /app
npm run build                # type-check + production build
npm test                     # Deno unit tests (blood rules, eligibility, timezone, phone)
```

Client env: `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_FIREBASE_*`, `VITE_MAP_TILE_URL` (optional),
`VITE_MAP_TILE_ATTRIBUTION` (optional).
Supabase secrets: `OPENAI_API_KEY`, `FIREBASE_SERVICE_ACCOUNT_JSON`, `APP_URL`, `DEMO_BROADCAST`, `OVERPASS_URL`
(optional), `NOMINATIM_USER_AGENT` (optional). Migrations live in `supabase/migrations`, functions in `supabase/functions`.

## Demo accounts

Open the website and use **Judge Quick Access**: one tap signs in as Citizen, Rescue 1122, Fire Brigade, Police,
Hospital, Blood Bank, Pharmacy, NGO or Command Centre (seeded demo accounts, no password to type). The map starts in
Islamabad; switch to "My location" and Pukaar adds temporary demo responders around you, so the alarm loop works anywhere
in Pakistan. Responders are demo accounts; there is no real government integration. In a real emergency call 1122, 15,
16 or 115.

## AI disclosure

- OpenAI is the only AI used by the running app. Every AI output is labelled **AI-assessed**; neighbours can confirm or
  dispute it. Phone numbers are masked in every public or cross-user view.
- **Google Cloud credits** (event credit) were used only to **generate seed data** on Google Cloud Agent Platform:
  the Pakistan medicine catalogue, Islamabad/Rawalpindi place names and Hamdard test utterances in `data/gcp`
  (see `data/gcp/MANIFEST.json` and `VALIDATION.md`). No Google API is called by the app.
- Parts of this codebase were written with AI coding assistants and reviewed by the team.

Decisions are logged one line each in [DECISIONS.md](DECISIONS.md).
