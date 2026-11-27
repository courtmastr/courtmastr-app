# CourtMastr staging: multi-club demo tester guide

Staging app: https://d29e0184zifyr7.cloudfront.net

Three badminton clubs are seeded. Each club is its own org (tenant).
Use them to test tenant isolation, roles, live scoring and public pages.
Several testers can work at once. Each person takes their own login.

Seed: `scripts/seed/demo-api.ts`. Accounts: `scripts/seed/demo-accounts.json`.
Automated checks: `e2e/demo/multi-club.demo.spec.ts` (project `demo-multiclub`).

## 1. Clubs and tournaments

| Club (org slug) | Tournament | State | Events | What to look at |
|---|---|---|---|---|
| Lakeside Badminton Club (`lakeside-badminton`) | Lakeside Spring Open 2026 | Completed | MS (8) | Full bracket, champion |
| | Lakeside Autumn Classic 2026 | **Live** | MD (8 teams) | 3 done, 1 on Court 1 |
| | Lakeside Winter Cup 2027 | Registration open | WS (6), XD (5) | Some entries not checked in |
| Riverside Shuttlers Academy (`riverside-shuttlers`) | Riverside Junior Open 2026 | Completed | WS (8), WD (4 teams) | Two finished brackets |
| | Riverside City Championships 2026 | **Live** | MS pools (12, 3 pools of 4), XD (8 teams) | Pool play mid-way, 3 on court |
| | Riverside New Year Smash 2027 | Registration open | WS (5), MD (4 teams) | Check-in work pending |
| Summit Smash Badminton Club (`summit-smash`) | Summit Masters 2026 | Completed | MD pools then knockout | Pool standings plus knockout |
| | Summit Grand Prix 2026 | **Live** | MS, WS, MD, WD, XD (XD round robin) | 4 matches on court, 8 courts |
| | Summit Winter League 2027 | Draft | none yet | Must not be public |

Public pages: `/t/<tournament-slug>`, for example `/t/summit-grand-prix-2026`.
Club pages: `/v1/public/orgs/<org-slug>/tournaments`.

## 2. Logins

All emails are fake (`example.com`). Passwords live in SSM, never in chat.
Get one: `aws ssm get-parameter --with-decryption --name /courtmastr/staging/demo/<key>-password --query Parameter.Value --output text --profile courtmastr-staging`

| Key | Email | Club | Role |
|---|---|---|---|
| `admin` | demo.admin@example.com | all | Platform admin |
| `outsider` | tester.outsider@example.com | none | Signed in, no memberships |
| `lakeside-owner` | lakeside.owner@example.com | Lakeside | Org admin |
| `organizer` | demo.organizer@example.com | Lakeside | Org organizer |
| `lakeside-scorer` | lakeside.scorer@example.com | Lakeside | Scorekeeper, live tournament only |
| `lakeside-checkin` | lakeside.checkin@example.com | Lakeside | Check-in, live tournament only |
| `riverside-owner` | riverside.owner@example.com | Riverside | Org admin |
| `riverside-organizer` | riverside.organizer@example.com | Riverside | Org organizer |
| `riverside-scorer` | riverside.scorer@example.com | Riverside | Scorekeeper, live tournament only |
| `riverside-checkin` | riverside.checkin@example.com | Riverside | Check-in, live tournament only |
| `summit-owner` | summit.owner@example.com | Summit | Org admin |
| `summit-organizer` | summit.organizer@example.com | Summit | Org organizer |
| `summit-scorer` | summit.scorer@example.com | Summit | Scorekeeper, live tournament only |
| `summit-scorer2` | summit.scorer2@example.com | Summit | Second scorekeeper (same-match tests) |
| `summit-checkin` | summit.checkin@example.com | Summit | Check-in, live tournament only |

Volunteer PINs (no account needed) for each live tournament:
`/courtmastr/staging/demo/<club>-scorekeeper-pin` and `/courtmastr/staging/demo/<club>-checkin-pin`.
Use them on `/tournaments/<id>/scoring-access` and `/tournaments/<id>/checkin-access`.
Each re-seed rotates these PINs (section 4): fetch them again from SSM after a re-seed.

**Suggested split for a group session:** one tester per club owner, one per scorekeeper, one outsider.
Nobody shares a login. Then concurrent tests are real.

## 3. Test cases

Expected "denied" means 403 or 404 from the API, or no data in the UI.
`Auto` names the Playwright test that covers the case.

### A. Seed sanity

| ID | Steps | Expected | Auto |
|---|---|---|---|
| TC-01 | Sign in as `admin`. Open Tournaments. | Each club shows completed, live and upcoming tournaments. | TC-01 |
| TC-02 | Open each live tournament's match control. | At least one match is in progress on a court. | TC-02 |

