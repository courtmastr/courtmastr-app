# Spec 01: Live scores slice

Planner spec for the builder. Base: `master` after PR 326 merges. One PR, branch off master.
Status of facts: every file and line below was read on master at `62a1f73` on 2026-11-30.

## 1. Goal

A scorer's tap reaches every viewer's screen in under 2 seconds (p95), never over 5.
Viewers: public page, TV board, stream overlays, mobile player view.
No always-on resource. Polling of the CDN read models stays as first load and fallback.

## 2. What already exists (do not rebuild)

| Piece | Where | State |
| --- | --- | --- |
| Public live ticket (HMAC, tournament-bound, 10 min to connect, 2 connections) | `services/api/src/realtime/live-ticket.ts`, `handlers/public/createLiveTicket.ts` | Built, behind `PUBLIC_WS_ENABLED`, **off** |
| Public projection on the socket (`PublicMatch`, `PublicStandings`, court without `externalRefs`) | `services/realtime/src/broadcaster.ts` | Built |
| Ticket auth and channel authz (`public-ticket`) | `services/realtime/src/auth.ts` | Built |
| Browser client with reconnect, version drop, coalescing | `packages/api-client/src/realtime.ts` (`RealtimeClient`) | Built |
| Public store takes a ticket and subscribes | `src/stores/publicTournament.ts:334` `startLiveTicket` | Built, but on an event it only **refetches the CDN copy** |
| All public, TV, overlay and OBS views read that one store | `usePublicTournament` in `src/features/public/views`, `src/features/overlay/views`, `src/features/obs/views` | No view change needed |

Why it is slow today: flag off, so viewers poll. Poll chain is projector window 5 s, rebuild, CDN max-age 5 to 15 s, poll interval 3 to 15 s. Even with the flag on, an event triggers a refetch of that same stale copy.

## 3. Design in one paragraph

Turn the flag on. The store applies each socket event's payload in place, guarded by match `version`. Polled copies can never overwrite a newer live copy. On connect and reconnect the client sends `since`; the server replays public matches changed since then straight from the table, so catch-up does not depend on the CDN. The broadcaster stops waiting 1 s to batch, and caches the name index so a point costs one item, not a tournament read.

Latency budget: API write 300 ms, stream to Lambda 300 ms, build and post 300 ms, client flush 50 ms. Target p95 about 1 s.

## 3a. Premium gating (RamC, 2026-11-30)

Live push to viewers is a paid feature. Everyone else stays on the saved-page path, made faster.

| Tier | Viewers get | Delay |
| --- | --- | --- |
| Premium (`liveScores` entitlement on) | Socket push, same as staff screens | p95 under 2 s |
| Standard | Saved pages, polled | About 5 to 8 s for live scores after the tuning below (today 10 to 17 s for scores, about 40 s for the schedule page) |

**Entitlement**

- `Organization.entitlements.liveScores: boolean`, default false. Optional per-tournament override `Tournament.entitlements.liveScores: boolean | null` (null inherits). Both are written by `platform:admin` only. Organizers can read them.
- Resolver `liveScoresEnabled(tournament, org)` in `services/api/src/realtime/entitlements.ts`: tournament override, else org value, else false. Org-less legacy tournaments use the override only.
- No payment code in this slice. Billing later flips the same flag. Record every change in the audit log.
- `PUBLIC_WS_ENABLED` stays as the global kill switch above the entitlement.

**Gate points (all three are required)**

1. `createLiveTicket`: not entitled answers `404 LIVE_SCORES_NOT_ENABLED`.
2. `subscribe` and replay for a ticket connection: re-check the entitlement; not entitled answers `FORBIDDEN_CHANNEL`. A downgrade takes effect within the ticket's life.
3. Broadcaster: skip public subscribers of a tournament that is not entitled (cache the answer 60 s in the warm Lambda).

Staff and volunteer connections are never gated.

**Free venue displays (RamC, 2026-11-30 19:20Z)**

TV boards, the schedule display, stream overlays and OBS views get live push on every tournament, premium or not. Only phone and web viewers' push is premium. A display proves itself with an organizer-issued display key, never the public ticket.

