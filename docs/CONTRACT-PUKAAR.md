# Pukaar × Hamdard — Phase-1 build contract

The single contract for the parallel build. About 10 builder agents follow it without talking to each other, so anything not written here is decided by the file's owner and must stay inside the owner's files. It extends `docs/CONTRACT.md` and `docs/CONTRACT-1B.md`; where they disagree, this file wins. Background: `AUDIT.md`, `DECISIONS.md`.

Deadline: Fri 4 Dec 2026 23:59 PKT. Phase 1 only. Polish, Phase 2 and Phase 3 come later.

---

## 0. Global rules (every builder)

1. **Edit only files you own** (§2). Read anything. If you need a change in another owner's file, do not make it; work around it in your own files and say so in your hand-off.
2. **Signatures in this contract are frozen.** You may add exports, optional fields and new files you own. Never rename, remove or retype what is listed.
3. **Secrets:** never print or commit secret values; refer to env var names only. No deploy, no push, no hosted migrations, no Management API, no `git commit` (the integrator merges). The hosted Supabase project is paused: code must degrade to empty or error states, never crash.
4. **AI:** OpenAI only, through `_shared/aiCore.ts` / `_shared/openai.ts`, with model IDs from `_shared/models.ts` only. No Gemini. No Google APIs (Maps, Geocoding, Fonts). FCM stays as push transport.
5. **Label every AI output "AI-assessed"** with `<AiLabel/>` (`src/components/ui`) or `t('common.aiAssessed')`.
6. **Mask phones** in every public or cross-user view: SQL `public.mask_phone(text)`, TS `maskPhone()` (§8).
7. **Light theme only** (§6.6). Red only for emergencies. Disguise mode is the only black screen.
8. **Time:** store UTC `timestamptz`, compute in Asia/Karachi, display local with a live countdown (§9).
9. **Edge Functions:** use `serve`, `json`, `HttpError`, `readJson`, `background` from `_shared/http.ts` and `requireUser` / `requireServiceOrUser` / `adminClient` / `userClient` from `_shared/supabase.ts`. Pin npm imports inline exactly like existing code (`npm:@supabase/supabase-js@2.119.0`). Every function has `verify_jwt = false` and authenticates in code.
10. **i18n:** new strings only in your own namespace files (§6.5), in the `dashboard.ts` style: `const en = {...}; const ur: Record<keyof typeof en, string> = {...}; export default { en, ur } satisfies Namespace`.
11. **Dependencies:** use only what is in `package.json` after F0 (§6.7). Need another? Say so in the hand-off; do not edit `package.json`.
12. **Don't break the existing loop:** report → pin → verify → responder alarm → resolve.
13. **Hand-off report** (your final message): files touched, DoD results (§11), new env var names, manual steps for the user, and one-line decisions for `DECISIONS.md`.
14. **Brand in your own files:** every owner replaces user-visible "Awaaz" / brand "آواز" with "Pukaar" / "پکار" in the files it owns (i18n values, notification titles/bodies, AI prompts that name the app, page titles). "آواز" used as the ordinary word "voice" stays. Internal identifiers stay (DECISIONS). W10's "no Awaaz in user-visible copy" check runs over all of `src/` and the Edge Functions at merge.
15. **Absolute times** shown to a user always go through `fmtPk` / `fmtPkTime` (`src/lib/time.ts`, W5) — never `toLocaleString()` without `timeZone`. AUDIT T3 lines are fixed by their owners: `MePage.tsx` (W1), `SosEvidence.tsx` (W6), `SosLog.tsx` (W7); `admin/context.ts` is frozen (Phase 3).
16. **Pushes and in-app notifications** from any server module go only through `notifyUsers()` in `_shared/notify.ts` (W4; exports frozen) with a `NotificationType` of §4.5. No module talks to FCM directly.

---

## 1. Build order and the F0 foundation step

```
F0  foundation (DB + server shared)  ─┐
F0  scaffold   (client + config)     ─┴─►  W1 … W10 in parallel  ─►  integrator merges in this order:
                                            W10, W1, W2, W4, W5, W3, W6, W7, W8, W9  ─►  demo script (§12)
```

F0 runs before any builder. It may be one agent or two: the **foundation agent** (DB + server shared files) and the **integrator** (client scaffold). Once F0 is done, each file below belongs to the owner in the last column. F0 writes the full code where the column says "full" and a compiling stub with the exact exported signatures where it says "stub".

### 1.1 F0 deliverables

| File | F0 writes | Owner after F0 |
|---|---|---|
| `supabase/migrations/20261204000100_pukaar_enums.sql` | full (§3.1) | integrator |
| `supabase/migrations/20261204000200_pukaar_foundation.sql` | full (§3.2) | integrator |
| `supabase/functions/_shared/contract.ts` | full (§4.3) | integrator |
| `supabase/functions/_shared/models.ts` | full (§7) | integrator |
| `supabase/functions/_shared/aiCore.ts` | full: moves `withFallback` + `AiError` out of `ai.ts`, adds `AiError.code`, `isQuotaError`, `structured()`, `QUOTA_MESSAGE` (§4.2) | integrator |
| `supabase/functions/_shared/openai.ts` | quota fix: keep both `error.type` and `error.code`; quota/billing = fatal, no retry (§7.3) | integrator |
| `supabase/functions/_shared/http.ts` | `serve()` maps `AiError` with code `ai_quota` → HTTP 503 `{error, code:'ai_quota', message_en, message_ur}` | integrator |
| `supabase/functions/_shared/trace.ts` | full (§4.2) | integrator |
| `supabase/functions/_shared/types.ts` | `Category` + `'accident'`, `Provider = 'openai'`, `ProcessReportRequest/Response` extended (§4.4); vocab types re-exported from `contract.ts` | integrator |
| `supabase/functions/_shared/config.ts` | `APP_URL` default `https://pukaar.avezea.com/app`, `DEMO_BROADCAST`, `ISLAMABAD` (§4.2) | integrator |
| `supabase/functions/_shared/ai.ts` | remove the Gemini hook; import `withFallback`/`AiError` from `aiCore.ts`; rename `MODELS.reason` → `MODELS.verify` | W5 |
| `supabase/functions/_shared/threat.ts` | remove the Gemini comment; `MODELS.reason` → `MODELS.verify` | W7 |
| `supabase/functions/_shared/notify.ts` | `CATEGORY_LABEL.accident`; `NotificationType` extended (§4.5) | W4 |
| `supabase/functions/_shared/geocode.ts` | Google branch removed; `source: 'nominatim' \| 'cache'` | W4 |
| `supabase/functions/_shared/time.ts` | working minimum of §9 signatures (relative hours, fixed +05:00) | W5 |
| `supabase/functions/_shared/pipeline.ts` | stub (§10.1 signatures; throws `HttpError(501)`) | W5 |
| `supabase/functions/_shared/keywords.ts` | stub (`keywordCategory` returns `null`) | W5 |
| `supabase/functions/_shared/reportAttributes.ts` | working minimum: plain insert, no derivations (§4.2) | W4 |
| `supabase/functions/_shared/dispatchRules.ts` | full constants + `isDispatchFirst` exactly as §8.2 | W4 |
| `supabase/functions/_shared/agents/verification.ts` | stub (§5.6) | W4 |
| `supabase/functions/_shared/agents/dispatch.ts` | stub delegating to existing `routeCluster` / `listRouted` (§5.6) | W4 |
| `supabase/functions/_shared/phone.ts` | full `normalizePkPhone`, `maskPhone` (§8.4) | W1 |
| `supabase/functions/_shared/blood.ts` | full compatibility table + eligibility (§8.1) | W8 |
| `supabase/functions/_shared/qatraCore.ts` | stub (§4.2) | W8 |
| `supabase/functions/_shared/milgayiCore.ts` | stub (§4.2) | W9 |
| `supabase/functions/{demo-login,phone-session,demo-responders,realtime-session,hamdard,hamdard-tools,qatra,milgayi}/index.ts` | stub returning 501 `{code:'not_implemented'}` | owner per §4.1 |
| `supabase/functions/_tests/` | empty folder with `README` line "deno test supabase/functions/_tests" | — (each test file owned per §11) |
| `supabase/config.toml` | one `[functions.<name>] verify_jwt = false` block per new function | integrator |
| `src/lib/contract.ts` | byte-identical copy of `_shared/contract.ts` | integrator |
| `src/lib/types.ts` | `Role` + `'command'`, `OrgType` + 3, `Category` + `'accident'`, new `Profile` / `Organization` fields (§4.4), re-export vocab from `contract.ts`; fix every `Record<Role\|OrgType\|Category, …>` so the build stays green | integrator |
| `src/config.ts` | `emergency` numbers, `islamabad` constants, tile soft-filter flag (§6.8) | integrator |
| `src/App.tsx` | two-router split, every route of §6.1 pointing at stub pages, `LocationModeProvider` + `LocationModeGate` mounted, legacy redirect | integrator |
| `src/components/auth/RequireAuth.tsx` | `RequireAuth` moved out of `App.tsx` unchanged | W1 |
| `src/lib/i18n/index.tsx` | registers every namespace of §6.5 | integrator |
| `src/lib/i18n/{hamdard,location,cat,quick,trace,command,website,qatra,milgayi}.ts` | empty `{en:{}, ur:{}}` stubs | owner per §6.5 |
| `src/lib/api/{auth,location,hamdard,report,dashboard,sos,qatra,milgayi}.ts` | typed wrapper stubs over `callFunction` (§6.3) | owner per §6.3 |
| Client stubs of §6.3 (hooks, components, libs) | stub with exact props/signature | owner per §6.3 |
| Page stubs: `HamdardHome`, `HamdardPage`, `Command`, `OrgPending`, `Qatra`, `QatraRequest`, `MilGayi`, `MilGayiRequest`, `Website`, `TrackPage` | placeholder component | owner per §6.1 |
| Mount points of §6.2 | import + render the stub in the host file | host file's owner |
| `/app` path fixes: `push.ts inAppPath`, `PushSync`, `MapPage.tsx:268`, `Toaster`, `NearbyAlert isQuietRoute`, `PinSheet` share URL, `Landing` nav, `sw.ts targetPath/FALLBACK_URL` | minimal fix so the app works under `/app` | file's owner |
| `src/lib/voice/prompts.json` | text-only entries for the new prompt IDs (§6.8) so `VoicePromptId` compiles | W10 |
| `src/components/ui/index.tsx` | `AiLabel` text becomes `t('common.aiAssessed')` | integrator |
| `package.json` | deps of §6.7 (already present), add script `"test": "deno test supabase/functions/_tests"` | integrator |
| `vite.config.ts` | manifest `id/start_url/scope: '/app/'`, Pukaar name, shortcuts under `/app/` | integrator |
| `vercel.json` | legacy redirects (§6.8); keep the catch-all rewrite | integrator |
| `.env.example` | remove Gemini + Google names; add new names (§4.6) | integrator |

**F0 gate:** `npm run build`, `deno check supabase/functions/*/index.ts` and oxlint all pass before builders start.

---

## 2. Workstreams, scope and file ownership

### 2.1 Phase-1 scope → workstream

| Spec item | Owner |
|---|---|
| Step 0: Gemini removal, model config, quota mapping (server) | F0 |
| Step 0: friendly quota message (client), AUDIT fixes for reporting (food photo, T1–T6 except T3 lines of other owners) | W5 |
| Step 0: AUDIT login/signup bugs | W1 (full list in §11 W1) |
| Step 0: AUDIT dashboard mess, Google directions links in `dashboard/utils.ts`, SOS trail history | W6 |
| Step 0: AUDIT volume-button finding | W7 |
| Step 0: AUDIT provider leftovers: `.env.example`, client `Provider` type | F0 integrator; Google Fonts → W10; directions links → W2 (`PinSheet`) + W6 (`dashboard/utils.ts`) |
| 1 Brand, website `/`, app `/app`, PWA scope | W10 (+ F0 router/manifest mechanics; every owner rebrands its own files, §0.14) |
| 1 Domain `pukaar.avezea.com` on the Vercel project, Supabase Auth Site URL + redirect list, `APP_URL` secret, Auth rate limits, deploy after each merge | lead / user (manual; builders never deploy) |
| 2.1 Persona, voice picker, home "Hamdard se baat karein" | W4 (persona), W3 (UI, picker) |
| 2.2 Orchestrator + Intake / Verification / Dispatch agents, `agent_trace` | W4 |
| 2.3 Realtime engine, tools, transcript, status indicator, fallbacks, text chat | W3 (client), W4 (server) |
| 2.4 Category playbooks, slot filling | W4 (logic + questions), W10 (UI copy in `cat`) |
| 2.5 Dynamic attributes, derived `safe_until` | W4 (writes, derivation calls), W5 (time helpers, chips) |
| 2.6 Location understanding + confirm card | W4 (geocode), W3 (card) |
| 2.7 Action transparency | W4 (cards data), W3 (render + speak) |
| 2.9 "Why this?" drawer | W6 |
| 3 Reporting quality, food-photo, speed, offline, verification | W5 (+ W4 agents) |
| 3 Language: Urdu / Roman-Urdu prompt examples, spam rejected politely | W5 (report prompts, `rejected` reply), W4 (intake + persona prompts) |
| 3 Local place-name normalisation (sector codes, landmark aliases, "ke paas" stripping) | W4 (`geocode.ts`) |
| 14 Demo food + accident conversation flows (exact question order) | W4 (§5.4 slot rules) + W3 (cards) |
| Alarm / chime on module dashboards (pharmacy, hospital, blood bank) | W6 exports `src/components/alarm` (§6.3); W8 / W9 call it |
| 4 SOS suite | W7 |
| 4 Qatra | W8 |
| 4 Mil Gayi | W9 |
| 4 Food / water / health playbooks | W4 (playbooks), W10 (copy), W6 (NGO countdown) |
| 5 Location modes + demo responders | W2 |
| 6 Login, signup, Quick Access, onboarding | W1 |
| 7 Responder dashboards, alarm, role variants, tiles | W6 (+ W8 hospital panel, W9 pharmacy view) |
| 10 Design rules, category icons/colours | W10 |
| 12 Data additions | F0 + per-workstream migrations (§3) |

### 2.2 File ownership

A path ending in `/` means the whole folder. No path appears under two owners. New files you create inside an owned folder are yours.

**W1 — auth, Quick Access, role switch, onboarding, +92, org pending**
- `src/pages/Login.tsx`, `src/pages/Onboarding.tsx`, `src/pages/OrgRegister.tsx`, `src/pages/MePage.tsx`, `src/pages/OrgPending.tsx`
- `src/components/auth/` (incl. `RequireAuth.tsx`, `QuickAccess.tsx`, `SwitchRoleMenu.tsx`), `src/components/onboarding/`, `src/components/layout/AppHeader.tsx`, `src/components/admin/Shell.tsx`
- `src/hooks/useAuth.tsx`, `src/lib/demoAccounts.ts`, `src/lib/phone.ts`, `src/lib/push.ts`, `src/lib/api/auth.ts`
- `src/lib/i18n/auth.ts`, `src/lib/i18n/onboarding.ts`, `src/lib/i18n/quick.ts`
- `supabase/functions/demo-login/`, `supabase/functions/phone-session/`, `supabase/functions/voice-profile/`
- `supabase/functions/_shared/phone.ts`, `supabase/functions/_shared/demoSeed.ts`
- `supabase/functions/_tests/phone.test.ts`
- `scripts/seed.mjs`, `scripts/demo-e2e.mjs`
- `supabase/migrations/20261204001100_w1_auth.sql` (+ `0011xx`)

**W2 — location modes, demo responders, demo routing**
- `src/pages/MapPage.tsx`, `src/components/map/` (incl. `PinSheet.tsx`), `src/components/location/`
- `src/hooks/useLocationMode.tsx`, `src/hooks/useGeolocation.ts`, `src/hooks/useClusters.ts`, `src/lib/geocode.ts`, `src/lib/api/location.ts`
- `src/lib/i18n/map.ts`, `src/lib/i18n/location.ts`
- `supabase/functions/demo-responders/`, `supabase/functions/_shared/overpass.ts`, `supabase/functions/_shared/demoUnits.ts`
- `supabase/migrations/20261204001200_w2_location.sql` (+ `0012xx`)

**W3 — Hamdard client**
- `src/pages/HamdardHome.tsx`, `src/pages/HamdardPage.tsx`
- `src/components/hamdard/` (incl. `HamdardSettings.tsx`, `LocationConfirmCard.tsx`, `ActionCards.tsx`, `TranscriptBubbles.tsx`, `StatusIndicator.tsx`, `QuickReplyChips.tsx`, `TextComposer.tsx`)
- `src/lib/hamdard/` (`realtime.ts`, `toolRouter.ts`, `turnClient.ts`, `voices.ts`), `src/hooks/useHamdardSession.ts`, `src/lib/api/hamdard.ts`
- `src/lib/i18n/hamdard.ts`
- (reserved, likely unused) `supabase/migrations/20261204001300_w3_hamdard_client.sql`

**W4 — Hamdard server, agents, dispatch**
- `supabase/functions/realtime-session/`, `supabase/functions/hamdard/`, `supabase/functions/hamdard-tools/`
- `supabase/functions/assignment-action/`, `supabase/functions/route-report/`, `supabase/functions/verify-report/`, `supabase/functions/tts/`, `supabase/functions/vote/`
- `supabase/functions/_shared/hamdard/` (`persona.ts`, `tools.ts`, `playbooks.ts`, `slots.ts`, `orchestrator.ts`, `executeTool.ts`, `conversation.ts`)
- `supabase/functions/_shared/agents/` (`intake.ts`, `verification.ts`, `dispatch.ts`)
- `supabase/functions/_shared/{route.ts, verify.ts, notify.ts, fcm.ts, geocode.ts, ttsCache.ts, reportAttributes.ts, dispatchRules.ts}`
- `supabase/migrations/20261204001400_w4_hamdard.sql` (+ `0014xx`)

**W5 — reporting pipeline**
- `supabase/functions/process-report/`, `supabase/functions/report-chat/` (legacy; keep working, brand fix only)
- `supabase/functions/_shared/{ai.ts, attributes.ts, pipeline.ts, time.ts, keywords.ts}`
- `src/components/report/`, `src/components/attributes/`, `src/components/food/`, `src/components/pwa/NearbyAlert.tsx`
- `src/hooks/useRecorder.ts`, `src/hooks/useReportAttributes.ts`, `src/hooks/useCountdown.ts`
- `src/lib/{offlineQueue.ts, attributes.ts, media.ts, time.ts, aiErrors.ts, status.ts}`, `src/lib/api/report.ts`
- `src/lib/i18n/report.ts`
- `supabase/functions/_tests/time.test.ts`
- `supabase/migrations/20261204001500_w5_reporting.sql` (+ `0015xx`)

