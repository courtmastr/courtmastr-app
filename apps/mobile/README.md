# CourtMastr mobile app

One app for **players** and **scorers** (Capacitor + Vue 3 + Ionic Vue). Organizers and admins stay on the web
app. Design: the 2026-11-27 design review and mobile app proposal (owner-approved).

## Modes

How a person enters picks the mode. A person can hold several.

| Mode | Entry | Tabs |
|------|-------|------|
| Guest | Nothing, or a tournament QR / link | Opens the live `/t/:slug` page |
| Player | Sign in (Cognito, or the local dev issuer) | Today, Matches, Me |
| Scorer | Court QR or tournament code + scorer PIN, or a scorekeeper/organizer membership | Score, Me |

## What it reuses

- `packages/api-client`: typed client, **ScoreOutbox** (every tap durable before display, strict per-match
  `seq`, replay on reconnect/foreground, 409 rebase), RealtimeClient.
- `packages/api-types`, `packages/domain` (the pad refuses taps with the same `checkPoint` rules as the API).
- The web app's sign-in providers (`src/services/auth`, aliased as `@web-auth`).
- Volunteer PIN sessions: `POST /public/volunteer-sessions`, refreshed before expiry.

## Pending API endpoints

`src/services/mobileEndpoints.ts` holds the endpoints being added to `api/openapi.yaml` (`listMyMatches`,
`putMyDevice`, `deleteMyDevice`, notification preferences, `selfCheckIn`, `resolveAppLink`). Once the spec
change merges and `npm run api:gen` runs, switch each function to the typed client. Until then a 404 from
`/me/matches` shows a plain "coming soon" card, not an error.

## Run locally

```bash
npm ci
npm run api:dev                                    # local API on :3010
DEMO_DEV_TOKENS=1 DEMO_SECRETS_OUT=/tmp/pins.json npx tsx scripts/seed/demo-api.ts
npm run mobile:dev                                 # http://localhost:3100, proxies /v1 /__dev /ws
```

Open it at phone width. Scorer: "I'm scoring a match", enter a live tournament's ID and the scorekeeper PIN from
the secrets file. Player: sign in as `player@courtmastr.com` with any 8+ character password.

## Native builds

```bash
cd apps/mobile
VITE_BACKEND=aws VITE_API_BASE_URL=https://<api>/v1 VITE_WS_URL=wss://<ws> \
VITE_COGNITO_USER_POOL_ID=... VITE_COGNITO_CLIENT_ID=... VITE_PUBLIC_WEB_ORIGIN=https://<web> npm run build
npx cap sync && npm run cap:ios                   # or cap:android
```

`ios/` and `android/` are committed. iOS uses CocoaPods (the ML Kit scanner has no SPM support) with a 15.5
deployment target; run `pod`/`cap sync` with `LANG=en_US.UTF-8`. Android's Gradle needs JDK 21
(`JAVA_HOME=/opt/homebrew/opt/openjdk@21`); JDK 25 fails.

Push needs an APNs key and an FCM project wired to SNS mobile push on the API side.

## Tests

`npx vitest run apps/mobile/test` (score pad rules, sync chip, wait estimate, scanned codes, my matches, and the
scorer and player stores against a fake API).