- Item `TOURN#t / DISPLAY#<displayId>`: `{id, label, keyHash, createdBy, createdAt, revokedAt?}`. The key is 32 random bytes, shown once, stored as a SHA-256 hash.
- Routes (`tournament:organizer`, `org:admin`, `platform:admin`; audited): `listDisplays`, `createDisplay` `{label}` returning the key once, `revokeDisplay`, under `/tournaments/{tournamentId}/displays`.
- Limit: `freeDisplayLimit` active displays per tournament, default 2, changed by `platform:admin` only through the entitlements route. Over the limit answers `409 DISPLAY_LIMIT`. Premium tournaments have no limit.
- `createLiveTicket` accepts an optional body `{displayKey}`. A valid, unrevoked key gets a ticket with claim `d: displayId`, whatever the entitlement. The ticket id is derived from the display id, so every connection of one display shares one slot counter.
- Connections per display: 4 (one OBS machine runs several overlay sources). Constant `MAX_CONNECTIONS_PER_DISPLAY`; public tickets stay at 2.
- Gate points 2 and 3 pass a connection whose stored principal carries a display id that is still active. Revoking a display stops delivery within 60 s.
- Displays receive the same public projection as any viewer. No staff data.
- Rate limit `createLiveTicket` with a display key by key hash, 10 per minute, so a leaked key cannot fan out.

Client:

- Display URLs carry the key in the fragment: `...?view=display#dk=<key>`, and the same on `/overlay/...` and `/obs/...`. The fragment never reaches the server or CDN logs. The store reads it once, keeps it in memory, and sends it in the ticket request.
- `OverlayLinksView.vue` becomes the place to manage displays: create, label, copy link, revoke, and "2 of 2 free displays used".
- A display URL without a key on a standard tournament falls back to polling, as today.
- Mobile app and normal public pages never send a display key.

**Client**

- `PublicTournament` gains `liveScores: boolean`. The store calls `startLiveTicket` only when it is true, so standard pages never ask for a ticket.
- Mobile player view: `MyMatchTournament` gains `liveScores: boolean`; subscribe only when true.
- Organizer settings: a read-only "Live scores: Premium / Standard" row in `TournamentSettingsView.vue`. Super admin org page: a switch.

**Standard path tuning (cheap, no new resource)**

- Projector stream window 5 s becomes 2 s (`modules/courtmastr/functions.tf:292`).
- `live` and `courts` read models: CDN max-age 5 s becomes 2 s; `match` stays 3 s. Poll intervals in `INTERVAL_MS` follow the max-age.
- Measure with the harness (`--standard`) and report p50, p95, max. No pass gate; the number goes to RamC.
- If the projector rebuild itself takes over 2 s at 300 matches, report it. Do not restructure the projector in this slice.

## 4. Contract changes (OpenAPI first)

Edit `api/openapi.yaml`, then `npm run api:lint` and `npm run api:gen`, commit generated output.

0. Entitlements: `Organization.entitlements` and `Tournament.entitlements` (`{liveScores}`), `PublicTournament.liveScores`, `MyMatchTournament.liveScores`. New `PUT /organizations/{orgId}/entitlements` (`setOrgEntitlements`) and `PUT /tournaments/{tournamentId}/entitlements` (`setTournamentEntitlements`), `platform:admin` only, audited. `createLiveTicket` documents `404 LIVE_SCORES_NOT_ENABLED`.

1. `components.schemas.WsSubscribe`: add optional `since` (`string`, `format: date-time`). Description: "Replay matches changed after this instant, as `matchUpdated` events, after the `subscribed` ack. Older than 15 minutes answers `resync`."
2. `components.schemas.MatchSnapshot`: add optional `version` (`integer`). Same meaning as `PublicMatch.version`.
3. `createLiveTicket` `x-courtmastr-rate-limit`: `limit: 10` becomes `limit: 120` (still `key: ip`, 60 s). Reason: a venue shares one NAT address.
4. `x-websocket` prose: remove "off by default" wording; state that public viewers get live events and fall back to polling. Add `limits.maxPublicFanoutPerEvent: 1500`.

No new routes. No DynamoDB key or item changes.

## 5. Server changes

### 5.1 `services/realtime/src/gateway.ts` (replay on subscribe)

- `ClientMessage` gains `since?: string`.
- After the `subscribed` ack, when `since` parses:
  - If `now - since > 15 min`: send `resync` (`{tournamentId, hint: 'since too old'}`) and stop.
  - Else load the tournament's matches with the function behind `listMatches` `updatedSince` (`services/api/src/matches/match-list.ts:50`). Export a small loader from `@courtmastr/services-api` if none is exported.
  - `tournament/{t}` channel: every match with `updatedAt > since`. `match/{t}/{m}` channel: that match only.
  - Send one `matchUpdated` per match, `reason: 'other'`, oldest first. Staff and volunteer get `matchToApi(ms)`. Ticket connections get `toPublicMatch(index, ms)`.
  - Cap 200 events. Over the cap send one `resync` instead.