**W6 — responder dashboards, alarm, trace drawer, Command (Phase-1 minimal)**
- `src/pages/Dashboard.tsx`, `src/pages/Command.tsx`
- `src/components/dashboard/`, `src/components/trace/`, `src/components/alarm/`, `src/components/leaflet/`
- `src/hooks/useAgentTrace.ts`, `src/hooks/useShift.ts`, `src/lib/api/dashboard.ts`
- `src/lib/i18n/dashboard.ts`, `src/lib/i18n/alerts.ts`, `src/lib/i18n/trace.ts`, `src/lib/i18n/command.ts`
- `supabase/migrations/20261204001600_w6_dashboard.sql` (+ `0016xx`)

**W7 — SOS suite**
- `src/pages/SosPage.tsx`, `src/pages/TrackPage.tsx`, `src/components/sos/`
- `src/hooks/useSosRecorder.ts`, `src/lib/{sos.ts, sosDispatch.ts, emergency.ts, vad.ts, disguise.ts}`, `src/lib/api/sos.ts`
- `src/lib/i18n/sos.ts`
- `supabase/functions/sos/`, `supabase/functions/_shared/threat.ts`
- `supabase/migrations/20261204001700_w7_sos.sql` (+ `0017xx`)

**W8 — Qatra (blood)**
- `src/pages/Qatra.tsx`, `src/pages/QatraRequest.tsx`, `src/components/qatra/` (incl. `QatraHospitalPanel.tsx`, `DonorCard.tsx`)
- `src/lib/blood.ts`, `src/lib/api/qatra.ts`, `src/lib/i18n/qatra.ts`
- `supabase/functions/qatra/`, `supabase/functions/_shared/{blood.ts, qatraCore.ts, bloodParse.ts}`
- `supabase/functions/_tests/blood.test.ts`
- `supabase/migrations/20261204001800_w8_qatra.sql` (+ `0018xx`)

**W9 — Mil Gayi (medicine)**
- `src/pages/MilGayi.tsx`, `src/pages/MilGayiRequest.tsx`, `src/components/milgayi/` (incl. `PharmacyDashboard.tsx`)
- `src/lib/api/milgayi.ts`, `src/lib/i18n/milgayi.ts`
- `supabase/functions/milgayi/`, `supabase/functions/_shared/{milgayiCore.ts, medicine.ts}`
- `supabase/migrations/20261204001900_w9_milgayi.sql` (+ `0019xx`)

**W10 — brand, website, design tokens, PWA shell**
- `src/pages/Website.tsx`, `src/pages/Landing.tsx`, `src/components/website/`, `src/components/landing/`, `src/components/brand/`
- `src/components/pwa/` **except** `NearbyAlert.tsx`
- `src/lib/categories.ts`, `src/index.css`, `index.html`, `src/sw.ts`, `src/main.tsx`
- `src/lib/voice/` (`prompts.json`, `player.ts`), `scripts/gen-voice-prompts.mjs`, `public/` (icons, favicon, `og.png`, `voice/`)
- `src/lib/i18n/{common.ts, landing.ts, website.ts, pwa.ts, cat.ts}`, plus brand-only edits in `src/lib/i18n/admin.ts`
- `supabase/migrations/20261204002000_w10_site.sql` (`site_counters()` only)

### 2.3 Integrator-only files (after F0)

`src/App.tsx`, `src/lib/i18n/index.tsx`, `src/lib/contract.ts`, `src/lib/types.ts`, `src/lib/api.ts`, `src/lib/supabase.ts`, `src/config.ts`, `src/components/ui/index.tsx`, `package.json`, `package-lock.json`, `vercel.json`, `vite.config.ts`, `tsconfig*.json`, `.env.example`, `.gitignore`, `.vercelignore`, `supabase/config.toml`, `supabase/functions/_tests/README.md`, `supabase/functions/.env` (never printed), `supabase/functions/_shared/{contract.ts, models.ts, aiCore.ts, openai.ts, http.ts, supabase.ts, trace.ts, types.ts, config.ts}`, both F0 migrations, `supabase/migrations/20261204009000_integrator_fixups.sql`, `README.md`, `DECISIONS.md`, `AUDIT.md`, `docs/`.

### 2.4 Frozen in Phase 1 (nobody edits)

`src/pages/Admin.tsx`, `src/components/admin/*` except `Shell.tsx`, `src/lib/adminApi.ts`, `src/components/voice/VoiceGuide.tsx`, `supabase/functions/digest/`, `supabase/functions/notify-nearby/`, all migrations dated `20261111*`, `docs/pitch/*`, `docs/security/*`, `docs/research/*`.

**Pending a lead decision (nobody edits or imports until decided):** `scripts/gcp-generate-data.mjs` and `data/gcp/*` (seed data generated with Gemini on Google Cloud; conflicts with "OpenAI is the only AI / no Google APIs"). If kept, they are offline seed inputs only (W9 catalogue, W4 place aliases), never runtime calls; the key file the script reads by default (`gcp_gemini.key` in the repo root) must be gitignored first.

---

## 3. Database

Postgres types from PostGIS/pgvector are schema-qualified (`extensions.geography`). Every new table has RLS enabled. All client writes go through Edge Functions (service role) or `security definer` RPCs unless a grant below says otherwise. Every RPC: `set search_path = public, extensions`, `revoke execute … from public, anon, authenticated`, then explicit grants.

**Ownership rule.** The two F0 migrations own every enum addition and every shared table or column. A workstream migration may create only: its module-private tables listed in §3.3, functions/RPCs, triggers, indexes, views, seeds, policies on its own tables, realtime membership of its own tables, and cron jobs. It must not reference objects created by another workstream's migration, and it must not alter F0 tables except where §3.3 says so. Multiple files inside your number block are fine (`20261204001801_…`).

**Enum literal rule.** The new enum values (`command`, `hospital`, `blood_bank`, `pharmacy`, `accident`) may appear in any migration only inside function bodies or compared as text (`role::text = 'command'`), never as a top-level literal cast (`'hospital'::org_type` in a seed `insert`), so the chain also applies when a tool runs several files in one transaction. Seeds that need them go through a function or a `do $$ … $$` block using `execute`.

**Validated:** all 14 migrations up to F0 apply cleanly, file by file and with both F0 files in one transaction, on a local `supabase/postgres:17.6` container (2026-12-04 review); re-running both F0 files is a no-op. Workstreams should re-check their own file the same way when Docker is available.

### 3.1 `20261204000100_pukaar_enums.sql` (F0, own file because new enum values cannot be used in the transaction that adds them)

```sql
alter type public.user_role       add value if not exists 'command';
alter type public.org_type        add value if not exists 'hospital';
alter type public.org_type        add value if not exists 'blood_bank';
alter type public.org_type        add value if not exists 'pharmacy';
alter type public.report_category add value if not exists 'accident';
create type public.attribute_source  as enum ('voice','photo','text','agent_question','responder');
create type public.conversation_mode as enum ('realtime','turn','text');
```

### 3.2 `20261204000200_pukaar_foundation.sql` (F0)

**Helper functions** (all `stable security definer` unless noted; execute granted to `anon, authenticated`):

| Function | Returns | Rule |
|---|---|---|
| `is_command()` | boolean | caller role in (`admin`, `command`) |
| `mask_phone(p text)` | text, `immutable` | null → null; else `'+92 3•• ••• •' || right(digits, 3)` (keep last 3 digits only) |
| `redact_phones(p text)` | text, `immutable`; service role only | replaces every phone-like run (10–14 digits, optional `+`, single spaces/dashes; CNICs too) with `[phone]`; mirror of `stripPhones()` in `trace.ts` |
| `can_view_cluster_ops(p_cluster uuid)` | boolean | `is_command()` or an assignment on the cluster belongs to `my_org_ids()` |
| `can_view_private_cluster(uuid)` | replaced (same signature) | old rule **or** `is_command()` |

**`profiles`** — add:

| Column | Type | Notes |
|---|---|---|
| `location_mode` | `text` check in (`islamabad`,`my_location`) | null until chosen; client-writable |
| `receives_all_demo_alerts` | `boolean not null default false` | protected |
| `hamdard_voice` | `text not null default 'marin'` check in the 10 voices of §7 | client-writable |
| `phone_verified_at` | `timestamptz` | protected; set by `phone-session` |

`grant update (location_mode, hamdard_voice) on public.profiles to authenticated`. Replace `protect_profile_columns()` (latest body is in `…000010_phase1b.sql`; keep its `onboarded_at` line) so it also keeps `receives_all_demo_alerts` and `phone_verified_at` for non-privileged callers.

**`organizations`** — add:

| Column | Type | Notes |
|---|---|---|
| `capabilities` | `text[] not null default '{}'` | vocabulary §8.3; GIN index |
| `is_demo` | `boolean not null default false` | |
| `expires_at` | `timestamptz` | temporary demo units; partial index `where is_demo` |
| `receives_all_demo_alerts` | `boolean not null default false` | |
| `available` | `boolean not null default true` | on shift; set by W6 RPC |
| `source` | `text not null default 'registered'` check in (`registered`,`seed`,`overpass`,`offset`) | |
| `osm_ref` | `text` | e.g. `node/123` |
| `demo_anchor_key` | `text` | unique where not null; dedupes temp units (`'<lat2>:<lng2>:<org_type>'`) |

**`reports`** — add (the existing `unique (reporter_id, client_id)` **is** the idempotency key; `client_id` is generated once per draft and reused on every retry and offline replay):

| Column | Type | Notes |
|---|---|---|
| `captured_at` | `timestamptz` | client capture time (offline replay); clamp to last 24 h |
| `channel` | `text` check in `ReportChannel` (§4.3) | |
| `conversation_id` | `uuid` → `conversations(id) on delete set null` | |
| `location_mode` | `text` check in (`islamabad`,`my_location`) | |
| `is_demo` | `boolean not null default false` | judge session (§8.3) |
| `dispatched_first_at` | `timestamptz` | set when dispatched before AI |
| `enrichment_status` | `text not null default 'done'` check in (`pending`,`done`,`failed`) | |
| `ai_degraded` | `text` check in (`quota`,`timeout`,`error`) | null when AI was fine |

`location_source` (existing free text) now also takes `demo_pin` and `confirmed`.

**`clusters`** — add `is_demo boolean not null default false`, `dispatched_first boolean not null default false`, `first_alerted_at timestamptz`, `possible_duplicate_of uuid references clusters(id) on delete set null`.

**`assignments`** — add (no new `assignment_status` values):

| Column | Type |
|---|---|
| `acknowledged_at` | `timestamptz` |
| `declined_at` | `timestamptz` |
| `decline_reason` | `text` check in (`busy`,`too_far`,`no_capability`,`duplicate`,`other`) |
| `escalation_level` | `int not null default 0` |
| `escalated_from` | `uuid references assignments(id) on delete set null` |
| `escalated_at` | `timestamptz` (set on the assignment that timed out or was declined) |
| `eta_s` | `int` |
| `eta_source` | `text` check in (`osrm`,`straight_line`) |
| `score` | `real` |
| `reason_en`, `reason_ur` | `text` (why this unit) |
| `via_demo_broadcast` | `boolean not null default false` |

Index: `assignments (alerted_at) where acknowledged_at is null and declined_at is null and status = 'alerted'`.

**New table `conversations`**

```
id                  uuid primary key default gen_random_uuid()   -- client may supply (idempotent upsert)
user_id             uuid not null references profiles(id) on delete cascade
report_id           uuid references reports(id) on delete set null
mode                conversation_mode not null                   -- latest mode; realtime → turn on fallback
language            text check (language in ('ur','en','roman'))
category            text                                         -- PlaybookKey
transcript          jsonb not null default '[]'  check (jsonb_typeof(transcript) = 'array')   -- ConversationTurn[]
state               jsonb not null default '{}'  check (jsonb_typeof(state) = 'object')       -- ConversationState (§5.6)
status              text not null default 'active' check (status in ('active','submitted','ended','abandoned'))
questions_asked     int not null default 0 check (questions_asked >= 0)
model               text
voice               text
realtime_session_id text
started_at          timestamptz not null default now()
ended_at            timestamptz
created_at          timestamptz not null default now()
updated_at          timestamptz not null default now()               -- set_updated_at trigger
```
Indexes `(user_id, started_at desc)`, `(report_id)`. RLS select: `user_id = auth.uid() or is_admin()`. No client writes.

**New table `report_attributes`** (source of truth for facts)

```
id            uuid primary key default gen_random_uuid()
report_id     uuid not null references reports(id) on delete cascade
cluster_id    uuid references clusters(id) on delete set null    -- filled by trigger from reports.cluster_id
key           text not null check (key ~ '^[a-z][a-z0-9_]{0,39}$')
label_en      text not null
label_ur      text not null
value         text not null            -- display value in English / Roman Urdu: '80', '6 ghante', 'yes', 'unknown'
value_ur      text                     -- Urdu-script display value
value_num     numeric                  -- parsed number when numeric
value_ts      timestamptz              -- derived absolute time (UTC): safe_until, pickup_until, needed_by_at
unit          text                     -- persons | households | units | packs | hours | minutes | rs | null
source        attribute_source not null
confidence    real not null default 1 check (confidence between 0 and 1)
icon          text not null default 'info'          -- ATTRIBUTE_ICONS name
severity      text not null default 'info' check (severity in ('info','warn','danger'))
is_new_info   boolean not null default false        -- arrived after dispatch → dashboards flash "New info"
derived_from  uuid references report_attributes(id) on delete set null
created_by    uuid references profiles(id) on delete set null   -- reporter / responder; null = agent
created_at    timestamptz not null default now()
```
Indexes `(report_id, key, created_at desc)`, `(cluster_id, created_at desc)`. Latest row per `(report_id, key)` is current.

- View `report_attributes_current` (`security_invoker = true`): `distinct on (report_id, key)` latest rows.
- Trigger BEFORE INSERT `report_attributes_fill()`: `cluster_id := coalesce(new.cluster_id, (select cluster_id from reports where id = new.report_id))`; `value` and `value_ur` pass through `redact_phones()` (facts reach the public `map_pins.attributes` and assigned responders, so a spoken phone number is never stored as a fact).
- Trigger AFTER UPDATE OF `cluster_id` ON `reports` `reports_sync_attribute_cluster()`: keeps `report_attributes.cluster_id` in step when a report moves to another cluster.
- Trigger AFTER INSERT `report_attributes_sync()`: merges one legacy JSON object under `key` into `reports.attributes` and (when `cluster_id` is set) `clusters.attributes`, which also bumps `clusters.updated_at` so map pins refresh:
  ```json
  { "key": "...", "label_en": "...", "label_ur": "...",
    "value_en": "<value>[ <unit>]", "value_ur": "<coalesce(value_ur, value)>",
    "icon": "...", "severity": "...", "source": "user|ai",
    "value_ts": "<iso|null>", "unit": "...", "src": "<attribute_source>", "confidence": 0.9,
    "new_info": false, "at": "<created_at>" }
  ```
  `source` = `ai` when `source = 'photo'`, otherwise `user`.
- RLS select (authenticated): `exists (select 1 from reports r where r.id = report_id)` (reports RLS applies) `or is_command()`. No client writes. Realtime: yes.

**New table `agent_trace`**