### B. Cross-org isolation

| ID | Steps | Expected | Auto |
|---|---|---|---|
| TC-10 | Sign in as each club owner and organizer. Open Tournaments and the org switcher. | Only their own club and its tournaments. | TC-10, TC-50 |
| TC-11 | As `riverside-owner`, paste a Summit tournament URL (`/tournaments/<summit id>`). | Access denied or not found. No data flashes. | TC-10 |
| TC-12 | As `riverside-owner`, try to add a court, change state or add a member in Summit (API or URL). | Denied. Summit data unchanged. | TC-12 |
| TC-13 | As `lakeside-scorer`, open a Summit live match scoring URL and submit a score. | Denied. Match stays in progress. | TC-13 |
| TC-14 | Sign in as `outsider`. | No orgs, no tournaments. Deep links are denied. | TC-14 |
| TC-15 | As `summit-owner`, search players. | Only Summit players appear. | manual |

### C. Roles inside a club

| ID | Steps | Expected | Auto |
|---|---|---|---|
| TC-20 | As `riverside-scorer`, open the live tournament. Try settings, courts, staff. | Can view and score. Settings, courts and staff are blocked. | TC-20 |
| TC-21 | As `summit-checkin`, open registrations, then try to score. | Can check players in. Scoring is blocked. | TC-21 |
| TC-22 | As `summit-scorer`, open Summit Masters 2026 (completed). | Denied. Volunteers only see their own tournament. | TC-22 |
| TC-23 | As `summit-owner`, try to create a new club (org). | Denied. Only the platform admin creates clubs. | TC-23 |
| TC-24 | As `summit-owner`, create a tournament in Summit. | Allowed. It appears only under Summit. Delete it after. | manual |
| TC-25 | As `riverside-organizer`, move a registration-open entry to checked in. | Allowed. Check-in history shows the action. | manual |

### D. Concurrent live scoring

| ID | Steps | Expected | Auto |
|---|---|---|---|
| TC-30 | Three testers (`lakeside-scorer`, `riverside-scorer`, `summit-scorer`) score their live matches at the same time. | All succeed. No cross-talk between clubs. | TC-30 |
| TC-31 | `summit-scorer` and `summit-scorer2` open the same in-progress match. Both add a point within a second. | One write wins. The other sees a conflict and reloads. No silent overwrite. | TC-31 |
| TC-32 | While TC-30 runs, a fourth tester watches each public page. | Scores update within about a minute (polling). | manual |
| TC-33 | Finish a live match. | Winner advances in the bracket. Next match becomes ready. | manual |
| TC-34 | Volunteer PIN scoring: open scoring-access with the club PIN on a phone. | Scores the match without an account. Wrong PIN is refused. | manual |

### E. Public pages

| ID | Steps | Expected | Auto |
|---|---|---|---|
| TC-40 | Signed out, open `/t/<slug>` for each live tournament. | Page loads. No emails or phone numbers anywhere. | TC-40, TC-43 |
| TC-41 | Signed out, open `/t/summit-winter-league-2027`. | Not found. Drafts are private. | TC-41 |
| TC-42 | Open each club's public tournament list. | Only that club's tournaments. | TC-42 |
| TC-44 | On a phone, open a live public page. Switch tabs: schedule, bracket, standings. | Readable, no horizontal scroll, pools show standings. | manual |

### F. Accounts

| ID | Steps | Expected | Auto |
|---|---|---|---|
| TC-99 | Every login in section 2 signs in. | All succeed. | TC-99 |

## 4. Re-seeding and resetting

Re-seed: add the `seed-staging-demo` label to the staging PR.
The run seeds, keeps existing passwords, then runs the `demo-multiclub` checks.
Volunteer PINs are not kept: every re-seed sets new ones for each live tournament, so read the current PINs
from SSM (`/courtmastr/staging/demo/<club>-scorekeeper-pin` and `<club>-checkin-pin`, see section 2) after each run.
Existing tournaments are kept, so live matches keep any scores testers added.

To reset one tournament: delete it in the app as the club owner, then re-run the seed.
The seed recreates any tournament it cannot find by name.

Run the checks yourself:

```bash
# Local stack (starts api + vite, seeds automatically)
npx playwright test --project=demo-multiclub

# Staging
DEMO_BASE_URL=https://d29e0184zifyr7.cloudfront.net \
DEMO_COGNITO_CLIENT_ID=<SPA client id> \
DEMO_PASSWORDS_JSON='{"admin":"...","riverside-owner":"..."}' \
npx playwright test --project=demo-multiclub
```

The staging checks write only scores that equal the current ones (version bumps only).
They never change tournament data otherwise.
