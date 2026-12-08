## Run a tournament end to end

This walkthrough runs a small singles event from creation to final result, entirely through the API. Use staging and a user token of an organization admin, or a partner key with `manage` scope (partner keys cannot publish the public page, step 10).

Every write below sends `Idempotency-Key: $(uuidgen)`. Commands that change a match also send `If-Match` with the match `version` you last read.

```bash
export CM=https://d29e0184zifyr7.cloudfront.net/v1
export TOKEN='<token>'
export ORG='<organization id>'
h=(-H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json")
```

### 1. Create the tournament

`POST /tournaments`. It starts in state `DRAFT`. Keep the returned `id` as `$T`.

<!-- validate: createTournament -->
```json
{
  "orgId": "01JD7Q6Z7Y8X9W0V1T2S3R4Q5P",
  "name": "QA Spring Open",
  "format": "single_elimination",
  "startDate": "2027-04-10T08:00:00Z",
  "endDate": "2027-04-11T20:00:00Z",
  "timezone": "America/Chicago",
  "location": "Lakeside Sports Hall",
  "settings": { "matchDurationMinutes": 30, "minRestTimeMinutes": 15, "gamesPerMatch": 3, "pointsToWin": 21, "mustWinBy": 2, "maxPoints": 30 }
}
```

### 2. Add a category and courts

`POST /tournaments/$T/categories`, keep the `id` as `$C`:

<!-- validate: createCategory -->
```json
{ "name": "Men's Singles A", "type": "singles", "gender": "men", "ageGroup": "open", "format": "single_elimination", "seedingEnabled": true }
```

`POST /tournaments/$T/courts`, once per court:

<!-- validate: createCourt -->
```json
{ "name": "Court 1", "number": 1 }
```

### 3. Open registration and add players

Move the tournament forward with `POST /tournaments/$T/state-transitions`:

<!-- validate: transitionTournamentState -->
```json
{ "to": "REG_OPEN" }
```

Add each player with `POST /tournaments/$T/players`:

<!-- validate: createTournamentPlayer -->
```json
{ "firstName": "Arjun", "lastName": "Rao", "email": "arjun.rao@example.com", "skillLevel": 7 }
```

Then enter them in the category with `POST /tournaments/$T/registrations` (for doubles, use `"participantType": "team"` and add `partnerPlayerId`):

<!-- validate: createRegistration -->
```json
{ "categoryId": "c_ms_a", "participantType": "player", "playerId": "p_arjun_rao", "seed": 1, "status": "approved" }
```

Bulk alternative: `POST /tournaments/$T/registrations/imports` takes up to 100 rows per call.

### 4. Check players in

Open check-in for the category with `PUT /tournaments/$T/categories/$C/check-in-window`:

<!-- validate: setCategoryCheckInWindow -->
```json
{ "open": true }
```

and check in each registration with `PUT /tournaments/$T/registrations/$R/check-in` and an empty body `{}`.

### 5. Draw the bracket

Close registration and move to seeding with two transitions, `{ "to": "REG_CLOSED" }` then `{ "to": "SEEDING" }`.

`POST /tournaments/$T/categories/$C/bracket` with `{}` draws the category's registrations, using their seeds. Pass `registrationIds` to draw only some of them. A large draw answers `202` with an operation: poll `GET /tournaments/$T/operations/$OP` until `status` is `succeeded`.

Then lock it and go live, one transition at a time: `BRACKET_GENERATED`, `BRACKET_LOCKED`, `LIVE`.

### 6. Schedule (optional)

To plan times and courts, generate a venue day with `POST /tournaments/$T/venue-days/2027-04-10/schedule/generate` and publish it per category with `.../schedule/publish`. You can also skip scheduling and put matches on court as they become ready.

### 7. Put a match on court

List playable matches, and read one to get its `version`:

```bash
curl "$CM/tournaments/$T/matches?categoryId=$C&status=ready" "${h[@]}"
curl -i "$CM/tournaments/$T/matches/$M" "${h[@]}"      # ETag: "3"
```

Assign a court with `PUT /tournaments/$T/matches/$M/court-assignment` and `If-Match: "3"`:

<!-- validate: assignMatchCourt -->
```json
{ "courtId": "ct_court_1" }
```

then start it with `POST /tournaments/$T/matches/$M/start`, the new version in `If-Match`, and body `{}`.

### 8. Score the match

Rally by rally, as a scorer app does, with `POST /tournaments/$T/matches/$M/points`. `seq` counts up from 1 for each match; `delta: -1` undoes a point.

<!-- validate: scorePoint -->
```json
{ "seq": 1, "side": "participant1", "delta": 1, "gameNumber": 1 }
```

When a game reaches a valid final score, confirm it with `POST .../games/complete`:

<!-- validate: completeGame -->
```json
{ "gameNumber": 1 }
```

The game that decides the match completes it, advances the winner and frees the court in one step.

**Or enter final scores at once** with `PUT /tournaments/$T/matches/$M/scores` (organizers and scorekeepers):

<!-- validate: replaceMatchScores -->
```json
{ "scores": [ { "gameNumber": 1, "score1": 21, "score2": 17 }, { "gameNumber": 2, "score1": 21, "score2": 15 } ], "complete": true }
```

### 9. Follow results

- `GET /tournaments/$T/matches?updatedSince=<time>` returns only matches changed since your last poll.
- Partners can poll `GET /orgs/$ORG/events` for every change in the organization.
- When the final is played, finish with `{ "to": "COMPLETED" }`.

### 10. Publish the public page

`POST /tournaments/$T/public-snapshot` (user token) publishes the read-only page at `https://<host>/t/<slug>`. The public API then serves it without authentication, for example `GET /public/tournaments/{slug}`.