- Move the event-body builders shared with the broadcaster into one module (`services/realtime/src/events.ts`). Two copies of the public projection is a PII risk.

### 5.2 `services/realtime/src/broadcaster.ts`

- **Index cache.** Add `indexCache?: Map<string, {index, loadedAtMs}>` to `BroadcasterOptions`; create it at module scope in `lambda.ts` so warm invocations share it. `toPublicMatch` for `matchUpdated` may use an index up to 30 s old. `standingsEvent` and the court `currentOf` lookup always load fresh (they read current matches) and refresh the cache.
- **Fan-out cap.** At most `PUBLIC_FANOUT_CAP` (env, default 1500) public subscribers per event per channel. Log one `warn` with channel and count when the cap cuts. Staff and volunteers are never capped. This bounds message cost under abuse.
- **Timing log.** One `info` per batch: `{events, sent, buildMs, postMs, oldestRecordAgeMs}`. `oldestRecordAgeMs` is now minus the stream record's `ApproximateCreationDateTime`; carry it through `changesOf` if `TableChange` lacks it.
- Leave `POST_CONCURRENCY` at 50. Raise to 100 only if the 200-viewer test misses.

### 5.3 `services/projector/src/serializers.ts`

- `toMatchSnapshot` copies `version` from the `PublicMatch`.

### 5.4 Infra (`infra/terraform/aws`)

- `modules/courtmastr/functions.tf:304`: broadcaster `batching_window_seconds = 1` becomes `0`. Fix the variable description in `modules/stream-consumer/variables.tf:38`. Projector stays 5.
- `envs/staging/main.tf` and `envs/prod/main.tf`: pass `public_ws_enabled = true` to `module "courtmastr"`. Prod changes nothing until the next manual prod deploy.
- Broadcaster Lambda env: `PUBLIC_FANOUT_CAP = "1500"`.
- No provisioned concurrency, no new resource. Stream polling by Lambda is not billed, so window 0 adds no idle cost.

### 5.5 Local dev

- `services/api/dev/server.ts` already takes `publicWsEnabled`. Make `npm run api:dev` default it on, and `.env.development` set `VITE_PUBLIC_WS_ENABLED=true`, so local runs match staging.

## 6. Web client changes

### 6.1 New pure module `src/stores/publicLivePatch.ts`

No Vue imports. Exported functions, all returning new objects only when something changed:

- `isPublicMatch(x): x is PublicMatch` (has string `id`, `player1`, `player2`, `status`).
- `newer(incoming, held): boolean`: true when `held` is absent or `incoming.version > (held.version ?? -1)`.
- `toSnapshot(pm): MatchSnapshot`: client twin of `toMatchSnapshot` (same field list).
- `patchSchedule(schedule, pm)`, `patchLive(items, pm)`, `patchCourts(courts, pm)`, `patchMatchMap(matches, pm)`, `patchParticipantSchedules(map, pm)`, `patchBracket(bracket, pm)`, `patchSnapshot(snapshot, pm)`. Each replaces the entry with the same `id` when `newer`.
- `patchLive` also inserts a match that became in-progress and drops one that left the live set. Mirror the projector's `live` filter in `services/projector/src/build.ts`; name the source line in a comment.
- `mergeLive(model, liveById)`: runs the matching patch for every held live match. Used when a poll answer lands.

### 6.2 `src/stores/publicTournament.ts`

- State: `liveById = new Map<string, {match: PublicMatch, receivedAt: number}>()`, `lastEventAt: string | null`.
- `startLiveTicket`:
  - Subscribe with `since = new Date((lastEventAt ? Date.parse(lastEventAt) : Date.now()) - 60_000).toISOString()`. `RealtimeClient` needs a per-subscription `since` getter; add `since?: () => string | undefined` to `RealtimeSubscription` and send it in `sendSubscribe`, on first subscribe and on every resubscribe.
  - `coalesceMs: 50` for this client.
  - `onEvents(events)`: call new `applyLiveEvents(events)`. No refetch.
  - `onResync`: `refresh()` all tracked models (unchanged behaviour).
  - Ticket failure (429, network): retry with backoff 30 s, 60 s, 120 s, cap 5 min, while the store is open. A 404 `LIVE_TICKETS_DISABLED` stops retrying.
