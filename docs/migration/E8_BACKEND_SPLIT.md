# E8 backend split: what the SPA reads from the API and the public read models

Status after E8 part 3. The SPA has no Firebase SDK: `src/` may not import `firebase`, `firebase/*` or `@aws-sdk/*`
(ESLint `no-restricted-imports` in `.eslintrc.cjs`). It signs in through an `AuthProvider` and gets every role from
`GET /me`. Staff areas read and write through `src/services/api.ts` (the typed `@courtmastr/api-client`) and follow
live changes over the `RealtimeClient` (`/ws`). Public pages read the static read models the projector writes
(`src/services/publicReadModels.ts`).

## On the API (part 1)

| Area | SPA code | API routes |
| --- | --- | --- |
| Sign-in | `src/services/auth/*`, `src/stores/auth.ts` | Cognito (`CognitoAuthProvider`) or the local dev issuer `POST /__dev/token` (`LocalDevAuthProvider`); `GET/POST/PATCH /me` |
| Route guards | `src/router/index.ts`, `src/guards/tournamentAccess.ts` | memberships from `GET /me`; `GET /tournaments/{id}` for an org admin's tournament org |
| Users (platform admin) | `src/stores/users.ts` | `GET/PATCH /users`, `PUT /users/{id}/platform-role` |
| Orgs, members, branding, sponsors, suspension | `src/stores/organizations.ts`, `src/stores/superAdmin.ts` | `/orgs/**`, `/admin/overview`, `/public/orgs/**` |
| Tournaments, settings, state, team, volunteer PINs, branding | `src/stores/tournaments.ts` (API part) | `/tournaments/{id}`, `/settings`, `/state-transitions`, `/members`, `/volunteer-access/**`, `/branding`, `/sponsors/**` |
| Categories, levels (read), courts | `src/stores/tournaments.ts` | `/tournaments/{id}/categories/**`, `/levels`, `/courts/**` (maintenance, release) |
| Players and registrations, import, approval, check-in, no-show, seeds | `src/stores/registrations.ts`, `src/stores/players.ts`, `src/services/playerIdentityService.ts` | `/tournaments/{id}/players/**`, `/registrations/**`, `/registrations/imports`, `/players/**`, `/orgs/{id}/players` |
| Self-registration (O19) | `src/features/registration/views/SelfRegistrationView.vue` | `POST /tournaments/{id}/self-registrations` (signed-in users only) |
| Volunteer sessions, kiosk self check-in | `src/stores/volunteerAccess.ts`, `src/features/checkin/composables/useSelfCheckIn.ts` | `/public/volunteer-sessions`, `/volunteer-sessions/current`, `/kiosk/check-in-candidates`, `/kiosk/self-check-ins` |
| Reviews | `src/stores/reviews.ts`, `src/services/reviewsService.ts` | `/reviews`, `/public/reviews` |
| Bug reports | `src/components/layout/AppLayout.vue` | `POST /bug-reports` (screenshot as a `bug_screenshot` upload) |
| Uploads | `src/services/uploads.ts` | `POST /uploads`, presigned `PUT`, `POST /uploads/{id}/complete` |

## On the API (part 2)

The matches god store (ARCH-06) is split into per-resource setup stores. The client-side brackets-manager,
scheduler and bracket mutations are deleted (ARCH-02/03); the server generates brackets, pools, levels and
schedules. The `onSnapshot` listeners in these areas are replaced by the `RealtimeClient` (ARCH-07):
`tournament/{id}` carries `matchUpdated` and `courtUpdated`, `match/{t}/{m}` the scorer's match. A resync after a
reconnect is a delta fetch (`updatedSince`).

| Area | SPA code | API routes |
| --- | --- | --- |
| Match list, one match, realtime | `src/stores/matches.ts` | `GET /matches` (limit 100, `updatedSince`), `GET /matches/{id}`, `/ws` |
| Scoring: rally points, games, manual scores, walkover, corrections | `src/stores/scoring.ts`, `src/services/scoreOutbox.ts` | `POST /points` through the ScoreOutbox (IndexedDB, per-match `seq`, one Idempotency-Key per tap, replay on reconnect and foreground, 409 `SEQ_CONFLICT` rebase); commands with `If-Match` and one retry after a 412 |
| Brackets, pools, pool cut, levels | `src/stores/brackets.ts`, `BracketsManagerViewer.vue`, `PoolDrawView.vue`, `usePoolLeveling.ts` | `/categories/{id}/bracket`, `/elimination`, `/levels/**` |
| Court assignment, queue, auto-assign | `src/stores/courtQueue.ts`, `src/composables/useAutoAssignment.ts`, `CourtScorerView.vue` | `PUT /matches/{id}/court-assignment`, `/courts/{id}` |
| Schedule generate, drag reschedule, publish, clear | `src/stores/schedule.ts`, `src/features/scheduling/**` | `/schedule/**`, `PATCH /matches/{id}/schedule` |

