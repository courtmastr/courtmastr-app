# Seed Scripts

Both seeds go through the CourtMastr API as real users, so seeding also exercises sign-in, permissions and validation.

| File | What it seeds | Run |
|---|---|---|
| `api-e2e.ts` | Users, orgs, tournaments, categories, courts, players, registrations, members and volunteer PINs for the local E2E suite. | `npm run api:dev`, then `npx tsx scripts/seed/api-e2e.ts` |
| `demo-api.ts` | Three demo clubs with tournaments in mixed states, for staging or the local API. | Local: `npm run api:dev`, then `DEMO_DEV_TOKENS=1 npx tsx scripts/seed/demo-api.ts`. Staging runs it from the "AWS staging" workflow. |
| `demo-accounts.json` | The demo accounts `demo-api.ts` and the staging workflow create. | Data only. |

`npm run api:seed` seeds the local API with its own default data (`services/api`).

Env: `API_URL` (default `http://127.0.0.1:3010`). See the header of each file for the other variables.