- `applyLiveEvents`:
  - `matchUpdated`: guard with `isPublicMatch`; if `newer` than `liveById` copy, store it and run every patch on `schedule`, `liveMatches`, `courts`, `matches`, `participantSchedules`, `brackets[*]`, `snapshot`. Set `lastEventAt` from the envelope `sentAt` (expose it on the event in `parseEnvelope`) and `lastUpdatedAt`.
  - `standingsUpdated`: if `standings[scopeKey]` is tracked and the event's `computedAt` is later, replace it.
  - `courtUpdated`: update that court's name, status and `currentMatch` in `courts`; keep `nextMatch` from the polled copy.
  - Do not widen staff types. Narrow `event.match` with the guard inside the store.
- `load()` poll path: pass each fresh model through `mergeLive` before assigning.
- Evict a `liveById` entry when a polled copy has `version >=` it, or after 10 minutes.
- Visibility: hidden for over 2 minutes calls `stopLiveTicket()`. Visible again calls `startLiveTicket` and `refresh()`.
- Poll intervals stay as they are. They are the fallback.

### 6.3 Views

No edits expected. If a view caches a derived copy outside the store, fix that view only. Any edit under `src/features/public/` loads the `public-page-polish` skill first.

## 7. Mobile player view (`apps/mobile`)

- `src/stores/player.ts`: for each distinct `tournament.slug` in `matches` with a match not final (max 3), take a live ticket (`POST /public/tournaments/{slug}/live-tickets`) and subscribe to `tournament/{id}` with `since`.
- On `matchUpdated` for a `matchId` the player holds: refetch `/me/matches`, debounced 300 ms, at most once per second. The API read is uncached, so this stays inside the target.
- `MatchDetailView.vue` shows games from the refetched match; no separate state.
- App backgrounded: close the client. Foreground: reconnect and refetch.
- Ticket 404 or failure: keep today's behaviour silently.
- Reuse `RealtimeClient` and `wsUrl` as `stores/scorer.ts:162` does.

## 8. Tests

Write the tests first. Run only the touched suites while iterating.

**Unit (`tests/unit/publicLivePatch.test.ts`)**
- Each patch replaces by id when version is higher, and returns the same reference when not.
- `patchLive` inserts on start, removes on complete.
- `mergeLive` keeps a live copy over an older polled copy, and yields to a newer polled copy.
- `toSnapshot` field list equals the server's `toMatchSnapshot` (fixture from `tests/fixtures/publicReadModels.ts`).

**Unit (`tests/unit/publicTournamentStore.live.test.ts`)**, fake `WebSocket`
- 50 point events update `schedule`, `liveMatches`, `courts`, tracked `matches` with zero HTTP fetches.
- A poll answer with a lower version does not regress the score.
- Out-of-order events: lower version dropped.
- Reconnect sends `since` 60 s before the last event.
- Ticket 429 schedules a retry; 404 does not.
- Hidden over 2 minutes closes the socket; visible reopens and refreshes.

**Realtime (`services/realtime/test/realtime.test.ts`)**
- Subscribe with `since`: ticket connection receives `PublicMatch` for changed matches only, after the ack, oldest first.
- Replay body for a ticket has no key outside the `PublicMatch` schema (validate with `componentValidators`).
- `since` older than 15 min yields `resync`. Over 200 matches yields `resync`.
- Index cache: two point batches within 30 s call `loadTournamentSource` once; a completion batch loads fresh.
- Fan-out cap: 1600 public and 5 staff subscribers, staff all delivered, public capped at 1500, one warn.
- Spec parity test still passes (`CHANNEL_AUTHZ` against `x-websocket`).

**API (`services/api/test/e7-realtime.test.ts`, authz matrix)**
- `createLiveTicket` rate limit is 120 per minute per IP.
- A ticket for tournament A cannot subscribe to tournament B (exists; keep green).

**Projector**
- `toMatchSnapshot` carries `version`; bracket and snapshot fixtures updated.
- `PublicTournament.liveScores` follows the resolver.