Every refused command is toasted (UI-01). A tap that is still being persisted ignores a second tap on the same
button (UI-02).

## On the API and the read models (part 3)

| Area | SPA code | Source |
| --- | --- | --- |
| Public tournament page, schedule, bracket, standings, player lookup, hall of champions, landing template | `src/features/public/**`, `src/stores/publicTournament.ts`, `src/composables/usePublicTournament.ts` | `GET /public/tournaments/{slug}/**` read models (`fetchPublic*`) |
| Broadcast overlays, OBS score bug and scoreboard | `src/features/overlay/**`, `src/features/obs/**` | `courts`, `live`, `schedule`, `announcements`, `match/{id}` read models |
| Public org page | `src/stores/organizations.ts` (public part) | `GET /public/orgs/{orgSlug}`, `/public/orgs/{orgSlug}/tournaments` (read models the projector writes) |
| Notifications, activities, alerts, audit log, org dashboard counters | `src/stores/notifications.ts`, `activities.ts`, `alerts.ts`, `audit.ts`, `dashboard.ts` | `/me/notifications/**`, `/tournaments/{id}/activities`, `/alerts/**`, `/audit-logs`, `/orgs/{id}/dashboard` |
| Announcements, TBD schedule, player match history, push to public | `useAnnouncements.ts`, `useTbdSchedule.ts`, `usePlayerMatchHistory.ts`, `usePublishSnapshot.ts` | `/announcements/**`, `/tbd-schedule/**`, `/players/{id}/history`, `POST /public-snapshot` |
| Player merge | `src/stores/mergeRequests.ts`, `PlayerMergeView.vue` | `/merge-requests/**` (create, approve, execute; execute is a 202 Operation) |
| Volunteer front desk (check-in PIN session) | `FrontDeskCheckInView.vue`, `src/stores/registrations.ts` | `GET /kiosk/check-in-candidates` as the volunteer types (search-first: the session may not list registrations, SEC-08), then `PUT/DELETE /registrations/{id}/check-in` |

How the public pages read:

- `usePublicTournamentStore` keeps one reference-counted poller per resource. Each poll sends `If-None-Match`, so an
  unchanged file is a 304 and nothing re-renders. Live boards poll faster than the schedule and the bracket.
- Old links that carry a tournament id still work: `open(slugOrId)` resolves an id through the `public/tid/{id}`
  alias the projector writes (`resolveSlugForTournamentId`), then reads by slug.
- Public scoring is not anonymous any more: `PublicScoringView` sends viewers to the scorekeeper PIN (or the staff
  scorer when signed in).
- The projector rebuilds a tournament's files on any projected change and, since part 3, rebuilds the org files
  when the `Org` profile changes (name, about, logo, banner, sponsors), through one of the org's tournaments.

PWA (TO-01): the service worker precaches `index.html` and every JS, CSS, font and image chunk (5 MB limit), and
serves `index.html` for navigations except `/v1/`, `/__dev/` and `/ws`. `/v1/me` and `/__dev/` are network only;
the public live, courts and match models and the scorer's match are network first (3 s, then the cache); the rest of
`/v1/public/` is stale-while-revalidate. A scorer who opens the app offline gets the shell and the last match.

## Running locally

```bash
npm run api:dev                          # :3010, in-process DynamoDB fake, dev issuer, /ws, read models
API_PUBLIC_URL=http://localhost:3000 npm run api:dev   # same, with upload/asset URLs through the Vite proxy
VITE_BACKEND=local npx vite --port 3000  # proxies /v1, /__dev and /ws to the API
npx tsx scripts/seed/api-e2e.ts          # personas, demo-club org, seeded tournament, PINs
```

Sign in with any of the dev personas (any password): `admin@courtmastr.com` (platform admin),
`organizer@courtmastr.com`, `scorekeeper@courtmastr.com`, `checkin@courtmastr.com`, `player@courtmastr.com`.
The seed sets the check-in PIN to `753146` and the scorekeeper PIN to `864205`. PINs must be 6 to 8 digits.

## E2E

`npx playwright test` starts the API stack (`api:dev` + Vite with `VITE_BACKEND=local`), and `e2e/auth.setup.ts`
seeds it with `scripts/seed/api-e2e.ts`. No Firebase emulator is started and there is no hybrid mode any more.
Seeded specs build their scenarios through the API: `e2e/utils/api-scenarios.ts` (waits out the per-credential
429s, 60 score writes a minute) and `e2e/utils/lifecycle-scenarios.ts` (the completed 28-team pool-to-elimination
lifecycle, org branding reset, levels Gold, Silver and Bronze, COMPLETED), so they set a 180 to 240 s timeout.