```
id                  uuid primary key default gen_random_uuid()
cluster_id          uuid references clusters(id) on delete cascade
report_id           uuid references reports(id) on delete cascade
conversation_id     uuid references conversations(id) on delete cascade
sos_session_id      uuid references sos_sessions(id) on delete cascade
blood_request_id    uuid        -- no FK (W8 table); indexed
medicine_request_id uuid        -- no FK (W9 table); indexed
agent               text not null check (agent in ('hamdard','orchestrator','intake','verification','dispatch','vision',
                                                   'guardian','qatra','milgayi','care_coordinator','command_advisor','system'))
step                text not null check (step ~ '^[a-z][a-z0-9_]{0,39}$')   -- vocabulary §5.7
input_summary       text        -- ≤ 500 chars, no phone numbers, no raw audio
output_summary      text
reason              text
latency_ms          int
model               text
status              text not null default 'ok' check (status in ('ok','fallback','error','skipped','cached'))
public              boolean not null default false     -- safe for the citizen's compact view
data                jsonb                              -- small details, e.g. dispatch candidates
created_at          timestamptz not null default now()
```
Indexes on each ref column + `created_at`. RLS select (authenticated): `is_command()` **or** (`cluster_id` not null and `can_view_cluster_ops(cluster_id)`) **or** (`sos_session_id` not null and the session's `cluster_id` passes `can_view_cluster_ops`, so assigned police see the Guardian reasoning) **or** (`public` and (report owned by caller, or a report in `cluster_id` owned by caller, or conversation owned by caller, or SOS session owned by caller)). Rows with only `blood_request_id` / `medicine_request_id` are visible to command only until W8 / W9 add their permissive policies (§3.3). Writers should always set `cluster_id` / `report_id` when known. No client writes. Realtime: yes.

**New table `coverage_grid_cells`** (Phase-2 cache; created now, filled later)

```
id text primary key            -- 'r{row}c{col}'
row int not null, col int not null, cell_m int not null default 1000
bounds extensions.geography(Polygon,4326) not null
center extensions.geography(Point,4326) not null
eta_1122_s int, eta_fire_s int
nearest_1122_org uuid references organizations(id) on delete set null
nearest_fire_org uuid references organizations(id) on delete set null
eta_source text check (eta_source in ('osrm','straight_line'))
computed_at timestamptz not null default now()
```
RLS select `anon, authenticated` true (aggregate data, no PII).

**Policy and view replacements**

| Object | Change |
|---|---|
| `reports_select` | old rule **or** `is_command()` |
| `assignments_select` | old rule **or** `is_command()` |
| `sos_sessions_select` | old rule **or** `is_command()` |
| `org_directory` view | same columns in the same order, but `owner_id` is `case when owner_id = auth.uid() or is_admin() then owner_id end` and `phone` is `mask_phone(phone)` unless owner/admin; expired demo units hidden from non-owners; **append** `capabilities, is_demo, expires_at, available, receives_all_demo_alerts, source` |
| `my_assignments` view | where clause **or** `is_command()`; **append** `acknowledged_at, declined_at, decline_reason, escalation_level, escalated_at, eta_s, eta_source, reason_en, reason_ur, via_demo_broadcast, c.is_demo as cluster_is_demo, c.dispatched_first, pr.channel as report_channel, c.updated_at as cluster_updated_at` |

Views keep `security_invoker = false` and their grants (re-assert grants like `…000030_food_nearby.sql` does).

**Grants:** `select` on `report_attributes`, `report_attributes_current`, `agent_trace`, `conversations` to `authenticated`; `select` on `coverage_grid_cells` to `anon, authenticated`; `all` on everything to `service_role`.

**Realtime:** `alter publication supabase_realtime add table public.report_attributes, public.agent_trace;`

### 3.3 Workstream migrations (reserved file names, contents)

| File | Owner | Contents |
|---|---|---|
| `20261204001100_w1_auth.sql` | W1 | `normalize_pk_phone(text) returns text immutable` (mirror of §8.4); replace `complete_onboarding` to normalise and reject invalid; `profiles` phone check `^\+923\d{9}$` added `not valid`; unique index `profiles(phone) where phone is not null and not is_demo` created **only if** no duplicates exist (DO block, `raise notice` and skip otherwise — never edit rows); table `phone_challenges(id uuid pk, phone_e164 text not null, code_hash text not null, attempts int not null default 0, ip_hash text, expires_at timestamptz not null, consumed_at timestamptz, created_at timestamptz default now())` RLS on, no policies; `revoke update (phone) on public.profiles from authenticated` (allowed exception: phone is written only by `phone-session` / `complete_onboarding`, never directly by the client); replace `register_organization` to accept `hospital`, `blood_bank`, `pharmacy` for role `responder`; replace `set_my_role` to reject anonymous JWTs and never allow `admin`/`command`; admin write RPCs (`admin_set_role`, `admin_set_trust`, `approve_organization`, `admin_mark_spam`) raise `demo_admin_readonly` when the caller `is_demo`; `admin_list_users` masks phone/email for demo callers |
| `20261204001200_w2_location.sql` | W2 | `find_responders_v2` (§8.3, exact signature); `ensure_offset_demo_units(p_lat float8, p_lng float8) returns setof uuid` (instant SQL fallback: for each of `rescue_1122, fire, police, hospital, pharmacy, food_bank` with no active org covering the point, insert a temp org at a plausible offset 1-4 km, owned by the seeded demo account of that type (looked up by email in `auth.users`; skip the type if that account does not exist), `is_demo`, `source='offset'`, `expires_at = now()+24h`, approved, radius 15 km, default categories/capabilities of §8.3, dedup by `demo_anchor_key`); `cleanup_expired_demo_units()`; table `osm_poi_cache(cell_key text pk, payload jsonb not null, fetched_at timestamptz not null default now())` RLS on, no policies |
| `20261204001300_w3_hamdard_client.sql` | W3 | reserved; expected empty |
| `20261204001400_w4_hamdard.sql` | W4 | table `geocode_cache(query_norm text, bias_key text, lat float8, lng float8, label text, hits int default 1, created_at timestamptz default now(), primary key (query_norm, bias_key))` RLS on, no policies; `overdue_assignments(p_now timestamptz default now())` (service role); `report_status_for(p_report_id uuid)` security definer for the reporter; optional pg_cron job calling `assignment-action` `tick` only `if exists (select 1 from pg_extension where extname = 'pg_cron')` |
| `20261204001500_w5_reporting.sql` | W5 | `attach_candidate(p_category report_category, p_lat float8, p_lng float8, p_radius_m float8 default 150, p_hours int default 6) returns uuid` (nearest unresolved, non-private same-category cluster; PostGIS only, for dispatch-first attach); index `reports (reporter_id, captured_at desc)` |
| `20261204001600_w6_dashboard.sql` | W6 | `set_org_available(p_org uuid, p_available boolean)` (owner or command); replace `dashboard_stats` so `command` gets the all-org view; `command_overview()` (counts: active incidents, unacknowledged > timeout, escalations today, SOS active; command/admin only) |
| `20261204001700_w7_sos.sql` | W7 | alter `sos_sessions`: drop `sos_sessions_trigger_check`, re-add with (`button`,`hold`,`volume`,`shake`,`shortcut`,`triple_tap`,`guardian`,`hamdard`); add `silent boolean not null default false`, `disguise boolean not null default false`, `pending_alert_at timestamptz`, `pending_reason text`, `location_mode text`; table `sos_locations(id uuid pk default gen_random_uuid(), session_id uuid not null references sos_sessions on delete cascade, location extensions.geography(Point,4326) not null, accuracy_m real, created_at timestamptz not null default now())` with RLS select = parent session visible, realtime on; table `sos_tracking_tokens(token text pk check (token ~ '^[A-Za-z0-9_-]{22}$'), session_id uuid not null references sos_sessions on delete cascade, created_by uuid references profiles, expires_at timestamptz not null, revoked_at timestamptz, created_at timestamptz default now())` RLS on, select own; `track_session(p_token text) returns jsonb` (granted to `anon`: status, started_at, alerted_at, last point, last 50 trail points, first-name initial; never phone or user id); `sos_trail(p_session uuid) returns jsonb` (owner, police with assignment, command) |
| `20261204001800_w8_qatra.sql` | W8 | tables `blood_donors`, `blood_requests`, `blood_donor_responses` (columns below); `blood_compatible(p_recipient text) returns text[]` (mirror of §8.1); `find_eligible_donors(p_request uuid, p_limit int, p_exclude uuid[])`; views (definer, masked) `blood_requests_v`, `donor_tasks_v`, `hospital_blood_queue_v`; RPCs `qatra_register_donor(...)`, `qatra_ensure_demo_donor(p_user uuid, p_group text default 'O-')` (service role); policies + realtime on `blood_donor_responses`; seed donor rows for seeded demo citizens; RLS enabled on all three tables (`blood_requests.contact_phone` and donor locations never readable cross-user except through the masked views); allowed exception on an F0 table: one extra permissive policy `agent_trace_select_qatra` (select, authenticated) for rows whose `blood_request_id` the caller owns or whose request is at the caller's hospital / blood bank org |
| `20261204001900_w9_milgayi.sql` | W9 | tables `medicine_catalog`, `medicine_requests`, `pharmacy_replies`, `medicine_reservations` (columns below); seed ≥ 60 common Pakistani brands with salts; `find_pharmacies(p_lat, p_lng, p_radius_m)`; definer views (masked) `medicine_requests_v`, `pharmacy_queue_v`; `expire_reservations()`; policies + realtime on `pharmacy_replies`; RLS enabled on all four tables; allowed exception on an F0 table: one extra permissive policy `agent_trace_select_milgayi` (select, authenticated) for rows whose `medicine_request_id` the caller owns or was broadcast to one of the caller's pharmacy orgs |
| `20261204002000_w10_site.sql` | W10 | `site_counters() returns jsonb` (anon: reports_total, resolved_total, active_pins, responders, today) |
| `20261204009000_integrator_fixups.sql` | integrator | merge-time fixes only |

**W8 tables**

```
blood_donors(
  user_id uuid primary key references profiles(id) on delete cascade,
  blood_group text not null check (blood_group in ('O-','O+','A-','A+','B-','B+','AB-','AB+')),
  last_donation_at date, available boolean not null default true,
  location extensions.geography(Point,4326), area_label text,
  is_demo boolean not null default false, created_at timestamptz default now(), updated_at timestamptz default now())
blood_requests(
  id uuid pk, requester_id uuid not null references profiles(id) on delete cascade,
  source text not null check (source in ('voice','whatsapp_forward','form','hamdard','care_coordinator')),
  raw_text text, blood_group text not null (same check), 
  component text not null default 'whole_blood' check (component in ('whole_blood','packed_cells','platelets','plasma')),
  units int not null default 1 check (units between 1 and 20), units_fulfilled int not null default 0,
  hospital_name text, hospital_org_id uuid references organizations(id) on delete set null,
  location extensions.geography(Point,4326) not null, needed_by timestamptz,
  contact_phone text,             -- E.164; only ever shown through mask_phone()
  status text not null default 'open' check (status in ('held','open','matching','donor_en_route','fulfilled','cancelled','expired')),
  fraud_flags text[] not null default '{}', held_reason text, verified_at timestamptz, verified_by uuid references profiles(id),
  dedupe_hash text, merged_into uuid references blood_requests(id) on delete set null, duplicate_count int not null default 1,
  related_cluster_id uuid references clusters(id) on delete set null,
  conversation_id uuid references conversations(id) on delete set null, client_id text, notify_batch int not null default 0,
  is_demo boolean not null default false, fulfilled_at timestamptz, created_at, updated_at,
  unique (requester_id, client_id))
blood_donor_responses(
  id uuid pk, request_id uuid not null references blood_requests on delete cascade,
  donor_id uuid not null references profiles(id) on delete cascade, batch int not null default 1,
  status text not null default 'notified' check (status in ('notified','accepted','declined','en_route','arrived','donated','released','cancelled')),
  notified_at timestamptz default now(), responded_at timestamptz, eta_s int,
  last_location extensions.geography(Point,4326), last_location_at timestamptz,
  donated_at timestamptz, confirmed_by uuid references profiles(id), unique (request_id, donor_id))
```

**W9 tables**

```
medicine_catalog(
  id uuid pk, brand text not null, salt text not null, strength text, 
  form text not null check (form in ('tablet','capsule','syrup','injection','inhaler','drops','cream','other')),
  pack text, typical_price_rs int, salt_key text not null,   -- lower(salt)||'|'||coalesce(lower(strength),'')
  aliases text[] not null default '{}', created_at timestamptz default now())          -- RLS select anon true
medicine_requests(
  id uuid pk, requester_id uuid not null references profiles(id) on delete cascade,
  source text not null check (source in ('voice','prescription_photo','text','hamdard')),
  raw_text text, catalog_id uuid references medicine_catalog(id), medicine_name text not null,
  strength text, form text, quantity int, alternatives_ok boolean not null default true, prescription_path text,
  location extensions.geography(Point,4326) not null, radius_m int not null default 5000,
  status text not null default 'open' check (status in ('open','widened','reserved','fulfilled','no_stock','cancelled','expired')),
  widened_at timestamptz, conversation_id uuid references conversations(id) on delete set null, client_id text,
  is_demo boolean not null default false, expires_at timestamptz, created_at, updated_at, unique (requester_id, client_id))
pharmacy_replies(
  id uuid pk, request_id uuid not null references medicine_requests on delete cascade,
  org_id uuid not null references organizations(id) on delete cascade,
  status text not null default 'pending' check (status in ('pending','available','unavailable','alternative')),
  price_rs int, alt_catalog_id uuid references medicine_catalog(id), alt_text text, distance_m real,
  notified_at timestamptz default now(), replied_at timestamptz, replied_by uuid references profiles(id),
  unique (request_id, org_id))
medicine_reservations(
  id uuid pk, request_id uuid not null references medicine_requests on delete cascade,
  reply_id uuid not null references pharmacy_replies on delete cascade, org_id uuid not null references organizations(id),
  user_id uuid not null references profiles(id) on delete cascade,
  status text not null default 'held' check (status in ('held','picked_up','expired','cancelled')),
  held_until timestamptz not null,   -- created_at + interval '2 hours'
  created_at timestamptz default now())
```

### 3.4 Visibility matrix (who reads what)

| Data | Citizen (owner) | Other citizens / anon | Assigned org owner | Hospital / blood bank | Pharmacy | Command | Admin |
|---|---|---|---|---|---|---|---|
| `map_pins`, `public_reports` | yes | yes (no identity) | yes | yes | yes | yes | yes |
| `reports` row | own | no | via assignment | via assignment | no | yes | yes |
| `report_attributes` | own report | via `map_pins.attributes` JSON only | via assignment | via assignment | no | yes | yes |
| `agent_trace` | `public` rows of own items | no | via assignment | via assignment | no | yes | yes |
| `conversations` | own | no | no | no | no | no | yes |
| `blood_requests_v` | own | no | — | requests at/near their org (phone masked) | no | yes | yes |
| donor live location | own | no | — | donors of their requests | no | yes | yes |
| `medicine_requests_v` | own | no | — | no | requests broadcast to them (requester initial only) | yes | yes |
| `org_directory` | yes | phone masked, owner hidden | own full | own full | own full | masked | full |
| phone numbers anywhere cross-user | — | never | masked | masked | masked | masked | full (masked for demo admin) |

---

## 4. Edge Functions

### 4.1 Function list

All: `verify_jwt = false` in `config.toml`; JSON in/out; errors `ApiErrorBody` (§4.3) with HTTP 400/401/403/404/409/429/500/501/503.

| Function | New/changed | Owner | Auth in code | Purpose |
|---|---|---|---|---|
| `demo-login` | new | W1 | none (anon key ok); per-IP-hash rate limit 20/min | Quick Access → magic-link `token_hash`; action `ensure_all` (service role) seeds every demo account/org |
| `phone-session` | new | W1 | none; per-phone 5/10 min, per-IP 30/10 min | mock OTP start/verify → same phone, same account |
| `voice-profile` | changed | W1 | `requireUser` | + phone number by voice (digits) |
| `demo-responders` | new | W2 | `requireUser` | ensure temp demo units around a point |
| `realtime-session` | new | W4 | `requireUser` (anon ok) | mint Realtime client secret, create conversation |
| `hamdard` | new | W4 | `requireUser` (anon ok) | turn/text orchestrator, follow-up, status, transcript append/end |
| `hamdard-tools` | new | W4 | `requireUser`; conversation must be the caller's | executes Realtime tool calls |
| `assignment-action` | changed | W4 | `requireServiceOrUser`; org owner / command / admin; `tick` any user | + `ack`, `decline`, `tick`, `add_info` |
| `route-report`, `verify-report`, `vote`, `tts` | as-is (internal changes only) | W4 | as today | |
| `process-report` | changed | W5 | `requireUser` | all non-conversation input paths, dispatch-first, enrichment |
| `report-chat` | frozen (brand only) | W5 | as today | legacy intake; new UI does not call it |
| `sos` | changed | W7 | `requireUser` (anon ok) | + `panic`, `cancel_pending`, `track_link`, `tick`; pending window |
| `qatra` | new | W8 | `requireUser` (anon ok for `create`/`parse`) | blood requests, donors, hospital verification |
| `milgayi` | new | W9 | `requireUser` (anon ok for `create`/`match`) | medicine requests, pharmacy replies, reservations |

### 4.2 Shared server modules

| Module | Owner | Exports (frozen) |
|---|---|---|
| `_shared/contract.ts` | integrator | all types of §4.3 |
| `_shared/models.ts` | integrator | `OPENAI_BASE`, `MODEL_ROLES`, `MODELS`, `EFFORT`, `REALTIME_VOICES`, `REALTIME_TRANSCRIBE_LANGUAGES` (§7) |
| `_shared/aiCore.ts` | integrator | `class AiError extends Error { task: string; code: 'ai_quota'\|'ai_unavailable'\|'ai_timeout'\|'ai_bad_output' }`; `isQuotaError(e: unknown): boolean`; `withFallback<T>(task, models: {primary: string; fallback: string}, run: (model: string, isFallback: boolean) => Promise<T>): Promise<{value: T; meta: AiMeta}>` (quota → throws `AiError('ai_quota')` immediately, no fallback); `structured<T>(o: {task: string; role: 'fast'\|'extract'\|'verify'\|'conversation'\|'vision'; instructions: string; input: string \| InputContent[]; schemaName: string; schema: Record<string, unknown>; timeoutMs: number; validate?: (v: unknown) => T}): Promise<{value: T; meta: AiMeta}>`; `QUOTA_MESSAGE: {en: string; ur: string}` |
| `_shared/openai.ts` | integrator | as today + `OpenAIError.type?: string`; `fatal` true for `no_key`, 401 and quota |
| `_shared/trace.ts` | integrator | `interface TraceInput { agent: TraceAgent; step: string; cluster_id?; report_id?; conversation_id?; sos_session_id?; blood_request_id?; medicine_request_id?: string \| null; input_summary?; output_summary?; reason?: string \| null; latency_ms?: number \| null; model?: string \| null; status?: TraceStatus; public?: boolean; data?: Record<string, unknown> \| null }`; `trace(t: TraceInput): void` (fire-and-forget via `background`, truncates to 500 chars, strips phone-like digits, never throws); `traceAwait(t): Promise<void>`; `timed<T>(t: Omit<TraceInput,'latency_ms'\|'status'>, fn: () => Promise<T>, summarize?: (v: T) => Partial<TraceInput>): Promise<T>` (writes status `ok`/`error`, rethrows) |
| `_shared/config.ts` | integrator | existing + `DEMO_BROADCAST: boolean` (env `DEMO_BROADCAST` ≠ `'off'`), `ISLAMABAD = { lat: 33.6844, lng: 73.0479, zoom: 12, viewbox: '72.80,33.85,73.40,33.40', farKm: 40 }` |
| `_shared/time.ts` | W5 | §9 |
| `_shared/pipeline.ts` | W5 | §10.1 |
| `_shared/keywords.ts` | W5 | `keywordCategory(text: string): { category: Category; urgency: Urgency; attrs: Record<string,string>; matched: string[] } \| null` (aag→fire, accident/hadsa/takkar→accident, khoon→heavy_bleeding yes, behosh→conscious no, khana/biryani/deg→food, pani→water, bachao/chor/harass→safety) |
| `_shared/ai.ts` | W5 | existing exports + `classifyPhoto(image: InputImage, hints: {text?: string; categoryHint?: Category}): Promise<{value: PhotoClass; meta: AiMeta}>` where `PhotoClass = { category: Category; relevant: boolean; notes: string; severity: Urgency; food: { food_type: string; servings_estimate: number \| null; cooked: boolean \| null; packaging: string \| null } \| null }` |
| `_shared/reportAttributes.ts` | W4 | `writeAttributes(reportId: string, attrs: AttributeInput[], opts?: {newInfo?: boolean; createdBy?: string \| null; baseTime?: string \| null}): Promise<ReportAttributeRow[]>` (adds derived rows per §5.4, mirrors `servings`/`food_type`/`safe_until` into `reports` + `recompute_cluster`); `previewAttributes(attrs: AttributeInput[], baseMs: number): AttrView[]` (drafts, no DB) |
| `_shared/dispatchRules.ts` | W4 | §8.2 |
| `_shared/agents/intake.ts` | W4 | `runIntake(input: IntakeInput): Promise<IntakeResult>` (W4-internal shapes) |
| `_shared/agents/verification.ts` | W4 | `verifyReport(i: { reportId: string; category: Category; lat: number; lng: number; canonicalEn: string; embedding: number[] \| null; embeddingModel: string \| null; createdAt: string; excludeClusterId?: string \| null }): Promise<{ attachTo: string \| null; similarity: number \| null; method: 'embedding'\|'gray_zone_llm'\|'postgis_only'\|'none'; reasonEn: string; reasonUr: string }>`; `scoreCluster(clusterId: string): Promise<VerifyResult>` |
| `_shared/agents/dispatch.ts` | W4 | `dispatchCluster(clusterId: string, o: { reason: 'dispatch_first'\|'verified'\|'food'\|'escalation'\|'manual'; demo: boolean; reportId?: string \| null; lat?: number; lng?: number; locationMode?: LocationMode \| null }): Promise<{ routed: RoutedOrg[]; actions: ActionCard[]; noResponder: boolean }>`; `actionCardsFor(clusterId: string): Promise<ActionCard[]>`; `escalateOverdue(now?: Date): Promise<{ cluster_id: string; from_org_id: string; to_org_id: string \| null; level: number }[]>` |
| `_shared/route.ts`, `verify.ts`, `notify.ts`, `fcm.ts`, `geocode.ts`, `ttsCache.ts` | W4 | existing exports kept (`notifyUsers(userIds, type, msg, opts)` is the only push path for every module, §0.16); `geocode(query: string, o?: { bias?: GeoPoint; bounded?: boolean; lang?: 'en'\|'ur' }): Promise<GeocodeResult \| null>` (cached; Islamabad viewbox when no bias); new `reverseGeocode(p: GeoPoint, o?: { lang?: 'en'\|'ur' }): Promise<{ label: string; source: 'nominatim' \| 'cache' } \| null>` (Nominatim `/reverse`, cached per ~100 m cell in `geocode_cache` with `bias_key = 'rev'`, short label such as "I-8 Markaz, Islamabad"; never throws) — used for the location card of §5.4 |
| `_shared/phone.ts` | W1 | §8.4 |
| `_shared/demoSeed.ts` | W1 | `DEMO_ACCOUNTS: { key: DemoKey \| string; email: string; role: Role; display_name: string; orgs: DemoOrgSeed[] }[]`; `demoOwnerEmailFor(orgType: OrgType): string` (used by W2) |
| `_shared/blood.ts` | W8 | §8.1 |
| `_shared/qatraCore.ts` | W8 | `createBloodRequest(userId: string, input: QatraCreateInput): Promise<QatraCreateResult>` |
| `_shared/milgayiCore.ts` | W9 | `createMedicineRequest(userId: string, input: MilGayiCreateInput): Promise<MilGayiCreateResult>` |
| `_shared/overpass.ts`, `demoUnits.ts` | W2 | `ensureDemoUnits(lat: number, lng: number, o?: { radiusM?: number; timeoutMs?: number }): Promise<DemoRespondersResponse>` |

### 4.3 `contract.ts` (server and client copies identical; no imports)

```ts
// ---------- vocabulary
export type Lang = 'ur' | 'en'
export type SpokenLang = 'ur' | 'en' | 'roman'
export type Role = 'citizen' | 'ngo' | 'responder' | 'admin' | 'command'
export type OrgType = 'shelter' | 'food_bank' | 'health_ngo' | 'rescue_1122' | 'fire' | 'police' | 'water' | 'hospital' | 'blood_bank' | 'pharmacy'
export type Category = 'hazard' | 'fire' | 'flood' | 'water' | 'food' | 'health' | 'safety' | 'accident' | 'other'
export type PlaybookKey = Category | 'blood' | 'medicine' | 'sos'
export type Urgency = 'low' | 'medium' | 'high' | 'critical'
export type ReportStatus = 'unconfirmed' | 'verified' | 'disputed' | 'in_progress' | 'resolved'
export type AssignmentStatus = 'alerted' | 'claimed' | 'in_progress' | 'resolved'
export type IntentKind = 'report' | 'sos' | 'blood' | 'medicine' | 'status' | 'smalltalk' | 'unclear'
export type LocationMode = 'islamabad' | 'my_location'
export type LocationSource = 'gps' | 'demo_pin' | 'map' | 'geocoded' | 'confirmed' | 'fallback'
export type AttributeSource = 'voice' | 'photo' | 'text' | 'agent_question' | 'responder'
export type ConversationMode = 'realtime' | 'turn' | 'text'
export type ReportChannel = 'hamdard_realtime' | 'hamdard_turn' | 'hamdard_text' | 'voice_note' | 'photo' | 'photo_voice' | 'text' | 'sos'
export type BloodGroup = 'O-' | 'O+' | 'A-' | 'A+' | 'B-' | 'B+' | 'AB-' | 'AB+'
export type BloodComponent = 'whole_blood' | 'packed_cells' | 'platelets' | 'plasma'
export type MedicineForm = 'tablet' | 'capsule' | 'syrup' | 'injection' | 'inhaler' | 'drops' | 'cream' | 'other'
export type HamdardVoice = 'marin' | 'cedar' | 'alloy' | 'ash' | 'ballad' | 'coral' | 'echo' | 'sage' | 'shimmer' | 'verse'
export type DemoKey = 'citizen' | 'rescue1122' | 'fire' | 'police' | 'hospital' | 'bloodbank' | 'pharmacy' | 'ngo' | 'command'
export type EmergencyKey = 'rescue' | 'police' | 'fire' | 'ambulance'
export type TraceAgent = 'hamdard' | 'orchestrator' | 'intake' | 'verification' | 'dispatch' | 'vision' | 'guardian' | 'qatra' | 'milgayi' | 'care_coordinator' | 'command_advisor' | 'system'
export type TraceStatus = 'ok' | 'fallback' | 'error' | 'skipped' | 'cached'
export type ApiErrorCode = 'ai_quota' | 'ai_unavailable' | 'realtime_unavailable' | 'needs_confirmation' | 'unauthorized' | 'forbidden'
  | 'bad_request' | 'not_found' | 'conflict' | 'rate_limited' | 'not_implemented' | 'internal'
export interface ApiErrorBody { error: string; code: ApiErrorCode | string; message_en?: string; message_ur?: string }

// ---------- location context sent with every Hamdard / report call
export interface ClientContext {
  lat: number | null; lng: number | null; accuracy_m: number | null   // the REPORT point (demo pin in islamabad mode)
  location_source: LocationSource | null
  location_mode: LocationMode
  gps_lat: number | null; gps_lng: number | null                       // raw GPS (only meaningful in my_location)
  ui_language: Lang
}

// ---------- attributes
export interface AttributeInput {
  key: string; value: string; source: AttributeSource
  unit?: string | null; label_en?: string | null; label_ur?: string | null; value_ur?: string | null
  value_num?: number | null; confidence?: number | null
}
export interface AttrView {
  key: string; label_en: string; label_ur: string; value: string; value_ur: string | null
  value_num: number | null; value_ts: string | null; unit: string | null; source: AttributeSource
  confidence: number; icon: string; severity: 'info' | 'warn' | 'danger'; is_new_info: boolean; created_at: string | null
}
export interface ReportAttributeRow extends AttrView {
  id: string; report_id: string; cluster_id: string | null; derived_from: string | null; created_by: string | null; created_at: string
}
export interface QuickReplyChip { key: string; value: string; label_en: string; label_ur: string; icon?: string }
export interface SlotSpec {
  key: string; label_en: string; label_ur: string; required: boolean
  question_ur: string; question_en: string; question_roman: string; quick_replies: QuickReplyChip[]
}

// ---------- action transparency
export type ActionKind = 'unit_alerted' | 'hospital_informed' | 'donors_standby' | 'pharmacies_notified' | 'ngo_alerted'
  | 'police_alerted' | 'queued_offline' | 'unconfirmed' | 'no_responder'
export type ActionStatus = 'pending' | 'alerted' | 'acknowledged' | 'en_route' | 'on_scene' | 'resolved' | 'declined' | 'escalated'
export interface ActionCard {
  id: string                       // assignment id, or '<kind>:<ref>'
  kind: ActionKind; org_id: string | null; org_type: OrgType | null
  title_en: string; title_ur: string           // 'Rescue 1122 — alerted'
  detail_en: string | null; detail_ur: string | null   // '7 min away'
  eta_min: number | null; status: ActionStatus; is_demo: boolean; unconfirmed: boolean; updated_at: string
}

// ---------- trace
export interface AgentTraceRow {
  id: string; cluster_id: string | null; report_id: string | null; conversation_id: string | null
  sos_session_id: string | null; blood_request_id: string | null; medicine_request_id: string | null
  agent: TraceAgent; step: string; input_summary: string | null; output_summary: string | null; reason: string | null
  latency_ms: number | null; model: string | null; status: TraceStatus; public: boolean
  data: Record<string, unknown> | null; created_at: string
}

// ---------- conversations
export interface ConversationTurn {
  id: string; role: 'user' | 'hamdard' | 'tool' | 'system'; text: string; lang?: SpokenLang; at: string
  audio_path?: string; tool?: { name: ToolName; call_id: string; ok: boolean }
}

// ---------- Hamdard tools (§5.3)
export type ToolName = 'start_report' | 'set_attribute' | 'geocode_place' | 'confirm_location' | 'submit_report'
  | 'trigger_sos' | 'request_blood' | 'find_medicine' | 'get_report_status'
export interface ToolCallRequest {
  conversation_id: string; call_id: string; name: ToolName; arguments: Record<string, unknown>
  context: ClientContext
  client_result?: Record<string, unknown>      // confirm_location / trigger_sos: what the client already did
}
export interface ToolCallResponse {
  call_id: string; ok: boolean
  output: Record<string, unknown>              // JSON.stringify(output) is sent to the model as function_call_output
  ui: ToolUi[]; error?: ApiErrorBody
}
export type LocationConfirmReason = 'confirm_geocode' | 'gps_conflict' | 'no_location'
export type ToolUi =
  | { type: 'location_confirm'; call_id: string; lat: number; lng: number; label: string; reason: LocationConfirmReason; alt: { lat: number; lng: number; label: string } | null }
  | { type: 'attributes'; report_id: string | null; attributes: AttrView[] }
  | { type: 'confirm_summary'; category: PlaybookKey; summary_ur: string; summary_en: string }
  | { type: 'action_cards'; report_id: string | null; cluster_id: string | null; cards: ActionCard[] }
  | { type: 'blood_request'; request_id: string; status: string }
  | { type: 'medicine_request'; request_id: string }
  | { type: 'sos_started'; session_id: string; track_url: string | null }
  | { type: 'emergency_calls'; numbers: EmergencyKey[] }
  | { type: 'silent_mode'; on: boolean }
export type ClientAction =
  | { type: 'trigger_sos'; call_id: string; silent: boolean; reason: string }
  | { type: 'confirm_location'; call_id: string; lat: number; lng: number; label: string; reason: LocationConfirmReason; alt: { lat: number; lng: number; label: string } | null }
  | { type: 'silent_mode'; on: boolean }
  | { type: 'open'; path: string }             // app-relative, e.g. '/qatra/<id>'

// ---------- realtime-session
export interface RealtimeSessionRequest {
  conversation_id?: string | null; ui_language: Lang; voice?: HamdardVoice | null
  context: ClientContext; category_hint?: PlaybookKey | null; resume_report_id?: string | null
}
export interface RealtimeSessionResponse {
  conversation_id: string; client_secret: string; expires_at: number   // unix seconds
  model: string                    // informational; the browser never hard-codes it
  voice: HamdardVoice; calls_url: string                              // 'https://api.openai.com/v1/realtime/calls'
  tool_names: ToolName[]
}

// ---------- hamdard (turn / text / follow-up)
export interface HamdardTurnRequest {
  action: 'turn'; conversation_id: string; mode: 'turn' | 'text'; ui_language: Lang; context: ClientContext
  text?: string; audio_path?: string; image_paths?: string[]; quick_reply?: { key: string; value: string }
  category_hint?: PlaybookKey | null
  client_tool_results?: { call_id: string; name: ToolName; output: Record<string, unknown> }[]
}
export interface HamdardFollowupRequest {        // after a direct (non-conversation) submit: ask missing slots
  action: 'followup'; report_id: string; conversation_id?: string | null; ui_language: Lang; context: ClientContext
  text?: string; audio_path?: string; quick_reply?: { key: string; value: string }
}
export interface HamdardStatusRequest { action: 'status'; report_id: string }
export interface HamdardAppendRequest { action: 'append'; conversation_id: string; turns: ConversationTurn[] }
export interface HamdardEndRequest { action: 'end'; conversation_id: string; reason: 'user' | 'submitted' | 'fallback' | 'error' }
export type HamdardRequest = HamdardTurnRequest | HamdardFollowupRequest | HamdardStatusRequest | HamdardAppendRequest | HamdardEndRequest
export interface HamdardTurnResponse {
  conversation_id: string
  transcript?: string; no_speech?: boolean
  reply: { text: string; lang: SpokenLang; text_ur: string; text_en: string }
  reply_audio_url?: string                     // turn mode only
  quick_replies: QuickReplyChip[]
  intent: IntentKind; category: PlaybookKey | null
  questions_asked: number                      // 0..3
  missing_slots: SlotSpec[]
  draft_attributes: AttrView[]
  stage: 'collecting' | 'confirming' | 'submitted' | 'dispatched' | 'done'
  ui: ToolUi[]; client_actions: ClientAction[]
  report_id: string | null; cluster_id: string | null
  silent: boolean                              // safe_to_talk = no → text only
}
export interface ReportStatusView {
  report_id: string; cluster_id: string | null; status: ReportStatus; category: Category; urgency: Urgency
  title_en: string | null; title_ur: string | null; actions: ActionCard[]; attributes: AttrView[]
  last_update_en: string; last_update_ur: string; updated_at: string
}

// ---------- process-report additions (merged into ProcessReportRequest / ProcessReportResponse in types.ts)
export interface ProcessReportRequestExtras {
  channel?: ReportChannel; captured_at?: string; location_mode?: LocationMode
  conversation_id?: string; attributes?: AttributeInput[]          // existing location_source widens to LocationSource
  urgency_hint?: Urgency; user_urgency?: 'emergency' | 'urgent' | 'can_wait'
}
export interface ProcessReportResponseExtras {
  actions: ActionCard[]; attributes: AttrView[]
  followup: { needed: boolean; missing_slots: SlotSpec[] }
  dispatched_first: boolean; enrichment: 'pending' | 'done' | 'failed'
  ai_degraded: 'quota' | 'timeout' | 'error' | null; pipeline_ms: number
}

// ---------- assignment-action
export type AssignmentActionRequest =
  | { action: 'claim' | 'start' | 'resolve' | 'ack'; assignment_id: string; note?: string }
  | { action: 'decline'; assignment_id: string; reason: 'busy' | 'too_far' | 'no_capability' | 'duplicate' | 'other'; note?: string }
  | { action: 'add_info'; assignment_id: string; key: string; value: string; label_en?: string; label_ur?: string }
  | { action: 'tick' }
export interface AssignmentActionResult {
  assignment_id?: string; status?: AssignmentStatus; acknowledged_at?: string | null; declined_at?: string | null
  escalated: { cluster_id: string; from_org_id: string; to_org_id: string | null; level: number }[]
}

// ---------- demo-login / phone-session
export interface DemoLoginRequest { key: DemoKey; device_id: string }          // device_id: random, localStorage 'pukaar.device'
export interface DemoLoginResponse { token_hash: string; type: 'magiclink'; email: string; role: Role; home: string; display_name: string }
export type PhoneSessionRequest =
  | { action: 'start'; phone: string }
  | { action: 'verify'; challenge_id: string; code: string; display_name?: string; merge_anonymous?: boolean }
export type PhoneSessionResponse =
  | { action: 'start'; challenge_id: string; phone_e164: string; code: string; expires_in_s: number }   // code is mock, auto-pasted
  | { action: 'verify'; token_hash: string; type: 'magiclink'; user_id: string; is_new: boolean; merged: number }

// ---------- demo-responders
export interface DemoRespondersRequest { lat: number; lng: number; radius_m?: number }
export interface DemoRespondersResponse {
  created: number; existing: number; covered_types: OrgType[]
  units: { org_id: string; name: string; org_type: OrgType; lat: number; lng: number; source: 'overpass' | 'offset' | 'existing'; expires_at: string | null }[]
}

// ---------- sos additions (existing SosRequest union gains these)
export type SosTriggerV2 = 'button' | 'hold' | 'shake' | 'shortcut' | 'triple_tap' | 'guardian' | 'hamdard' | 'volume'
export type SosExtraRequest =
  | { action: 'panic'; session_id: string; trigger: SosTriggerV2; silent: boolean; lat?: number; lng?: number; accuracy_m?: number
      reason?: string; transcript?: string; location_mode?: LocationMode }
  | { action: 'cancel_pending'; session_id: string }
  | { action: 'track_link'; session_id: string }
  | { action: 'tick' }
export interface SosPendingAlert { alert_at: string; reason_en: string; reason_ur: string }
export interface SosExtraResponse { pending_alert?: SosPendingAlert | null; track_url?: string | null; token?: string; expires_at?: string }

// ---------- qatra
export interface QatraCreateInput {
  source: 'voice' | 'whatsapp_forward' | 'form' | 'hamdard' | 'care_coordinator'; client_id: string
  raw_text?: string; audio_path?: string; blood_group?: BloodGroup; units?: number; component?: BloodComponent
  hospital_name?: string; hospital_org_id?: string; needed_by_text?: string; needed_by?: string; contact_phone?: string
  lat?: number; lng?: number; conversation_id?: string; related_cluster_id?: string
}
export interface BloodRequestView {
  id: string; blood_group: BloodGroup; component: BloodComponent; units: number; units_fulfilled: number
  hospital_name: string | null; hospital_org_id: string | null; lat: number; lng: number; needed_by: string | null
  status: 'held' | 'open' | 'matching' | 'donor_en_route' | 'fulfilled' | 'cancelled' | 'expired'
  fraud_flags: string[]; held_reason: string | null; duplicate_count: number; is_mine: boolean
  contact_phone_masked: string | null; is_demo: boolean; created_at: string; updated_at: string
}
export interface DonorResponseView {
  id: string; request_id: string; status: 'notified' | 'accepted' | 'declined' | 'en_route' | 'arrived' | 'donated' | 'released' | 'cancelled'
  donor_label: string                          // 'Donor O- #3' — never a name or phone
  blood_group: BloodGroup; eta_min: number | null; lat: number | null; lng: number | null; updated_at: string
}
export interface QatraCreateResult {
  request: BloodRequestView; merged_into: string | null; held: boolean; fraud_flags: string[]
  missing: string[]; compatible_donor_groups: BloodGroup[]; donors_notified: number; actions: ActionCard[]
}
export type QatraRequest =
  | ({ action: 'create' } & QatraCreateInput)
  | { action: 'parse'; raw_text: string }
  | { action: 'get'; request_id: string }
  | { action: 'list_mine' }
  | { action: 'cancel'; request_id: string }
  | { action: 'verify'; request_id: string; approve: boolean; note?: string }
  | { action: 'notify_next_batch'; request_id: string }
  | { action: 'respond'; request_id: string; response: 'accept' | 'decline' }
  | { action: 'donor_location'; request_id: string; lat: number; lng: number }
  | { action: 'arrived'; request_id: string }
  | { action: 'confirm_donation'; request_id: string; donor_response_id: string; units?: number }
  | { action: 'register_donor'; blood_group: BloodGroup; last_donation_at?: string | null; available?: boolean; lat?: number; lng?: number }
  | { action: 'hospital_queue' }
export interface QatraResponse {
  request?: BloodRequestView; requests?: BloodRequestView[]; responses?: DonorResponseView[]
  parsed?: Partial<QatraCreateInput> & { fraud_flags: string[]; missing: string[] }
  create?: QatraCreateResult; donor?: { blood_group: BloodGroup; eligible: boolean; next_eligible_at: string | null; available: boolean } | null
  donors_notified?: number; actions?: ActionCard[]
}

// ---------- milgayi
export interface CatalogItem { id: string; brand: string; salt: string; strength: string | null; form: MedicineForm; pack: string | null; typical_price_rs: number | null }
export interface MilGayiCreateInput {
  source: 'voice' | 'prescription_photo' | 'text' | 'hamdard'; client_id: string
  raw_text?: string; audio_path?: string; image_path?: string; medicine_name?: string; strength?: string
  form?: MedicineForm; quantity?: number; alternatives_ok?: boolean; lat?: number; lng?: number; conversation_id?: string
}
export interface MedicineRequestView {
  id: string; medicine_name: string; strength: string | null; form: string | null; quantity: number | null
  matched: CatalogItem | null; alternatives_ok: boolean; lat: number; lng: number; radius_m: number
  status: 'open' | 'widened' | 'reserved' | 'fulfilled' | 'no_stock' | 'cancelled' | 'expired'
  is_mine: boolean; requester_label: string; created_at: string; updated_at: string
}
export interface PharmacyReplyView {
  id: string; org_id: string; org_name: string; lat: number; lng: number; distance_m: number | null
  status: 'pending' | 'available' | 'unavailable' | 'alternative'; price_rs: number | null
  alternative: CatalogItem | null; alt_text: string | null; replied_at: string | null
}
export interface ReservationView { id: string; request_id: string; reply_id: string; org_name: string; status: 'held' | 'picked_up' | 'expired' | 'cancelled'; held_until: string }
export interface MilGayiCreateResult { request: MedicineRequestView; matched: CatalogItem | null; pharmacies_notified: number; radius_m: number; actions: ActionCard[] }
export type MilGayiRequest =
  | ({ action: 'create' } & MilGayiCreateInput)
  | { action: 'match'; query: string }
  | { action: 'get'; request_id: string }
  | { action: 'list_mine' }
  | { action: 'reply'; request_id: string; org_id: string; status: 'available' | 'unavailable' | 'alternative'; price_rs?: number; alt_catalog_id?: string; alt_text?: string }
  | { action: 'reserve'; request_id: string; reply_id: string }
  | { action: 'cancel_reservation'; reservation_id: string }
  | { action: 'pickup'; reservation_id: string }
  | { action: 'widen'; request_id: string }
  | { action: 'alternatives'; request_id: string }
  | { action: 'pharmacy_queue'; org_ids?: string[] }
export interface MilGayiResponse {
  request?: MedicineRequestView; requests?: MedicineRequestView[]; replies?: PharmacyReplyView[]
  matches?: CatalogItem[]; alternatives?: { items: CatalogItem[]; disclaimer_en: string; disclaimer_ur: string }
  reservation?: ReservationView; queue?: (MedicineRequestView & { my_reply: PharmacyReplyView | null; distance_m: number })[]
  create?: MilGayiCreateResult
}
```

### 4.4 Type changes in `types.ts` (F0; server and client)

- `ProcessReportRequest` gains all `ProcessReportRequestExtras` fields (optional); `location_source` widens to `LocationSource`. `ProcessReportResponse` gains all `ProcessReportResponseExtras` fields (optional on the client).
- `Profile` gains `location_mode: LocationMode | null`, `receives_all_demo_alerts: boolean`, `hamdard_voice: HamdardVoice`, `phone_verified_at: string | null`.
- `Organization` gains `capabilities: string[]`, `is_demo: boolean`, `expires_at: string | null`, `available: boolean`, `receives_all_demo_alerts: boolean`, `source: string`.
- `MyAssignment` row gains the appended `my_assignments` columns of §3.2.
- `Provider = 'openai'`.

### 4.5 Notifications and push (W4 owns `notify.ts` / `fcm.ts`; W10 owns `sw.ts`)

- `NotificationType` = `'new_assignment' | 'status_change' | 'nearby_alert' | 'food_alert' | 'verified' | 'sos_alert' | 'sos_logged' | 'new_info' | 'escalation' | 'blood_request' | 'blood_update' | 'donor_request' | 'medicine_request' | 'medicine_reply' | 'reservation' | 'hamdard_followup'`.
- `notifications.data` keys: `path` (app-relative, e.g. `/pin/<id>`, `/qatra/<id>`), `report_id`, `cluster_id`, `assignment_id`, `blood_request_id`, `medicine_request_id`, `action_card` (ActionCard JSON), `urgency`, `alarm: '1'` (full-screen alarm + `requireInteraction` + long vibration), `silent: '1'` (no sound / vibration).
- `fcm_options.link = APP_URL + path` where `APP_URL` ends in `/app`. `sw.ts` adds `/app` when a path lacks it.
- Reporter status updates: every assignment state change (alerted, ack, start, resolve, decline, escalate) inserts a `status_change` notification for the cluster's reporters with `data.action_card`.
- Disguise: the page posts `{type: 'PUKAAR_DISGUISE', on: boolean}` to the service worker; while on, the SW shows every notification with `silent: true` and no vibration.

### 4.6 Env var names

- Server (Supabase secrets): `OPENAI_API_KEY` (existing), `FIREBASE_SERVICE_ACCOUNT_JSON` (existing), `APP_URL` (→ `https://pukaar.avezea.com/app`), `DEMO_BROADCAST` (default on), `OVERPASS_URL` (optional, default overpass-api.de), `NOMINATIM_USER_AGENT` (optional generic UA). Removed from code: `GOOGLE_GEOCODING_SERVER_KEY`; `GEMINI_API_KEY` unused (user may delete the secret).
- Client: `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_FIREBASE_*` (existing), `VITE_MAP_TILE_URL`, `VITE_MAP_TILE_ATTRIBUTION`. Removed: `VITE_GOOGLE_MAPS_API_KEY`, `VITE_GOOGLE_MAP_ID`.

---

## 5. Hamdard (agent layer)

### 5.1 Session lifecycle

1. Client (W3) builds `ClientContext` from `useLocationMode().clientContext(lang)`.
2. Pick mode: **realtime** by default; **turn** when `navigator.connection.effectiveType` is `slow-2g`/`2g`, `saveData` is on, the mint fails with any code except `ai_quota`, or WebRTC does not connect within 8 s; **text** when the user taps the keyboard, the mic is denied, or `silent` is on.
3. Realtime: `POST realtime-session` → `RealtimeSessionResponse` → WebRTC (§5.2) → tool calls → `hamdard-tools`. Transcript turns are sent with `hamdard {action:'append'}` every 5 turns and on hang-up (`end`); **while the conversation has no report yet, every completed user transcript is sent immediately** (one-turn `append`). Safety net (W4, code, no AI): on each appended user turn without a report, the server runs `keywordCategory()` + `isDispatchFirst()` and, when it says dispatch-first and the context has a point, calls `pipeline.dispatchFirst()` itself — so a critical report never waits for the Realtime model to choose a tool. The later `start_report` finds the same report (same idempotency key, §5.3).
4. Mid-session failure (data channel closed, `error` event with a fatal type, `response.done` status `failed` twice) → switch to turn mode with the **same** `conversation_id`; the server keeps all state.
5. `ai_quota` anywhere → stop AI modes, show `friendlyAiError()` (W5) and offer the direct report form + emergency call buttons (no AI needed).

### 5.2 Realtime session (server config, W4)

`POST https://api.openai.com/v1/realtime/client_secrets` with `Authorization: Bearer $OPENAI_API_KEY`, no `OpenAI-Beta` header, optional `OpenAI-Safety-Identifier: sha256(user_id)`. Body:

```json
{
  "expires_after": { "anchor": "created_at", "seconds": 60 },
  "session": {
    "type": "realtime",
    "model": "<MODEL_ROLES.realtime>",
    "instructions": "<persona.ts buildInstructions(ctx)>",
    "output_modalities": ["audio"],
    "reasoning": { "effort": "low" },
    "audio": {
      "input": {
        "transcription": { "model": "<MODEL_ROLES.transcribe>", "languages": ["ur","en"], "prompt": "<place names + script hint>" },
        "noise_reduction": { "type": "near_field" },
        "turn_detection": { "type": "semantic_vad", "eagerness": "auto" }
      },
      "output": { "voice": "<profile.hamdard_voice | request.voice | 'marin'>", "speed": 1.0 }
    },
    "tools": "<tools.ts REALTIME_TOOLS (9 function tools)>",
    "tool_choice": "auto",
    "truncation": { "type": "retention_ratio", "retention_ratio": 0.8 }
  }
}
```

- If the mint fails with 400/404 on the model, retry once with `MODEL_ROLES.realtime_mini`. Quota → 503 `ai_quota`. Other failure → 503 `realtime_unavailable` (client falls back to turn).
- Response to the browser with `Cache-Control: no-store`: `RealtimeSessionResponse` (`client_secret` = `value`, `expires_at`, `model` = effective model). The server also upserts the `conversations` row (`mode='realtime'`, `voice`, `model`, `realtime_session_id`).
- Browser (W3): `RTCPeerConnection`; `createDataChannel('oai-events')` **before** `createOffer()`; mic via `getUserMedia({audio:true})`; `POST calls_url` with `Authorization: Bearer <client_secret>`, `Content-Type: application/sdp`, body `offer.sdp`; apply the text answer; remote audio via `ontrack`; hang up with `pc.close()`.
- Status indicator mapping: listening = `input_audio_buffer.speech_started` until `committed`; thinking = `response.created` until `output_audio_buffer.started`; speaking = `output_audio_buffer.started` until `stopped`/`cleared`; idle otherwise.
- Transcript bubbles: user = `conversation.item.input_audio_transcription.delta/.completed` (match by `item_id`, may arrive out of order); Hamdard = `response.output_audio_transcript.delta/.done`.
- Tool result: `conversation.item.create {type:'function_call_output', call_id, output: JSON.stringify(output)}` then `response.create`.
- Status updates (from own `notifications` realtime, `type='status_change'`): `conversation.item.create` with a `system` message "Status update for the user: <title_en>. Tell them briefly in their language." then `response.create`.
- Silent mode: `session.update` with `output_modalities: ["text"]` and mute the remote audio element.

### 5.3 Tool contract (9 tools)

Every tool call goes `client → hamdard-tools` as `ToolCallRequest` and returns `ToolCallResponse`. Tools must answer within 1.5 s; heavy work continues in `background()`. **One report per conversation:** every report a conversation creates (dispatch-first from `start_report`, from the §5.1 safety net, from a turn, or `submit_report`) uses `clientId = 'conv:' + conversation_id`, so `dispatchFirst()` / `createReport()` (idempotent on `(userId, clientId)`) never create a second report; `submit_report` finalises it via `existingReportId`. A new incident in the same conversation starts a new conversation id. Schemas are JSON Schema objects in `_shared/hamdard/tools.ts`; all properties listed in `required`, nullable as `["type","null"]`.

| Tool | Arguments (JSON schema properties) | Executed by | Output to the model | Client renders |
|---|---|---|---|---|
| `start_report` | `category` enum(PlaybookKey + `unknown`), `summary` string (user's words, ≤ 30 words), `urgency_hint` enum(low, medium, high, critical, unknown), `language` enum(ur, en, roman) | server `executeTool` → conversation state; if `isDispatchFirst` and the context has a point → `pipeline.dispatchFirst()` now | `{draft_id, category, critical, dispatched, report_id, missing_slots:[{key, question}], next_question, say}`; for blood/medicine/sos: `{use_tool:'request_blood'\|'find_medicine'\|'trigger_sos'}` | `action_cards` when dispatched |
| `set_attribute` | `key` string (playbook key or new snake_case), `value` string (`unknown` for "pata nahi"), `unit` string\|null, `label_en` string\|null, `label_ur` string\|null, `confidence` number\|null | server: conversation slots (draft) or `writeAttributes` (report exists; `is_new_info` when already dispatched); re-checks `isDispatchFirst` and dispatches if it just became true | `{saved, key, display, derived:{key, value_ts, display_pk, countdown_min}\|null, missing_slots, next_question, questions_left, new_info_sent, dispatched}` | `attributes` chips (live countdown for `value_ts`) |
| `geocode_place` | `place_text` string (as said), `cleaned_query` string (Latin-script landmark only, no "ke paas"/"gate 2", e.g. "Faisal Mosque"), `note` string\|null | server `geocode()` (bias = demo pin / GPS; Islamabad viewbox in islamabad mode), cached | `{found, lat, lng, label, distance_from_gps_m, conflict, candidates:[{label, lat, lng}]}` (`conflict` = my_location and > 500 m from GPS) | nothing (the model must call `confirm_location` next) |
| `confirm_location` | `lat` number, `lng` number, `label` string, `reason` enum(confirm_geocode, gps_conflict, no_location) | **client first**: `LocationConfirmCard` (mini-map, draggable pin, "Haan, yahi jagah" / "Pin move karein"; Hamdard waits; 60 s timeout); then server persists (`client_result`), moves the report point if a report exists | `{confirmed, lat, lng, label, moved, timeout}` | `location_confirm` card |
| `submit_report` | `confirmed_by_user` boolean, `summary_ur` string, `summary_en` string | server: non-critical without `confirmed_by_user` → `ok:false, code needs_confirmation`; else `pipeline.createReport()` (finalises a dispatch-first report) | `{report_id, cluster_id, status, is_duplicate, actions:[{title, status, eta_min}], say_ur, say_en}` | `action_cards` + `attributes` |
| `trigger_sos` | `silent` boolean, `reason` string | **client first**: `triggerSosNow({trigger:'hamdard', silent, reason})` (W7); then server records (`client_result`) | `{sos_started, session_id, police_alerted, ask_safe_to_talk:true}` | `sos_started` + `emergency_calls` (+ `silent_mode` when silent) |
| `request_blood` | `blood_group` enum(8 groups + unknown), `units` integer\|null, `hospital` string\|null, `needed_by_text` string\|null, `component` enum\|null, `raw_text` string | server → `qatraCore.createBloodRequest()` | `{request_id, status, held, fraud_flags, missing, compatible_donor_groups, donors_notified}` | `blood_request` + `action_cards` |
| `find_medicine` | `medicine_name` string, `strength` string\|null, `quantity` integer\|null, `form` enum\|null, `alternatives_ok` boolean\|null | server → `milgayiCore.createMedicineRequest()` | `{request_id, matched:{brand, salt, strength}\|null, pharmacies_notified, radius_km}` | `medicine_request` + `action_cards` |
| `get_report_status` | `report_id` string\|null (null = this conversation's report, else the caller's latest) | server → `report_status_for` | `{status, actions, last_update}` | `action_cards` |

In **turn/text** mode the orchestrator calls the same `executeTool()` internally. Client-only steps come back as `client_actions`; the client sends their results in the next turn's `client_tool_results`.

### 5.4 Playbooks and slots (W4 `playbooks.ts`; W10 mirrors labels in `cat`)

Keys are standard. Values: numbers as digits (`value_num` set), yes/no as `yes`/`no`, unknown as `unknown` ("pata nahi" counts as answered). `location` is filled by a confirmed point, GPS or the demo pin, never asked if present. Any other useful fact is saved as a custom key.

| Playbook | Required slots (asked, in order) | Extras (saved if heard, never asked) | Dispatch-first |
|---|---|---|---|
| `food` | `food_type`, `servings` (persons), `safe_for`, `pickup_window` (see food rule below), `location` | `needs_refrigeration`, `veg` (veg/non_veg), `packaging`, `contact_preference` | no |
| `fire` | `location`, `people_trapped` (persons or yes/no), `spreading` | `building_type`, `floor`, `gas_cylinders` | yes |
| `accident` | `location`, `injured_count` (persons), `conscious`, `heavy_bleeding` | `vehicles_count`, `road_blocked` | yes |
| `hazard` | `hazard_type`, `location` | `risk_children`, `risk_traffic` | no |
| `safety` (crime/harassment) | `happening_now`, `location`, `safe_to_talk` | `weapon`, `suspect_present` | yes unless `happening_now = no` |
| `water` | `issue_type`, `location` | `households_affected` (households), `since_when` | no |
| `health` | `what_happening`, `people_affected` (persons), `location` | `symptoms_pattern`, `conscious`, `breathing`, `heavy_bleeding` | if `conscious = no` or `breathing = no` or `heavy_bleeding = yes` |
| `flood` | `location`, `water_depth`, `people_stranded` | `houses_flooded`, `water_rising` | if `people_stranded` ≠ no/0 |
| `blood` (Qatra) | `blood_group`, `units` (units), `hospital`, `needed_by` | `component`, `contact` | n/a (own module) |
| `medicine` (Mil Gayi) | `medicine_name`, `strength`, `quantity` (packs) | `form`, `alternatives_ok`, `prescription_photo` | n/a |
| `sos` | none before dispatch | after dispatch ask `safe_to_talk` ("Kya aap mehfooz tareeqay se baat kar sakte hain?") | always |
| `other` | `location` | — | no |

**Derived attributes** (computed on the server by `writeAttributes` with `_shared/time.ts`; `value_ts` UTC, `value` = PKT clock label, `derived_from` = source row):

| From | Derived key | Rule |
|---|---|---|
| `safe_for` ("6 ghante", "raat 10 baje tak") | `safe_until` | `parseSafeFor(text, baseMs)`; base = `min(now, captured_at)`; also sets `reports.safe_until` |
| `pickup_window` | `pickup_until` | `parseSafeFor` on the end of the window; when no pickup time was said, `pickup_until = safe_until` (derived from `safe_until`, confidence 0.6) |
| `needed_by` (blood) | `needed_by_at` | `parseSafeFor` |
| `servings` | — | mirrors into `reports.food_servings` |

**Slot-filling rules (code, not AI):** at most 3 follow-up questions per report, one at a time, short, only for missing required slots in table order; skip slots already known; never re-ask an `unknown`. Non-critical: after the last question (or 3 asked) confirm once ("To main yeh report kar raha hoon: … Theek hai?") then submit. Critical: dispatch first, then keep asking; every answer goes to `report_attributes` with `is_new_info = true` and the dashboards flash "New info: 2 people trapped". `safe_to_talk = no` → silent mode (text only) for the rest of the session.

The following rules make the §12 demo flows come out exactly (they are part of the slot code, W4 `slots.ts`):

- **Food: one time question.** `safe_for` is asked as "Kab tak theek rahega?" (ur «یہ کب تک ٹھیک رہے گا؟», en "How long will it stay fresh?"). `pickup_window` is **not asked separately**: when `safe_for` is known and no pickup time was said, the server writes `pickup_until = safe_until` (derived row, `confidence 0.6`, chip "Pick up by 03:00"). A stated pickup time ("raat 11 baje tak utha lein") fills `pickup_window` and wins. So the voice demo asks only "Kitne logon ka hoga?" → "Kab tak theek rahega?", and a photo-only food report (food type + servings from vision) asks only the time question. `food_type` is filled from the first sentence when it names food at all ("khana" → "cooked food"); it is asked only when the category came from a tile with no description.
- **Location card before submit (non-critical).** When the required slots are done (or 3 asked) and the location was not confirmed in this conversation, Hamdard calls `confirm_location` with the current report point (demo pin / GPS / geocoded place) and its `reverseGeocode()` label (reason `confirm_geocode`), and speaks the confirm-once summary with it: "To main yeh report kar raha hoon: 80 logon ka khana, 6 ghante tak theek, I-8 Markaz. Theek hai?". One "Haan, yahi jagah" confirms both place and summary → `submit_report { confirmed_by_user: true }`. "Pin move karein" → the moved point is used and the summary is not repeated. The card is not one of the 3 questions.
- **Critical: extras after required slots.** After dispatch, when every required slot is known, Hamdard keeps asking the playbook's **extras** in table order (accident: `vehicles_count` "Kitni gaariyan hain?", `road_blocked`; fire: `gas_cylinders`, `building_type`, `floor`; safety: `weapon`, `suspect_present`; health: `conscious`, `breathing`, `heavy_bleeding`; flood: `water_rising`) within the same 3-question cap, each answer `is_new_info = true`. A spoken place in a critical report is geocoded; the report point moves to it at once (best guess) and the `confirm_location` card refines it afterwards.
- One utterance can fill several slots ("2 log behosh, khoon beh raha hai" → `injured_count 2`, `conscious no`, `heavy_bleeding yes`); slots filled that way are never asked.

### 5.5 Persona (`persona.ts`, W4)

- Name: Hamdard, "Pukaar ka Hamdard". Warm, calm, respectful, like a trusted elder brother or sister. Never slangy, never robotic. Short sentences (≤ 15 words). Always "aap".
- Language: Urdu by default (Pakistani Urdu, not Hindi vocabulary). Switch to English only after a clear full English sentence; single borrowed words ("accident", "ambulance", "report") never trigger a switch. Spoken Roman Urdu is Urdu. In text chat, reply in the script the user typed (Roman Urdu → Roman Urdu). Keep one language per reply, including tool preambles.
- Emergencies: calmer and more direct. On the first emergency signal (fire, accident, someone unconscious or bleeding, crime happening now, "bachao") call `start_report` **before** asking anything; first sentence acknowledges and says help is being alerted, and "help is on the way" / unit names / ETAs only after a tool output says `dispatched`; then one question at a time.
- Rules: never invent facts, units or ETAs (only what tools return); say "AI-assessed" facts as estimates; never ask for CNIC, bank or card data; never promise government action (demo responders).
- Pronunciation list: I-8, G-9, F-7, Blue Area, Faisal Masjid, PIMS, Rescue 1122, 15, 16, 115; phone numbers digit by digit.
- Unclear audio: respond only to clear audio; ask to repeat once; never call tools on unclear input.
- Instructions also include: current PKT time (`pkNow()`), location mode ("Islamabad demo mode: the report point is the demo pin at <label>"), the user's first name if known, the category hint, and the tool rules of §5.3–5.4.

### 5.6 Orchestrator and specialist agents (W4)

`ConversationState` (in `conversations.state`): `{ intent, category, urgency, language, slots: Record<key, AttributeInput>, asked: string[], location: {lat, lng, label, source} | null, report_id, cluster_id, dispatched: boolean, silent: boolean, stage }`.

Per `hamdard {action:'turn'}`:

1. Auth; upsert the conversation (idempotent on id).
2. Voice → transcribe (`MODELS.stt`, `languages:['ur','en']`, place-name prompt); no-speech guard (no AI call).
3. In parallel: `keywordCategory(text)` (W5, instant) and **Intake & Triage** (`MODELS.fast`, effort none, strict JSON: `{intent, category, urgency, language, slots:[{key, value, unit, confidence}], place_text, cleaned_place_query, safe_to_talk, is_spam, confirms: 'yes'|'no'|null}`).
4. As soon as either gives a dispatch-first category and the context has a point → `pipeline.dispatchFirst()`; do not wait for steps 5–6.
5. In parallel: `geocode()` when a place was mentioned; `writeAttributes` / slot merge.
6. Slot logic (§5.4) → next question from playbook templates in the user's language, or confirm stage, or submit.
7. Free-form reply (intent `smalltalk`/`unclear`/a question) → **conversation model** (`MODELS.conversation`, effort low, ≤ 2 sentences, persona).
8. Turn mode → `ttsUrlSafe(reply)`.
9. Persist state + transcript; `trace()` each step.

**Verification agent** (`agents/verification.ts`): the matching logic moved out of `process-report` — same category, 300 m, 6 h, embedding ≥ 0.85 attach, gray zone [0.72, 0.85) → `sameIncident` LLM; returns confidence + bilingual reason; `scoreCluster` wraps `verifyCluster`. Never moves a report that has already been dispatched; sets `clusters.possible_duplicate_of` instead.

**Dispatch agent** (`agents/dispatch.ts`): `find_responders_v2` (fallback to `find_responders` if the RPC is missing, error `PGRST202`) → order by §8.2 type preference, then distance → at most `ROUTE_MAX_ORGS` (3), one per org type first; if none in `my_location` mode → `ensure_offset_demo_units` then retry once; writes `assignments.reason_en/ur`, `eta_s` (straight-line × 1.4 at 30 km/h in Phase 1), `score`; traces candidates in `data`; returns `ActionCard[]`.

### 5.7 `agent_trace` step vocabulary

| Agent | Steps |
|---|---|
| `orchestrator` | `turn`, `route_intent`, `mode_fallback` |
| `intake` | `classify`, `extract_slots`, `ask`, `confirm`, `language` |
| `vision` | `classify_photo` |
| `verification` | `match_candidates`, `gray_zone`, `cluster_attach`, `cluster_new`, `score`, `possible_duplicate` |
| `dispatch` | `dispatch_first`, `pick_units`, `alert_sent`, `demo_broadcast`, `no_unit`, `demo_units_created`, `ack`, `decline`, `escalate` |
| `guardian` | `vad_skip`, `threat_check`, `pending_alert`, `auto_sos`, `cancelled` |
| `qatra` | `parse`, `merge_duplicate`, `fraud_flag`, `hold`, `verify`, `notify_batch`, `donor_accept`, `donated`, `fulfilled` |
| `milgayi` | `match_catalog`, `read_prescription`, `broadcast`, `widen`, `reply`, `reserve`, `alternatives` |
| `system` | `quota`, `fallback`, `offline_replay`, `keyword_fallback` |

`public = true` for: `classify`, `classify_photo`, `cluster_attach`, `cluster_new`, `dispatch_first`, `pick_units`, `alert_sent`, `escalate`, `notify_batch`, `broadcast`. Dispatch `data` = `{candidates:[{org_id, name, org_type, distance_m, eta_s, score, chosen, why_en, why_ur}]}`.

### 5.8 Action cards

Built by `actionCardsFor(clusterId)` from assignments: no ack → `alerted`; `acknowledged_at` or `claimed` → `acknowledged`; `in_progress` → `en_route`; `resolved` → `resolved`; `declined_at` → `declined`; `escalated_at` without ack → `escalated`. Titles: "<org name> — alerted, 7 min away". Dispatch-first clusters set `unconfirmed = true` ("Unconfirmed — routed early"). Hospital informed / donors on standby / pharmacies notified cards come from W8/W9 results.

---

## 6. Frontend

### 6.1 Routes

**Website router** (no basename; `src/App.tsx`, integrator):

| Path | Component | Owner |
|---|---|---|
| `/` | `pages/Website.tsx` | W10 |
| `/track/:token` | `pages/TrackPage.tsx` (public, no auth) | W7 |
| `/map`, `/report`, `/pin/*`, `/me`, `/dashboard`, `/admin`, `/sos`, `/login`, `/onboarding`, `/org/*` | `LegacyRedirect` → `location.replace('/app' + path + search)` | integrator |
| `*` | → `/` | integrator |

**App router** (`basename="/app"`; providers `I18nProvider` › `AuthProvider` › `LocationModeProvider`; `PwaLayer` and `LocationModeGate` inside):

| Path (under `/app`) | Component | Owner | Guard |
|---|---|---|---|
| `/` | `AppIndex` (no session → `/login`; else `homeFor(role)`) | integrator | — |
| `/home` | `HamdardHome` | W3 | `RequireAuth` (non-citizens → `homeFor`) |
| `/hamdard` | `HamdardPage` (`?mode=voice\|text&category=<PlaybookKey>&report=<id>`) | W3 | `RequireAuth anon` |
| `/map`, `/report`, `/pin/:id` | `MapPage` (+ `ReportSheet` W5, `PinSheet` W2) | W2 | `RequireAuth` |
| `/me` | `MePage` | W1 | `RequireAuth` |
| `/login` | `Login` | W1 | public |
| `/onboarding` | `Onboarding` | W1 | public |
| `/org/register` | `OrgRegister` | W1 | roles ngo, responder |
| `/org/pending` | `OrgPending` | W1 | roles ngo, responder |
| `/dashboard` | `Dashboard` (variant by org type) | W6 | roles ngo, responder, admin, command |
| `/command` | `Command` | W6 | roles command, admin |
| `/sos` | `SosPage` | W7 | `RequireAuth anon allowNoSession` (renders call buttons + SMS even with no session) |
| `/qatra` | `Qatra` | W8 | `RequireAuth anon` |
| `/qatra/:id` | `QatraRequest` (requester, donor `?as=donor`, hospital views) | W8 | `RequireAuth` |
| `/milgayi` | `MilGayi` | W9 | `RequireAuth anon` |
| `/milgayi/:id` | `MilGayiRequest` | W9 | `RequireAuth` |
| `/admin` | `Admin` (frozen) | — | role admin |
| `*` | → `/` | integrator | — |

`homeFor(role, orgs?)` (W1): citizen → `/home`; ngo/responder → `/dashboard` (no approved org → `/org/pending`, no org → `/org/register`); command → `/command`; admin → `/admin`. All in-app navigation uses router paths without `/app`; leaving the app router (website ↔ app) uses `window.location.assign`.

### 6.2 Mount points (F0 pre-wires; the host file's owner keeps the mount)

| Host file (owner) | Mounted component (owner) |
|---|---|
| `App.tsx` app router (integrator) | `LocationModeProvider`, `LocationModeGate` (W2) |
| `PwaLayer.tsx` (W10) | `SosTriggers` (W7, existing) |
| `AppHeader.tsx` (W1) | `Wordmark` (W10), `SwitchRoleMenu` (W1) |
| `MePage.tsx` (W1) | `HamdardSettings` (W3), `DonorCard` (W8), `SosPanel` (W7, existing), `LocationModeChip variant="settings"` (W2) |
| `MapPage.tsx` (W2) | `ReportSheet` (W5), `SosButton` (W7) |
| `PinSheet.tsx` (W2) | `AttrChips` (W5), `WhyThisButton compact` (W6) |
| `Dashboard.tsx` (W6) | `QatraHospitalPanel` (W8) for hospital/blood_bank orgs, `PharmacyDashboard` (W9) for pharmacy orgs, `AttrChips` (W5) |
| `Login.tsx` (W1) | `QuickAccessGrid variant="login"` (W1) |
| `Website.tsx` (W10) | `QuickAccessGrid variant="website"` (W1), `EmergencyCallButtons` (W7) |
| `HamdardPage.tsx` (W3) | `AttrChips` (W5), `EmergencyCallButtons` (W7), `WhyThisButton compact` (W6) |
| `ResultCard.tsx` (W5) | `ActionCards` (W3), `WhyThisButton compact` (W6) |

### 6.3 Shared client modules (frozen signatures; F0 stubs them)

| Module (owner) | Exports |
|---|---|
| `src/lib/contract.ts` (integrator) | §4.3 |
| `src/lib/api.ts` (integrator) | unchanged `callFunction`, `ApiError`, `api` |
| `src/lib/api/auth.ts` (W1) | `demoLogin(req: DemoLoginRequest): Promise<DemoLoginResponse>`, `phoneSession(req: PhoneSessionRequest): Promise<PhoneSessionResponse>` |
| `src/lib/api/location.ts` (W2) | `ensureDemoResponders(req: DemoRespondersRequest): Promise<DemoRespondersResponse>` |
| `src/lib/api/hamdard.ts` (W3) | `mintRealtime(req: RealtimeSessionRequest)`, `hamdard(req: HamdardRequest): Promise<HamdardTurnResponse \| ReportStatusView \| {ok: true}>`, `runTool(req: ToolCallRequest): Promise<ToolCallResponse>` |
| `src/lib/api/report.ts` (W5) | `submitReport(req: ProcessReportRequest, o?: {retries?: number}): Promise<ProcessReportResponse>` (same `client_id` on every retry; retry network/5xx only) |
| `src/lib/api/dashboard.ts` (W6) | `assignmentAction(req: AssignmentActionRequest): Promise<AssignmentActionResult>`, `setOrgAvailable(orgId: string, on: boolean): Promise<void>` |
| `src/lib/api/sos.ts` (W7) | `sosExtra(req: SosExtraRequest): Promise<SosResponse & SosExtraResponse>` |
| `src/lib/api/qatra.ts` (W8) | `qatra(req: QatraRequest): Promise<QatraResponse>` |
| `src/lib/api/milgayi.ts` (W9) | `milgayi(req: MilGayiRequest): Promise<MilGayiResponse>` |
| `src/hooks/useAuth.tsx` (W1) | existing context + `profileError: string \| null`, `retryProfile(): Promise<void>`, `upgradeGuest(email, password, role, name): Promise<void>`, `signUp(...)` returns `{needsConfirmation: boolean; userExists: boolean}`; exported functions `homeFor(role: Role \| null \| undefined, orgs?: Organization[]): string` and `isProfileOnboarded(p)` (unchanged) |
| `src/components/auth/RequireAuth.tsx` (W1) | `RequireAuth(p: {children: ReactNode; roles?: Role[]; anon?: boolean; allowNoSession?: boolean})` |
| `src/components/auth/QuickAccess.tsx` (W1) | `QuickAccessGrid(p: {variant: 'login'\|'website'\|'menu'; onDone?: (home: string) => void})`, `useQuickAccess(): {start(key: DemoKey): Promise<void>; pending: DemoKey \| null; error: string \| null}` |
| `src/components/auth/SwitchRoleMenu.tsx` (W1) | `SwitchRoleMenu()` (renders only when `profile.is_demo`) |
| `src/lib/phone.ts` (W1) | §8.4 |
| `src/hooks/useLocationMode.tsx` (W2) | `LocationModeProvider`, `useLocationMode(): LocationModeState`, `getReportPointNow(): Promise<ReportPoint>` (never waits > 4 s for GPS; falls back to the demo pin) |
| `src/components/location/` (W2) | `LocationModeGate()`, `LocationModeChip(p: {variant?: 'map'\|'settings'})`, `DemoReportPin()`, `DemoUnitsLayer()` |
| `src/hooks/useHamdardSession.ts` (W3) | `useHamdardSession(o: {mode?: ConversationMode; categoryHint?: PlaybookKey \| null; reportId?: string \| null}): {status: HamdardStatus; mode: ConversationMode; turns: ConversationTurn[]; partial: {user: string; hamdard: string}; ui: ToolUi[]; quickReplies: QuickReplyChip[]; silent: boolean; start(): Promise<void>; stop(): void; sendText(t: string): void; sendQuickReply(c: QuickReplyChip): void; switchMode(m: ConversationMode): void}`; `type HamdardStatus = 'connecting'\|'listening'\|'thinking'\|'speaking'\|'idle'\|'error'` |
| `src/components/hamdard/` (W3) | `HamdardSettings()`, `ActionCards(p: {cards: ActionCard[]; compact?: boolean})`, `LocationConfirmCard(p: {req: Extract<ToolUi,{type:'location_confirm'}>; onResult(r: {confirmed: boolean; lat: number; lng: number; label: string; moved: boolean; timeout: boolean}): void})` |
| `src/lib/time.ts` (W5) | §9 client part |
| `src/hooks/useCountdown.ts` (W5) | `useCountdown(iso: string \| null): {msLeft: number \| null; label: string; expired: boolean}` (1 s tick, PKT-safe) |
| `src/lib/aiErrors.ts` (W5) | `friendlyAiError(e: unknown, lang: Lang): {title: string; body: string; isQuota: boolean}`, `isAiQuota(e: unknown): boolean` |
| `src/components/attributes/` (W5) | `AttrChips(p: {attributes: AttrView[] \| AttributeMap \| null \| undefined; compact?: boolean; max?: number; highlightNewSince?: string \| null; className?: string})`, `SafeCountdown(p: {until: string; compact?: boolean})` |
| `src/hooks/useReportAttributes.ts` (W5) | `useReportAttributes(o: {reportId?: string \| null; clusterId?: string \| null}): {current: ReportAttributeRow[]; newInfo: ReportAttributeRow[]; loading: boolean}` (realtime on `report_attributes`) |
| `src/components/trace/` (W6) | `TraceDrawer(p: {clusterId?: string \| null; reportId?: string \| null; conversationId?: string \| null; open: boolean; onClose(): void; compact?: boolean})`, `WhyThisButton(p: {clusterId?: string \| null; reportId?: string \| null; compact?: boolean})` |
| `src/components/alarm/index.ts` (W6) | `chime(kind?: 'new' \| 'info'): void` (short tone; respects the dashboard sound toggle, `isDisguised()` and audio unlock; never throws), `useAlarmUnlocked(): boolean`, `IncomingAlarm(p: {open: boolean; title: string; body: string; urgency: Urgency; category?: PlaybookKey \| null; onAck(): void; onDecline?(): void})` (full-screen screen + looping siren + vibration). W8 `QatraHospitalPanel` and W9 `PharmacyDashboard` call `chime('new')` on a new request / donor arrival from their own realtime feeds; W6 rings `IncomingAlarm` for assignments. |
| `src/hooks/useAgentTrace.ts` (W6) | `useAgentTrace(o: {clusterId?; reportId?; conversationId?: string \| null; publicOnly?: boolean}): {steps: AgentTraceRow[]; loading: boolean}` |
| `src/lib/emergency.ts` (W7) | `EMERGENCY_NUMBERS: {key: EmergencyKey; number: string; label_en: string; label_ur: string}[]` (from `config.emergency`), `telHref(n: string)`, `smsHref(to: string, body: string)` (Android `?body=`, iOS `&body=`), `sosSmsBody(o: {lat: number; lng: number; trackUrl?: string \| null; lang: Lang}): string` (OSM link) |
| `src/components/sos/EmergencyCallButtons.tsx` (W7) | `EmergencyCallButtons(p: {compact?: boolean; keys?: EmergencyKey[]})` |
| `src/lib/sosDispatch.ts` (W7) | `triggerSosNow(o: {trigger: SosTriggerV2; silent: boolean; reason?: string; transcript?: string}): Promise<{session_id: string; alerted: boolean; routed: {org_name: string; org_type: string; distance_m: number}[]; track_url: string \| null; offline: boolean}>` (uses `getReportPointNow()`; offline → opens SMS fallback, `offline: true`) |
| `src/lib/disguise.ts` (W7) | `isDisguised(): boolean`, `onDisguiseChange(cb: (on: boolean) => void): () => void` — W3/W5/W6 must mute in-app sounds while on |
| `src/components/qatra/` (W8) | `QatraHospitalPanel(p: {orgs: Organization[]})`, `DonorCard()` |
| `src/lib/blood.ts` (W8) | §8.1 client mirror |
| `src/components/milgayi/` (W9) | `PharmacyDashboard(p: {orgs: Organization[]})` |
| `src/components/brand/` (W10) | `Wordmark(p: {size?: 'sm'\|'md'\|'lg'; withTagline?: boolean})`, `Logo(p: {size?: number})` |
| `src/lib/categories.ts` (W10) | `CATEGORY_META: Record<Category, CategoryMeta>` (adds `accident`), `MODULE_META: Record<'sos'\|'blood'\|'medicine'\|'hamdard'\|'command', CategoryMeta>`, `URGENCY_META` (unchanged keys) |

`LocationModeState`:

```ts
type ReportPoint = { lat: number; lng: number; source: 'demo_pin' | 'gps' | 'map'; accuracy_m: number | null; label: string | null }
interface LocationModeState {
  mode: LocationMode | null; ready: boolean
  reportPoint: ReportPoint | null                 // where a report made now is placed
  gps: { lat: number; lng: number; accuracy_m: number } | null
  demoPin: { lat: number; lng: number }           // default 33.6844, 73.0479, label "Demo location"
  setMode(m: LocationMode): Promise<void>         // localStorage 'pukaar.locmode' + profiles.location_mode
  setDemoPin(p: { lat: number; lng: number }): void
  refreshGps(): Promise<ReportPoint | null>
  clientContext(ui: Lang): ClientContext
}
```

Every report path (Hamdard, ReportSheet, SOS, Qatra, Mil Gayi) takes its point from `useLocationMode()` / `getReportPointNow()`, never from raw GPS.

### 6.4 UI primitives (`src/components/ui`, integrator; use, don't edit)

`Button`, `IconButton`, `Spinner`, `AiLabel`, `CategoryIcon`, `StatusBadge`, `UrgencyBadge`, `Sheet`, `EmptyState`, `useTimeAgo`. Leaflet: `BaseMap`, `FlyTo`, `InvalidateOnResize`, `ClusterLayer`, `LocationPicker`, icons (`pinIcon`, `dotIcon`, `userDotIcon`, `pickIcon`) from `src/components/leaflet` (W6 owns; exports frozen). Voice: `VoiceGuide`, `playPrompt`, `playUrl`, `stopVoice` (W10 owns player; exports frozen).

### 6.5 i18n namespaces

| Namespace | Owner | Load |
|---|---|---|
| `common` | W10 | startup (adds `appName` "Pukaar"/"پکار", `agentName`, `tagline`, `aiAssessed`) |
| `cat` (new) | W10 | startup — category + module names, tile labels, slot labels for every key of §5.4 (`cat.slot_<key>`) |
| `pwa` | W10 | startup |
| `map` | W2 | startup |
| `location` (new) | W2 | startup |
| `report` | W5 | startup |
| `sos` | W7 | startup |
| `alerts` | W6 | startup |
| `hamdard` (new) | W3 | startup |
| `auth`, `onboarding`, `quick` (new) | W1 | lazy |
| `dashboard`, `trace` (new), `command` (new) | W6 | lazy |
| `landing`, `website` (new) | W10 | lazy |
| `qatra` (new) | W8 | lazy |
| `milgayi` (new) | W9 | lazy |
| `admin` | frozen (W10 brand strings only) | lazy |

### 6.6 Design tokens (W10 in `src/index.css`; everyone uses the tokens, never raw hex)

| Token | Value | Use |
|---|---|---|
| `--color-bg` | `#FBF8F3` warm off-white | page background |
| `--color-card` | `#FFFFFF` | cards, sheets |
| `--color-ink` | `#1F2937` | text (never a background) |
| `--color-muted` | `#6B7280` | secondary text |
| `--color-brand-*` (50–900) | warm accent, 600 = `#D9622B` | the one accent |
| `--color-safe` | `#16A34A` | resolved / safe |
| `--color-danger` | `#DC2626` | emergencies only |
| `--shadow-card` | `0 1px 2px rgb(0 0 0 / .04), 0 4px 16px rgb(0 0 0 / .06)` | soft shadows |
| fonts | Inter (EN, self-hosted), Noto Nastaliq Urdu (UR, self-hosted, `line-height: 2`) | full RTL via `dir` |

Rules: no dark mode; no black, navy or dark-blue backgrounds (disguise screen excepted); base text 15–16 px on dashboards; tap targets ≥ 44 px; category colour/icon only from `CATEGORY_META`; motion ≤ 200 ms and disabled under `prefers-reduced-motion`.

### 6.7 Dependencies after F0

Existing `package.json` plus exactly these (already added to `package.json` on 2026-12-04): `react-resizable-panels` v4 (`^4.27.0` today; v4 API: `Group`/`Panel`/`Separator`, bare numbers = pixels, strings = percent, `useDefaultLayout`, no `PanelGroup`/`autoSaveId`), `@fontsource-variable/inter`, `@fontsource/noto-nastaliq-urdu`, `leaflet.heat` (Phase-2 hotspot layer only; its types target Leaflet 2 — do not import it in Phase 1). Integrator note: 4.27.0 is under two weeks old; pin `4.24.0` if anything misbehaves. No other new deps in Phase 1.

### 6.8 PWA, SW and config contract

- Manifest (integrator): `id: '/app/'`, `start_url: '/app/'`, `scope: '/app/'`, name "Pukaar — پکار", short name "Pukaar", shortcuts `/app/sos?trigger=shortcut`, `/app/hamdard?mode=voice`, `/app/map`. Theme colour = brand 600.
- Service worker (W10): `/sw.js`, scope `/`, registered only when `location.pathname` starts with `/app`; `FALLBACK_URL = '/app/home'`; `targetPath()` adds `/app`; navigation fallback serves the shell for `/app/*` and `/`; honours `data.alarm` / `data.silent` and the `PUKAAR_DISGUISE` message; tile caching follows `config.tiles.url`; Google Fonts caching removed.
- `vercel.json` (integrator): keep the catch-all rewrite; add non-permanent redirects for the legacy paths of §6.1 to `/app/:path*`; add `Permissions-Policy` `accelerometer=(self)` for shake.
- `src/config.ts` (integrator): `emergency: { rescue: '1122', police: '15', fire: '16', ambulance: '115' }`; `islamabad: { lat: 33.6844, lng: 73.0479, zoom: 12, farKm: 40 }`; `tiles.softFilter: true` when using default OSM tiles.
- New voice prompt IDs (F0 adds text, W10 records clips): `hamdardHello`, `progressUploading`, `progressUnderstanding`, `progressPin`, `progressAlerting`, `progressDone`, `quotaFriendly`, `sosCountdown`, `sosSent`, `safeToTalk`, `locationWhy`, `farFromIslamabad`. The `welcome` prompt changes to the Pukaar brand.

---

## 7. Model config (`supabase/functions/_shared/models.ts`, integrator)

```ts
export const OPENAI_BASE = 'https://api.openai.com/v1'
export const MODEL_ROLES = {
  realtime: 'gpt-realtime-2.1',            // speech-to-speech over WebRTC (GA)
  realtime_mini: 'gpt-realtime-2.1-mini',  // mint fallback only
  transcribe: 'gpt-transcribe',            // voice notes + Realtime input transcription, languages ['ur','en']
  transcribe_fallback: 'gpt-4o-transcribe',// single language 'ur'
  fast: 'gpt-6-luna',                      // classification / extraction / intake slots, effort 'none'
  fast_fallback: 'gpt-6.1-terra',
  reason: 'gpt-6.2-sol',                   // conversation reasoning (turn/text Hamdard, advisor), effort 'low' (rejects 'none')
  reason_fallback: 'gpt-6.1-terra',
  vision: 'gpt-6.1-terra',                 // food photo, prescription, claim check; detail 'auto'
  vision_fallback: 'gpt-6-luna',
  embedding: 'text-embedding-3-large',     // dimensions 1536; never mix models in one column
  embedding_dims: 1536,
  tts: 'gpt-4o-mini-tts-2025-12-15',       // turn-mode replies; Urdu instructions
  tts_fallback: 'tts-1',
  default_voice: 'marin',
  tts_fallback_voice: 'alloy',
} as const
export const REALTIME_VOICES = ['marin','cedar','alloy','ash','ballad','coral','echo','sage','shimmer','verse'] as const
export const REALTIME_TRANSCRIBE_LANGUAGES = ['ur','en'] as const
// task → {primary, fallback}; there is deliberately NO `reason` key here (old callers must fail to compile)
export const MODELS = {
  stt:          { primary: MODEL_ROLES.transcribe, fallback: MODEL_ROLES.transcribe_fallback },
  fast:         { primary: MODEL_ROLES.fast,       fallback: MODEL_ROLES.fast_fallback },
  extract:      { primary: MODEL_ROLES.fast,       fallback: MODEL_ROLES.fast_fallback },
  verify:       { primary: MODEL_ROLES.fast,       fallback: MODEL_ROLES.fast_fallback },   // was MODELS.reason
  conversation: { primary: MODEL_ROLES.reason,     fallback: MODEL_ROLES.reason_fallback },
  vision:       { primary: MODEL_ROLES.vision,     fallback: MODEL_ROLES.vision_fallback },
  digest:       { primary: MODEL_ROLES.fast,       fallback: MODEL_ROLES.fast_fallback },
  embed:        { primary: MODEL_ROLES.embedding,  fallback: MODEL_ROLES.embedding, dimensions: MODEL_ROLES.embedding_dims },
  tts:          { primary: MODEL_ROLES.tts,        fallback: MODEL_ROLES.tts_fallback, voice: MODEL_ROLES.default_voice, fallbackVoice: MODEL_ROLES.tts_fallback_voice },
  realtime:     { primary: MODEL_ROLES.realtime,   fallback: MODEL_ROLES.realtime_mini },
} as const
export const EFFORT = { fast: 'none', extract: 'low', verify: 'low', conversation: 'low', digest: 'low', vision: 'low', realtime: 'low' } as const
export const REASONING_EFFORT = 'low' as const   // legacy default used by openai.ts
```

7.1 **Browser:** never contains a model ID. The Realtime model reaches the client only as `RealtimeSessionResponse.model` (informational); `/v1/realtime/calls` takes the model from the secret.
7.2 **Responses API rules:** strict JSON schemas (every property in `required`, `additionalProperties: false`, nullable via type arrays); no `temperature`/`top_p`; read `output[].content[].type == 'output_text'`; check `refusal` and `status: 'incomplete'`.
7.3 **Quota mapping:** quota when `error.type === 'insufficient_quota'` or `error.code` ∈ {`insufficient_quota`, `billing_hard_limit_reached`, `credit_balance_exhausted`, `organization_spend_limit_exceeded`, `project_spend_limit_exceeded`, `api_key_spend_limit_exceeded`, `organization_usage_limit_exceeded`}. Quota is fatal (no retry, no fallback model) → `AiError('ai_quota')` → HTTP 503 `ai_quota` from conversational endpoints. Transient 429 (`rate_limit_exceeded`, `slow_down`) and 503 `server_is_overloaded` retry once honouring `Retry-After`.
7.4 Scripts (`scripts/gen-voice-prompts.mjs`, `scripts/seed.mjs`) copy the IDs from `MODEL_ROLES` with a "keep in sync" comment.

---

## 8. Safety-critical code (never AI)

### 8.1 Blood (`_shared/blood.ts` canonical, `src/lib/blood.ts` mirror, SQL `blood_compatible()` mirror; owner W8)

```ts
export const BLOOD_GROUPS: BloodGroup[] = ['O-','O+','A-','A+','B-','B+','AB-','AB+']
/** recipient → acceptable donor groups (exactly the spec table) */
export const COMPATIBLE_DONORS: Record<BloodGroup, BloodGroup[]> = {
  'O-': ['O-'],
  'O+': ['O+','O-'],
  'A-': ['A-','O-'],
  'A+': ['A+','A-','O+','O-'],
  'B-': ['B-','O-'],
  'B+': ['B+','B-','O+','O-'],
  'AB-': ['AB-','A-','B-','O-'],
  'AB+': ['O-','O+','A-','A+','B-','B+','AB-','AB+'],
}
export const DONATION_INTERVAL_DAYS = 90
export function canDonate(donor: BloodGroup, recipient: BloodGroup): boolean
export function compatibleDonorGroups(recipient: BloodGroup): BloodGroup[]
export function isEligible(lastDonationAt: string | null, nowMs?: number): { eligible: boolean; nextEligibleAt: string | null }  // ≥ 90 days
export type FraudFlag = 'money_request' | 'no_hospital' | 'phone_only' | 'urgency_pressure' | 'duplicate_forward'
export function fraudFlags(i: { rawText: string; hospital: string | null }): FraudFlag[]   // money_request or no_hospital ⇒ status 'held'
export function dedupeHash(i: { bloodGroup: BloodGroup; hospital: string | null; phone: string | null }): string
export const DONOR_BATCH_SIZE = 5
```

Flow (W8): create → parse (AI may extract fields from a WhatsApp forward, but compatibility, eligibility and fraud flags are code) → merge duplicates by `dedupe_hash` within 48 h (increment `duplicate_count`) → held if flagged, until a hospital/blood bank verifies → notify nearest eligible compatible donors in batches of 5 (demo requests also include compatible `is_demo` donors at any distance) → donor accepts → en route on the hospital map → hospital confirms donated → when `units_fulfilled ≥ units` status `fulfilled` and every other notified donor gets `blood_update` "fulfilled, thank you".

### 8.2 Dispatch rules (`_shared/dispatchRules.ts`, owner W4)

```ts
export const ACK_TIMEOUT_S: Record<Urgency, number> = { critical: 60, high: 60, medium: 300, low: 600 }
export const FOOD_ACK_TIMEOUT_S = 600
export const MAX_ESCALATION_LEVEL = 3
export const ROUTE_MAX_ORGS = 3
export const STRAIGHT_LINE_FACTOR = 1.4
export const URBAN_SPEED_MPS = 8.33
export const GPS_CONFLICT_M = 500
export const ORG_TYPE_PREFERENCE: Record<Category, OrgType[]> = {
  fire: ['fire','rescue_1122'], accident: ['rescue_1122','police','hospital'], health: ['rescue_1122','hospital','health_ngo'],
  safety: ['police'], flood: ['rescue_1122','water','shelter'], water: ['water'], food: ['food_bank','shelter','health_ngo'],
  hazard: ['rescue_1122','fire','police'], other: [],
}
export function isDispatchFirst(i: { category: PlaybookKey | 'unknown'; urgency?: Urgency | null; userUrgency?: string | null; attrs: Record<string, string> }): { dispatchFirst: boolean; reason: string }
//  sos → true · fire → true · accident → true · safety && attrs.happening_now !== 'no' → true
//  health && (conscious === 'no' || breathing === 'no' || heavy_bleeding === 'yes') → true
//  flood && people_stranded not in ('no','0','unknown') → true · urgency === 'critical' || userUrgency === 'emergency' → true · else false
export function isSufficientSignal(category: string | null, point: { lat: number; lng: number } | null): boolean  // known category ≠ other/unknown + point
export function urgencyFloor(category: Category, attrs: Record<string, string>): Urgency  // fire/accident ≥ high; trapped/unconscious/heavy bleeding → critical
export function ackTimeoutS(category: Category, urgency: Urgency): number
export function straightLineEtaS(distanceM: number): number   // distance × 1.4 / 8.33
```

Assignment actions (W4): `ack` sets `acknowledged_at` and, when status is `alerted`, claims it (`status = 'claimed'`, `claimed_at`, `claimed_by`) in one step; `claim` also sets `acknowledged_at`; `decline` sets `declined_at` + `decline_reason` and escalates immediately; `add_info` writes a `report_attributes` row (`source: 'responder'`, `is_new_info: true`).

Escalation (W4, `escalateOverdue` via `assignment-action tick`, idempotent): an assignment with no ack/decline older than `ackTimeoutS`, or one just declined → set `escalated_at`, alert the next org from `find_responders_v2` not yet alerted (`escalation_level + 1`, `escalated_from`), notify `command` users (`escalation`), trace `escalate`; at `MAX_ESCALATION_LEVEL` or no next unit → trace `no_unit` + command notification. The original assignment stays active. `tick` is called by every dashboard every 20 s, by the Command page every 15 s, by citizen status polls, and by pg_cron when present.

### 8.3 Routing and demo rules (W2 SQL + W4 code)

`find_responders_v2(p_lat float8, p_lng float8, p_category report_category, p_limit int default 3, p_demo boolean default false, p_capability text default null) returns table (org_id uuid, org_name text, org_type org_type, owner_id uuid, distance_m float8, capabilities text[], is_demo boolean, via_demo_broadcast boolean)`:
1. Geographic: approved, `available`, not expired (`expires_at is null or > now()`), `p_category = any(categories)`, `st_covers(service_area, point)`, optional capability filter; order by distance; limit `p_limit`.
2. If `p_demo`: union approved, non-expired orgs with `receives_all_demo_alerts` and the category, excluding any org whose `owner_id` already appears in step 1; `via_demo_broadcast = true`; cap 6.

**Judge session** (`reports.is_demo`, `p_demo`): `DEMO_BROADCAST` on **and** (reporter `profiles.is_demo` **or** request `location_mode` is not null). The same rule sets `blood_requests.is_demo`, `medicine_requests.is_demo` and the demo flag used for SOS routing.

Default categories / capabilities by org type (seeds, demo units):

| Org type | Categories | Capabilities |
|---|---|---|
| `rescue_1122` | fire, accident, flood, health, hazard | `als_ambulance` |
| `fire` | fire, hazard | `ladder_truck` |
| `police` | safety, accident | — |
| `water` | water, flood | — |
| `hospital` | health, accident | `burn_unit`, `icu`, `trauma`, `blood_bank` (seeded demo hospital) |
| `blood_bank` | — | `blood_bank` |
| `pharmacy` | — | `pharmacy_24h` (one demo pharmacy) |
| `food_bank` | food | `food_transport` |
| `shelter` | flood, food | — |
| `health_ngo` | health, food | — |

Capability vocabulary: `als_ambulance`, `burn_unit`, `ladder_truck`, `blood_bank`, `icu`, `trauma`, `pharmacy_24h`, `cold_storage`, `food_transport`.

Demo accounts (W1 `demoSeed.ts`; all `is_demo`, onboarded, orgs approved, `receives_all_demo_alerts = true`, org phone null): existing `citizen1-5`, `rescue1122`, `fire`, `police`, `water`, `shelter`, `foodbank`, `health`, `admin` `@awaaz.demo` + new `hospital@` (PIMS Hospital (Demo), 33.7023, 73.0525, radius 25 km), `bloodbank@` (Islamabad Blood Bank (Demo), radius 25 km), `pharmacy@` (three pharmacy orgs: F-7, Blue Area, I-8 (33.6679, 73.0745), radius 10 km, generic names with "(Demo)"), `command@` (role `command`, no org). Quick Access citizen = new per-device judge account `judge-<sha256(device_id)[0:8]>@awaaz.demo` named "Judge NNNN", plus `qatra_ensure_demo_donor(uid, 'O-')` (W8 RPC; W1 calls it best-effort and ignores `PGRST202` / any error so Quick Access never fails because Qatra is missing).

Quick Access tile → account → home (W1 `demoSeed.ts` / `demo-login`; `DemoKey` of §4.3):

| `DemoKey` | Account | Org(s) rung by | Home |
|---|---|---|---|
| `citizen` | per-device `judge-…@awaaz.demo` (citizen) | — | `/home` |
| `rescue1122` | `rescue1122@awaaz.demo` | Rescue 1122 Islamabad (Demo) + temp `rescue_1122` units | `/dashboard` |
| `fire` | `fire@awaaz.demo` | Fire Brigade Islamabad (Demo) + temp `fire` units | `/dashboard` |
| `police` | `police@awaaz.demo` | Police Helpline (Demo) + temp `police` units | `/dashboard` |
| `hospital` | `hospital@awaaz.demo` | PIMS Hospital (Demo) + temp `hospital` units | `/dashboard` (hospital variant) |
| `bloodbank` | `bloodbank@awaaz.demo` | Islamabad Blood Bank (Demo) | `/dashboard` (blood bank variant) |
| `pharmacy` | `pharmacy@awaaz.demo` | 3 demo pharmacies + temp `pharmacy` units | `/dashboard` (pharmacy variant) |
| `ngo` | `foodbank@awaaz.demo` (the food demo NGO) | Rizq Food Bank (Demo) + temp `food_bank` units | `/dashboard` (NGO variant) |
| `command` | `command@awaaz.demo` (role `command`) | — | `/command` |

`water@`, `shelter@`, `health@` and `admin@` stay seeded but are not Quick Access tiles. `demoOwnerEmailFor(orgType)` (W1, used by W2) returns the account of this table for `rescue_1122`, `fire`, `police`, `hospital`, `pharmacy`, `food_bank` (and `water@` / `shelter@` / `health@` for their types).

### 8.4 Phone (`_shared/phone.ts`, `src/lib/phone.ts`, SQL `normalize_pk_phone`; owner W1)

`normalizePkPhone(input: string): string | null` → `+923XXXXXXXXX` (accepts `03…`, `3…`, `923…`, `+923…`, `00923…`, spaces, dashes, Urdu/Arabic digits; mobile only). `maskPhone(e164: string | null): string | null` → `+92 3•• ••• •567`. Never map a phone to a demo, responder, admin or command account.

### 8.5 SOS dispatch (W7)

Hold 2 s → full-screen 5 s countdown (Cancel, Silent toggle) → `sos {action:'panic'}`: start + police routing in one call, no AI, point from `getReportPointNow()` (demo pin in islamabad mode). Offline → `smsHref` with `sosSmsBody` (OSM link + PKT time) to the saved trusted contact or blank. Guardian: 10 s chunks, local VAD gate (`vad.ts`: RMS + speech-frame ratio; skip upload under 15 % speech), server threat check, on `high` → `pending_alert_at = now() + 10 s` returned as `pending_alert`; the client shows a silent cancel; at the deadline the client calls `alert`; the server also promotes any overdue pending session on the next `chunk`/`location`/`tick` call. Disguise: black screen, in-app sounds muted (`isDisguised()`), silent push, exit by long-press 3 s + 4-digit PIN (PBKDF2 hash in localStorage), hidden triple-tap = silent SOS. Shake: 3 peaks above 15 m/s² within 1.2 s (iOS needs `DeviceMotionEvent.requestPermission()` in a gesture), then the same 5 s countdown. Volume row: disabled "Coming soon in the Android app"; listener and setting removed. Call buttons: 1122 / 15 / 16 / 115 from `config.emergency`. After dispatch, ask "Kya aap mehfooz tareeqay se baat kar sakte hain?" with Haan / Nahi (Nahi → silent, text only).

### 8.6 Mil Gayi rules (code; owner W9)

Broadcast to approved pharmacy orgs within 5 km (`find_pharmacies`); if no `available` reply after 3 min, `widen` to 10 km (client timer + any later `get`); one reply per pharmacy per request; reserve only an `available` reply; reservation `held_until = created_at + 2 h`, then `expired` (`expire_reservations()` on every read); alternatives = catalogue rows with the same `salt_key` (never a different salt), always shown with "Confirm with your doctor or pharmacist" / "اپنے ڈاکٹر یا فارماسسٹ سے تصدیق کریں"; prescription photos are uploaded to the **private** `report-audio` bucket at `{auth.uid()}/rx/{uuid}.jpg` (existing own-folder policy; no mime restriction) and read by the server with the service role — never to the public `report-images` bucket.

---

## 9. Timezone rule

- **Store** UTC `timestamptz`. **Compute** in Asia/Karachi with a fixed `+05:00` offset (no DST). **Display** with `Intl` `timeZone: 'Asia/Karachi'` plus a live countdown for future times. Never `setHours()`/`getHours()` on the server (Deno runs in UTC).
- Server `_shared/time.ts` (W5; also used by W4, W8):
  ```ts
  export const PK_TZ = 'Asia/Karachi'; export const PK_OFFSET_MIN = 300
  export function pkNow(ms?: number): { iso: string; label: string }          // label 'Fri 4 Dec, 21:00 PKT' for prompts
  export function parseDuration(text: string): { minutes: number } | null     // '6 ghante', '6 hours', '۶ گھنٹے', 'aadha ghanta', '2-3 ghante' (lower bound), '90 min'
  export function parseClockTime(text: string, baseMs: number): string | null // 'raat 10 baje tak', '10 pm', 'subah tak'=07:00, 'dopahar'=13:00, 'shaam tak'=18:00; next occurrence in PKT → UTC ISO
  export function parseSafeFor(text: string, baseMs: number): { iso: string; kind: 'relative' | 'absolute' } | null
  export function fmtPk(iso: string, lang: Lang, o?: { date?: boolean }): string
  export function fmtPkTime(iso: string): string                             // '03:00'
  export function pkDateKey(ms?: number): string                              // 'YYYY-MM-DD' in PKT
  export function clampCapturedAt(capturedAt: string | null | undefined, nowMs: number): number  // ≤ now, ≥ now − 24 h
  ```
- Client `src/lib/time.ts` (W5): `fmtPk`, `fmtPkTime`, `pkDateKey`, `msLeft(iso)`, `fmtCountdown(ms, lang)` ('5h 40m' / '5 گھنٹے 40 منٹ'), `parseSafeFor` (offline preview only). Pure, no React (the hook is `useCountdown`).
- Required test cases (`supabase/functions/_tests/time.test.ts`): base `2026-12-04T16:00:00Z` + "6 ghante" → `2026-12-04T22:00:00Z` (shows 03:00 PKT); "raat 10 baje tak" at 21:00 PKT → `2026-12-04T17:00:00Z`; the same at 23:00 PKT → next day `2026-12-05T17:00:00Z`; offline `captured_at` 18:00 PKT replayed at 20:00 with "4 ghante" → 22:00 PKT.

---

## 10. Reporting pipeline contract (W5, with W4 agents)

### 10.1 `_shared/pipeline.ts` (W5; used by `process-report` and by W4 `hamdard`/`hamdard-tools`)

```ts
export interface CreateReportInput {
  userId: string; clientId: string; channel: ReportChannel; uiLanguage: Lang
  text?: string | null; transcript?: string | null; audioPath?: string | null; imagePaths?: string[]
  lat?: number | null; lng?: number | null; accuracyM?: number | null; locationSource?: LocationSource | null
  locationMode?: LocationMode | null; addressText?: string | null
  categoryHint?: Category | null; urgencyHint?: Urgency | null; userUrgency?: 'emergency' | 'urgent' | 'can_wait' | null
  attributes?: AttributeInput[]; conversationId?: string | null; capturedAt?: string | null
  existingReportId?: string | null      // finalise a dispatch-first report instead of inserting
  isDemo?: boolean
}
export function createReport(i: CreateReportInput): Promise<ProcessReportResponse>     // idempotent on (userId, clientId)
export interface DispatchFirstInput {
  userId: string; clientId: string; channel: ReportChannel; uiLanguage: Lang
  category: Category; urgency: Urgency; lat: number; lng: number; locationSource: LocationSource; locationMode: LocationMode | null
  summaryUr?: string | null; summaryEn?: string | null; attributes?: AttributeInput[]; conversationId?: string | null; isDemo: boolean
}
export interface DispatchFirstResult { reportId: string; clusterId: string; attached: boolean; actions: ActionCard[]; ms: number }
export function dispatchFirst(i: DispatchFirstInput): Promise<DispatchFirstResult>      // ≤ 1 s, no AI; idempotent on (userId, clientId)
export function enrichReport(reportId: string, o?: { transcript?: string | null; imagePaths?: string[] }): Promise<void>  // background
```

### 10.2 Input paths and budget

| Path | Client (W5 `ReportSheet`) | Server order |
|---|---|---|
| Single voice note | record → upload audio → `submitReport` | transcribe → `keywordCategory` → (dispatch-first? insert + dispatch now) → fast classify if no keyword hit → insert → respond → background enrichment |
| Photo only | upload photo → submit | `classifyPhoto` (vision) → category + food attrs → insert → respond → background extraction/embedding; then Hamdard follow-up asks missing slots |
| Photo + voice | upload both | transcribe ∥ `classifyPhoto` → merge → insert → respond |
| Text | submit | `keywordCategory` ∥ fast classify → insert → respond |
| Tile with category (e.g. Accident) | `category_hint` + point | dispatch-first before transcription finishes |

- **Pin < 5 s** for non-conversation paths: respond as soon as the report and cluster rows exist (and dispatch ran when routable); full bilingual extraction, embedding, embedding-based duplicate check, verification score and attributes run in `background()` with `enrichment_status = 'pending' → 'done'`. Clients see updates through realtime on `clusters`.
- Insert-time attach: `attach_candidate()` (same category, ≤ 150 m, ≤ 6 h, unresolved) else a new cluster. Background embedding may merge a new cluster into an existing one only if similarity ≥ 0.85 **and** the new cluster has no assignments and one report; otherwise it sets `possible_duplicate_of`.
- Voiced progress states: play `progressUploading` → `progressUnderstanding` → `progressPin` → `progressAlerting` → `progressDone` (W10 clips) as stages complete.
- After a direct submit, `ResultCard` calls `hamdard {action:'followup', report_id}` while `followup.needed` (≤ 3 questions); answers become `report_attributes` (`source: 'agent_question'`).
- Food: `safe_until` order = stated duration (attributes or transcript via `parseSafeFor`) → `extraction.food.safe_hours` → `FOOD_DEFAULT_SAFE_HOURS`; base = `clampCapturedAt(captured_at)`; record `safe_until_source` in `extraction._pipeline`; prompts include `pkNow().label`.
- **Critical path timeouts:** on the report path transcription gets at most 15 s per model attempt (not `AI_TIMEOUT_MS.transcribe` = 45 s) and the fast classify at most 6 s; when either fails or times out and a `category_hint` / keyword hit says dispatch-first, `dispatchFirst()` runs with the hint and the transcript is retried in `background()`. A voice note with no hint and a failed transcription is stored (`ai_degraded`) and shown to the reporter with the emergency call buttons.
- **No phone numbers in AI text:** extraction / summary prompts tell the model never to copy phone numbers or CNICs into `title_*` / `summary_*` / `canonical_en`, and the server passes those fields through `stripPhones()` (`trace.ts`) before insert — they reach the public `map_pins` / `public_reports`.
- **Never lose a report:** `process-report` never fails because of AI. Transcription failure → store with the hint category and an empty transcript; extraction failure → `keywordCategory` / hint; quota → `ai_degraded = 'quota'`, still stored and routed per rules, response 200 with the friendly message fields. Only auth/validation errors are 4xx.
- **Idempotency:** `client_id` per draft; server looks up `(reporter_id, client_id)` first and replays the stored result; unique-violation race → replay. Client `submitReport` retries network/5xx 3× (1 s, 3 s, 9 s) with the same `client_id`; offline or still failing → IndexedDB queue (existing `offlineQueue.ts`) which now sends `captured_at`.
- Dispatch-first labelling: `clusters.dispatched_first = true`, assignments note "UNCONFIRMED — routed early", action cards `unconfirmed = true`.

---

## 11. Definition of done (integrator checks each workstream)

Common to all:
1. `npm run build` passes (`tsc -b && vite build`).
2. `npx oxlint` adds no errors.
3. `deno check` passes for every function and `_shared` module the workstream owns (`deno check supabase/functions/<fn>/index.ts`).
4. `git diff --name-only` (plus new files) ⊆ the workstream's owned paths (§2.2). Any other path = rejected.
5. Its routes render in `npm run dev` with the hosted project paused: no crash, no raw i18n keys, an error/empty state instead of spinners forever, ur and en both, RTL correct, 360 px wide without horizontal scroll.
6. Its migration file(s) apply cleanly on top of F0 when a local Supabase is available (`supabase db reset`); otherwise SQL reviewed: only allowed objects (§3 ownership rule), RLS on every new table, grants explicit.
7. No secret values in code or output; no Gemini/Google API references; "AI-assessed" on AI output; phones masked cross-user.
8. Hand-off report (§0.13).

Per workstream:

| WS | Extra checks |
|---|---|
| W1 | `deno test supabase/functions/_tests/phone.test.ts`; `DEMO_PASSWORD` gone from `src/`; sign-out uses local scope and deletes the device token; `RequireAuth` guards on own profile, keeps `from` + query, role-checked; 9 Quick Access tiles on Login (+ grid exported for the website); Switch role works without a global sign-out; org pending screen; guest upgrade keeps the uid; existing-email signup shows "account exists"; `emailRedirectTo` = origin + `/app/login`; rest of the AUDIT login list: profile loaded once per user (keyed by user id, cleared on user change, not refetched on every token refresh), errors surface via `profileError` + retry; onboarding progress (`sessionStorage awaaz.onb.v1`) cleared on sign-out / user change; a paused or unreachable server shows "service unavailable", not "No internet"; RPC codes `invalid_phone`, `org_type_role_mismatch`, `demo_admin_readonly` map to friendly messages; "Forgot password" for email accounts (`resetPasswordForEmail`, redirect `/app/login`); guest button while signed in goes to `homeFor`; `set_my_role` cannot reach responder for anonymous users; phone not client-writable; Quick Access tiles map exactly per §8.3 |
| W2 | first-load explainer → permission → > 40 km modal with the exact Urdu text and both buttons; choice remembered; chip switches modes; islamabad mode shows a draggable "Demo location" pin and `getReportPointNow()` returns it; my-location mode calls `demo-responders` and shows demo units; `find_responders_v2` signature exact; Google directions link gone from `PinSheet` |
| W3 | realtime connects with the minted secret (status indicator cycles listening/thinking/speaking; both transcript sides render); every tool routes per §5.3; location card with draggable pin returns results; action cards render and status changes are spoken; turn fallback on mint failure and on weak network; text chat with chips; home primary "Hamdard se baat karein" + tiles; voice picker saves `hamdard_voice`; each completed user transcript is appended immediately while no report exists (§5.1 safety net); `quota` → friendly message + direct report form + call buttons |
| W4 | `realtime-session` mints with no beta header and returns no API key; all 9 tools implemented with the §4.3 shapes; playbook questions ≤ 3, "pata nahi" accepted, confirm-once for non-critical; dispatch-first on fire/accident before any AI call; `report_attributes` + derived `safe_until`; `agent_trace` rows for each step with latency; `assignment-action` `ack/decline/tick/add_info`; escalation per §8.2; one report per conversation (`conv:<id>` client id) and the §5.1 keyword safety net; scripted turn-mode runs of the §12 food and accident utterances produce exactly the demo question order of §5.4 (food: servings → time → location card + summary; accident: dispatch before any AI call → "Kitni gaariyan hain?"); `reverseGeocode` label on the location card |
| W5 | `deno test supabase/functions/_tests/time.test.ts` (all §9 cases); photo-only food photo → category food + servings estimate + follow-up questions; times shown in PKT on a UTC device; `captured_at` sent from the queue; quota → friendly message, report still stored; non-conversation pin < 5 s path in code (respond before enrichment) |
| W6 | `react-resizable-panels` Queue \| Map \| Detail with collapse, maximise/minimise map, saved layout, `invalidateSize` after resize; 3-line card + chips + status pill + live timer; detail panel order exact; "Why this?" drawer from `agent_trace`; full-screen alarm with looping Web Audio siren, vibration, Acknowledge / Can't take, 60 s escalation display; Start shift unlocks audio + Wake Lock; filters, search, sound and shift toggles; emergency / hospital / pharmacy / NGO variants; tile attribution visible; base text 15–16 px; `src/components/alarm` exports of §6.3; Google directions links in `dashboard/utils.ts` replaced by OSM links; SOS trail loads history from `sos_trail()` (W7) when the card opens, then live points; times via `fmtPk` (`SosEvidence.tsx`) |
| W7 | hold 2 s → 5 s countdown with cancel + silent; `panic` dispatches without AI; shake; disguise (black, muted, PIN exit, triple-tap SOS); Guardian 10 s chunks + VAD + 10 s silent cancel; call buttons 1122/15/16/115; tracking link page works signed out; SMS fallback offline; volume row disabled with the exact copy; `sos_trail()` usable by W6; times via `fmtPk` (`SosLog.tsx`) |
| W8 | `deno test supabase/functions/_tests/blood.test.ts` (all 64 donor/recipient pairs vs the spec table; 89 vs 90 days); the migration ends with a `do $$` self-check that raises if `blood_compatible()` differs from §8.1 for any of the 64 pairs or if `find_eligible_donors` does not use 90 days; paste a WhatsApp forward → parsed request; duplicate forward merged; money request / no hospital → held until verified; batch notify; accept → en route → donated → fulfilled → others told; hospital panel chimes (`chime('new')`) on new / verified requests and donor arrivals; pushes via `notifyUsers` |
| W9 | catalogue seeded; prescription photo / voice / text → matched; broadcast 5 km, widen to 10 km; one-tap pharmacy replies; live replies map; reserve held 2 h; same-salt alternatives with the disclaimer; mobile-first pharmacy view that chimes (`chime('new')`) on each new broadcast; pushes via `notifyUsers` |
| W10 | no "Awaaz" in user-visible copy (internal identifiers allowed); website sections of §12 W10 row render; OG/Twitter meta + `public/og.png`; tokens applied; Google Fonts removed; SW honours `/app`, alarm/silent flags; voice clips regenerated (or listed as a manual step if credits are missing) |

---

## 12. Demo script → owners (must pass on https://pukaar.avezea.com)

| Demo step | Owners |
|---|---|
| Judge opens site → website hero "Ek pukaar, sab tak" + live counters, Quick Access buttons | W10 (+ W1 grid) |
| Location modal → Stay in Islamabad | W2 |
| Quick Access Citizen on phone; NGO + Rescue 1122 on laptop | W1 |
| Food: "Shaadi hall mein khana bach gaya hai" → "Kitne logon ka hoga?" → 80 → "Kab tak theek rahega?" → 6 ghante → chips 80 servings + safe until local time → location card "I-8 Markaz?" → Haan | W3 + W4 (+ W5 time) |
| NGO dashboard chimes with the correct countdown | W6 (+ W4 routing) |
| Accident: "Expressway pe accident, 2 log behosh, khoon beh raha hai" → instant dispatch → 1122 alarm rings → "Kitni gaariyan hain?" → answers appear live on 1122 | W4 + W6 (+ W3) |
| Care Coordinator O- standby → hospital confirms → donors buzz | Phase 2 (W8 `standby`-ready data; Phase 1 shows Qatra request flow) |
| Command Centre: unacknowledged 60 s → escalation; "Why this?" | W6 (+ W4 escalation); Advisor cards Phase 2 |
| SOS: Guardian + disguise → threat → auto-SOS → police alarm + live trail; Call 1122 button | W7 (+ W6 alarm) |
| Mil Gayi: prescription photo → pharmacies chime → "Available, Rs 850" → reserve | W9 |
| Switch to My location → demo responders appear → report → alarm still rings | W2 (+ W4 routing, W6 alarm) |
