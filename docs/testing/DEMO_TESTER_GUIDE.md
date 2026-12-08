# CourtMastr staging: multi-club demo tester guide

Staging app: https://d29e0184zifyr7.cloudfront.net

Three badminton clubs are seeded. Each club is its own org (tenant).
Use them to test tenant isolation, roles, live scoring and public pages.
Several testers can work at once. Each person takes their own login.

Seed: `scripts/seed/demo-api.ts`. Accounts: `scripts/seed/demo-accounts.json`.
Automated checks: `e2e/demo/multi-club.demo.spec.ts` (project `demo-multiclub`).

Staging runs the latest `master` (it redeploys after CI passes on every merge).
Staging is for testing only. Never enter real player names, emails or phone numbers.

## 0. For an external QA team

**Access.** Testers do not get AWS access. The owner reads each password from SSM and sends it
through a password manager or another private channel, one login per tester. Never in email or chat.
Give the QA lead the volunteer PINs the same way, after each re-seed.

**Who uses which login.** One tester per club owner and organizer, one per scorekeeper, one per check-in
volunteer, one `outsider`. The QA lead may get `admin` (platform admin) to create new clubs (section 5, flow 1).

**Ground rules.**
- Passwords need at least 8 characters. Sign-up email codes come from Cognito's default sender (low daily cap).
- A suspended club is read-only: its pages load, but every change is refused. That is expected.
- Test the seeded clubs freely. Create new tournaments with a `QA-` prefix so they are easy to find and delete.
- Live scores on public pages update by polling, within about a minute. The first score after a long idle can be slow.
- The phone app is not on staging yet. Test scoring and check-in on a phone browser instead.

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

Re-seed: GitHub Actions > **AWS staging** > **Run workflow** on `master` (write access needed).
A same-repo PR with the `seed-staging-demo` label does the same for that PR's code.
The run seeds, keeps existing passwords, then runs the `demo-multiclub` checks.
Volunteer PINs are not kept: every re-seed sets new ones for each live tournament, so read the current PINs
from SSM (`/courtmastr/staging/demo/<club>-scorekeeper-pin` and `<club>-checkin-pin`, see section 2) after each run.
Existing tournaments are kept, so live matches keep any scores testers added.
Each live tournament gets a match back on court if none is in play. A live tournament with no matches left to play
is completed, archived and rebuilt fresh (its public `/t/<slug>` gets a new suffix; the run summary lists the new slugs).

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

## 5. End-to-end test plan (manual)

Run these flows in order, on a laptop (1440 wide) and on a phone (390 wide).
Each flow names the login to use. Record pass or fail per step, and file a bug for each failure (section 6).

| # | Flow | Login | Steps | Expected |
|---|---|---|---|---|
| 1 | Create a club | `admin` | Super admin > Orgs > create `QA <name> Club`. Add the tester's own login as org admin. | Club appears. The new admin sees only that club. |
| 2 | Create a tournament | org admin or organizer | Tournaments > Create. Name `QA-<date>-<initials>`. Add MS, WS, MD, XD. Set courts and dates. | Saved. Shows under this club only. Settings and categories editable. |
| 3 | Registrations | organizer | Add 8+ entries per event by hand and by import. Try a duplicate and a bad email. Approve some, withdraw one. | Counts are right. Duplicates and bad emails are refused with a clear message. |
| 4 | Self registration | signed out, then `outsider` | Open the tournament register link. Register. | Entry shows as pending for the organizer. |
| 5 | Check-in | `*-checkin` login, then check-in PIN, then kiosk | Check players in from the desk, from `/checkin-access` with the PIN, and from the self check-in kiosk. Undo one. | Status updates everywhere. History tab shows who did what. |
| 6 | Seeding and draws | organizer | Seed entries. Generate a knockout draw, a pool draw and a round robin. Regenerate one before play starts. | Brackets are correct, with byes in the right places. No duplicate players. |
| 7 | Scheduling | organizer | Open the planner. Auto-schedule. Move a match. Check player rest between matches. | No player is on two courts at once. Rest gaps are respected. |
| 8 | Start and match control | organizer | Start the tournament. In match control, call next matches to courts, start, delay and reassign. | Courts fill in order. "Call next" explains why when it is greyed out. |
| 9 | Scoring by account | `*-scorer` | Score a match point by point to the end. Correct a wrong point. Try an illegal score. | Game and match rules hold (21, win by 2, cap 30). Winner advances. |
| 10 | Scoring by PIN | scorekeeper PIN, on a phone | Open `/tournaments/<id>/scoring-access` or the court QR code. Enter the PIN. Score a match. Try a wrong PIN. | Scores without an account. A wrong PIN is refused. |
| 11 | Two scorers, one match | `summit-scorer`, `summit-scorer2` | Both add a point within a second. | One write wins. The other sees a conflict and reloads. Nothing is lost silently. |
| 12 | Pools to knockout | organizer | Finish all pool matches. Advance to the knockout. | Standings and tie-breaks are right. The right players advance. |
| 13 | Public and live pages | signed out, phone and laptop | Open `/t/<slug>`: schedule, bracket, standings, live. | Readable, no sideways scroll, no emails or phones shown. Scores update within a minute. |
| 14 | Displays and overlays | organizer | Tournament > Overlays. Open a court overlay, the board, the ticker and the OBS scoreboard on a second screen. | They show the live match and update without a reload. |
| 15 | Finish and results | organizer | Complete every match. Open results, champions and reports. Archive the tournament. | Champions are right. The tournament leaves the active list. |
| 16 | Permissions | each role | Try what each role must not do: scorer changes settings, check-in scores, outsider opens a deep link, one club opens another's URL. | Denied, with no data flashing on screen (section 3). |
| 17 | Account basics | any | Sign out and in. Change the password. Try a 7-character password. | Works. Short passwords are refused. |

Clean up: delete your `QA-` tournaments at the end of each round, or ask the owner to re-seed.

## 6. Bug report template

One bug per report. File as a GitHub issue with the label `qa-staging`, or in the team tracker.

```text
Title: [Area] Short summary of what goes wrong
Severity: S1 blocker | S2 major | S3 minor | S4 cosmetic
Flow / test ID: e.g. Flow 9 or TC-31
Login used: key only, e.g. summit-scorer (never the password)
Device and browser: e.g. iPhone 15, Safari 18 / Windows 11, Chrome 131
Screen width: e.g. 390 / 1440
URL: full staging URL
Time (UTC): when it happened

Steps to reproduce:
1.
2.
3.

Expected:
Actual:
Reproducible: always | sometimes (x of y) | once
Attachments: screenshot or screen recording; browser console errors if any
```

Severity guide:
- **S1 blocker:** data lost or wrong (scores, results, brackets), a role sees another club's data, or a core flow cannot finish.
- **S2 major:** a core flow works only with a workaround, or a wrong result that a user would notice.
- **S3 minor:** a non-core feature fails, or a confusing message.
- **S4 cosmetic:** layout, spelling, alignment.

Never paste passwords, PINs or tokens in a bug report.