Full run after part 3 (`--project='feature-*'` plus the Chromium compat projects; Firefox and WebKit are not
installed here): 125 passed, 0 failed, 2 skipped (part 2: 112 passed, 20 failed, 2 skipped).

Verifier re-run of `--project='feature-*'`: the first run had 5 `volunteer-checkin` failures (114 passed). The admin
step read the check-in toggle before the settings form had loaded the seeded access, so its click could turn the
role off; the spec now waits for the form to hydrate. After that fix: 119 passed, 0 failed, 2 skipped. The verifier also
fixed the `/t/:slug` winner highlight (CP-134) and the WCAG AA contrast of the schedule chips and pool table (CP-135).

| Spec | Result | Note |
| --- | --- | --- |
| `smoke`, `p0-auth-and-role-guards`, `p0-user-management` | pass (7) | |
| `user-registration`, `p0-import-email-validation`, `p0-search-and-filter`, `p0-front-desk-checkin` | pass (17) | |
| `p0-self-checkin-kiosk` | pass (2) | the kiosk always starts locked; the spec unlocks it with the front-desk PIN |
| `volunteer-checkin` | pass (9) | the desk is search-first; the spec targets the role card, the PIN alert and searched rows |
| `concurrent-five-scorers`, `same-match-concurrency`, `p0-match-control-scoring`, `p0-score-correction`, `scorekeeper-flow` | pass (9) | |
| `p0-category-management`, `p0-court-management`, `p0-seeding-management`, `p0-tournament-settings` | pass (12) | |
| `pool-cut-advance` | pass (21) | |
| `p0-tournament-lifecycle-pool-to-elimination`, `p0-post-completion-outcomes`, `p0-org-branding-public-home` | pass (3) | seeded through the API; branding uploads PNGs; needs the projector `Org` fix |
| `leaderboard`, `leaderboard-pool-to-elimination`, `p0-player-profile`, `p0-public-views` | pass (21) | |
| `edge-cases`, `negative-tests` | pass (15), skip (2) | wrong-credential cases skip outside production (no password check on the dev issuer) |
| `browser-compat-cache-recovery` (Chromium desktop, mobile, landscape) | pass (6) | |

## Known gaps

- The volunteer front desk (staff check-in PIN, `/checkin-kiosk`) is search-first since part 3: the
  `volunteer:checkin` principal may not list registrations (SEC-08), so the desk asks `check-in-candidates` (at
  least 2 characters, at most 20 rows, `First L.` names) as the volunteer types. One check-in covers the whole
  registration (no per-player presence for doubles), bibs are not assigned (a volunteer may not PATCH
  registrations), and the bulk tab and the counters only know the rows searched so far.
- Self-registration: users without a staff role cannot read `GET /tournaments/{id}` and there is no public
  by-id projection, so the page cannot load the categories for players. A public tournament-by-id read (or the
  slug read model) is needed.
- The local dev issuer has no password check, so the wrong-credential E2E tests are skipped outside production.
- Bug reports from the local stack: the API accepts only `https` page URLs on `appOrigins`, and the local config
  lists `http://localhost:3002`, not the E2E origin `http://localhost:3000`.
- Part 2:
  - No unpublish endpoint: "Unpublish" on Categories clears the schedule of matches that have not started
    (`DELETE /schedule`), so their planned times are lost.
  - `GET /matches/{id}` and the match list carry no participant names, and scorekeepers cannot read the players
    list, so singles names show as Unknown on the scorer screen. Teams show their team name.
  - The root `package.json` still lists `brackets-manager`: the API workspaces use it on the server.
  - Scorekeepers get 403 from `GET /tournaments/{id}/players` (the spec allows organizers and check-in only), which
    the tournament dashboard and match list call. Still open after part 2 (see above).
  - Signed-in players see no tournaments on `/tournaments` (staff-only list) and cannot open `/register` (see
    self-registration above).
  - Fixed in part 3: the projector ignored `Org` changes, so `/public/orgs/{slug}` kept the old logo, banner,
    profile and sponsors. An `Org` change now rebuilds one of the org's tournaments, which writes the org files.
- Part 3:
  - The root `package.json` still lists `firebase` and `firebase-tools`: the Firebase seeds under `scripts/seed/`,
    the emulator integration fixtures under `tests/integration/setup/` and `functions/` still use them. The SPA
    bundle has none (the ESLint ban covers `src/`).
  - Level-bracket byes are stored as `walkover` matches, so the reports page and the dashboard count them as
    finished matches (a 28-team lifecycle shows 79 matches: 42 pool, 25 played level matches, 12 byes).
  - The public pages poll; they do not use `/ws`. A score reaches a viewer within one poll of the live board.