**Entitlement**
- Resolver: override on, override off, inherit on, inherit off, org-less.
- Not entitled: ticket 404, subscribe `FORBIDDEN_CHANNEL`, broadcaster sends nothing to a public subscriber. Staff still receive.
- Downgrade while connected: the next event is not delivered to public subscribers.
- Authz matrix: only `platform:admin` can set either flag; an org admin gets 403.
- Store: `liveScores: false` makes no ticket request.

**Displays**
- A display key on a standard tournament gets a ticket and receives events; the same page without the key gets none.
- Third display on a standard tournament answers `DISPLAY_LIMIT`; premium has no limit.
- Fifth connection on one display is refused (4429). A revoked display gets no further events.
- A key for tournament A cannot get a ticket for tournament B. A wrong key answers 404, same as no key.
- Only organizers and above can create or revoke; the key is never returned by `listDisplays`.
- The key never appears in a request URL (assert in the store test).

**e2e (`e2e/p0-public-live.spec.ts`, local API)**
- Scorer scores a point over HTTP; public schedule page shows it within 2 s with no `/v1/public/.../live` request in between.
- `context.setOffline(true)` for 10 s, score 3 points and complete the match, back online: final result shown within 5 s.

## 9. Measurement harness

`scripts/testing/live-latency.mjs`, Node 22 and the installed Playwright. No new dependency (Node has global `WebSocket`).

- Config from environment only: `BASE_URL`, `API_URL`, `TOURNAMENT_SLUG`, `MATCH_ID`, scorer credential variables. Never CLI arguments for secrets.
- Screens: public schedule page, TV board (`?view=display`), court overlay (`/overlay/:tournamentId/court/:courtId`).
- Per screen, 50 taps, one every 3 s, through `scorePoint`. `t0` is taken just before the request is sent. `t1` is when the DOM shows the new score (`page.waitForFunction`). Same machine, same clock.
- Modes: `--taps`, `--drop` (30 s offline, 3 points and one completion while offline, assert caught up within 5 s and the result is present), `--viewers 200` (100 tickets, 2 sockets each, opened over 60 s; record receive time per socket per tap).
- Output: JSON file plus a table of p50, p95, max per screen. Exit code 1 when a gate misses.
- Also print the broadcaster's `buildMs`, `postMs`, `oldestRecordAgeMs` percentiles from CloudWatch Logs Insights for the run window.

## 10. Staging gate (slice exit)

1. After merge and staging deploy, confirm `POST /v1/public/tournaments/{slug}/live-tickets` answers 201.
2. Open the app: public page, TV board, one overlay, mobile player view. Score from the scorer pad. Watch each move.
3. Run the harness against staging.

| Measure | Pass when |
| --- | --- |
| Public page, TV board, one overlay, 50 taps each | p95 under 2 s, max under 5 s |
| 30 s dropped connection | Caught up within 5 s of reconnect, no missed result |
| 200 simulated viewers | p95 still under 2 s |
| Idle cost | Terraform plan adds no always-on resource |

3a. Turn the entitlement on for one staging demo org and leave another off. Run the phone and web gates on the premium one. On the standard one confirm a phone opens no socket, and record the measured delay.
3b. On the standard tournament, create two displays and run the TV board and overlay gates through their keyed links. They must meet the same 2 s target.
4. Attach the JSON results to the PR and the thread.
5. If the 2 s target fails after sections 5 and 6 are in, stop and report the per-stage numbers. Do not add provisioned concurrency without RamC.

## 11. Risks and notes

- **Payment is not in this slice.** A platform admin flips the flag by hand until billing exists.
- **Standard tuning raises projector runs** on busy days (window 2 s). Still zero when idle.
- **Cost scales with audience, for premium tournaments only.** About 200 viewers on an 8-court day is roughly 0.4 million messages an hour, near $0.40 an hour, plus Lambda time. Zero when nobody watches. The fan-out cap bounds abuse.
- **Cold start.** First tap after idle may take 1 to 2 s more. Inside the 5 s ceiling; do not warm the function.
- **Stale names for 30 s.** The index cache can show an old player or court name on a point event. The next poll corrects it.
- **Ticket limit behind venue NAT.** 120 per minute per address; the client retries, and polling covers the gap.
- **`reason` on replayed events is `other`.** Clients must not animate from `reason`.
- **Security review required.** This touches a public credential path, a rate limit and infra. One security pass per the review process.
- **Race test** not needed: no court, person or schedule write changes.

## 12. Out of scope

Match Control screens, check-in, Call to Court UI (spec 02). Staff screens' realtime. Push notifications. Any production change.
