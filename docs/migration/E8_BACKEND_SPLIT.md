# E8 backend split: what the SPA reads from the API and what still reads Firestore

Status after E8 part 2. The SPA signs in through an `AuthProvider` and gets every role from `GET /me`. It reads
and writes the areas below through `src/services/api.ts` (the typed `@courtmastr/api-client`) and follows live
changes over the `RealtimeClient` (`/ws`). The areas in the last table still use the Firebase SDK until part 3.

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

## Still on Firestore (part 3)

| Area | SPA code |
| --- | --- |
| Public views, public leaderboards, standings, player history | `src/features/public/**` |
| Notifications, activities, alerts, announcements, audit log | `src/stores/notifications.ts`, `src/stores/activities.ts`, `src/stores/alerts.ts`, `src/stores/audit.ts` |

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
seeds it with `scripts/seed/api-e2e.ts`. Seeded specs build their scenarios through the API with
`e2e/utils/api-scenarios.ts`, which waits out the per-credential 429s (60 score writes a minute), so they set a
180 to 240 s timeout. `E2E_BACKEND=hybrid` also starts the Firebase emulators for the specs below that still seed
Firestore.

Full run after part 2 (Chromium only installed): 112 passed, 20 failed, 2 skipped (part 1: 67 passed, 30 failed,
22 skipped).

| Spec | Result | Note |
| --- | --- | --- |
| `concurrent-five-scorers` (now in `feature-scoring`) | pass | five Pixel 5 scorers, undo, completion, checked through the API |
| `p0-match-control-scoring`, `p0-score-correction`, `scorekeeper-flow` | pass | |
| `pool-cut-advance` | pass (21) | spec drift: chip regexes now allow the chip's whitespace |
| `p0-tournament-settings` | pass | spec drift: saves through "Save basic information" |
| `leaderboard`, `leaderboard-pool-to-elimination` | pass | |
| `p0-tournament-lifecycle-pool-to-elimination`, `p0-post-completion-outcomes`, `p0-org-branding-public-home` | fail | `e2e/utils/lifecycle-scenarios.ts` still seeds Firestore; branding also uploads SVGs, which `/uploads` rejects |
| `p0-public-views` | fail | seeds Firestore (`workflow-scenarios`) and reads the public views (part 3) |
| `volunteer-checkin` (6) | fail | part 1 kiosk gaps below; the PIN spec also matches two "Set or Reset PIN" fields |
| `browser-compat-cache-recovery` (9) | fail | Firefox and WebKit are not installed here; the Chromium public-schedule case matches both the heading and "Tournament not found" (public views, part 3) |

## Known gaps

- The volunteer front desk (staff check-in PIN, `/checkin-kiosk`) cannot list registrations or players: the
  `volunteer:checkin` principal may not call `listRegistrations` (SEC-08), and `check-in-candidates` needs at
  least 2 characters and returns at most 20 rows. The kiosk list stays empty until a volunteer-scoped list
  exists or the desk becomes search-first. The `volunteer-checkin.spec.ts` kiosk-action tests fail for this reason.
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
  - Public views, public leaderboards and notifications still read Firestore (part 3).
  - The root `package.json` still lists `brackets-manager`: the API workspaces use it on the server.
- Found in the part 1 verification (not fixed here):
  - Player merge: `PlayerMergeView` lists the org roster from the API but still executes the merge through the
    Firebase `executeMerge` callable. The API flow is create, approve and execute a merge request
    (`/merge-requests/**`).
  - The org dashboard counters (`src/stores/dashboard.ts`: pending registrations, players, recent activity) still
    read Firestore, so they show 0 on the local stack.
  - Scorekeepers get 403 from `GET /tournaments/{id}/players` (the spec allows organizers and check-in only), which
    the tournament dashboard and match list call. Still open after part 2 (see above).
  - Signed-in players see no tournaments on `/tournaments` (staff-only list) and cannot open `/register` (see
    self-registration above).
  - The projector ignores `Org` changes (`projectionRequestOf` returns null for them), so `/public/orgs/{slug}`
    keeps the old logo, banner, profile and sponsors until one of the org's tournaments changes.
