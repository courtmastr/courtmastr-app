# Spec 06: Slice 6, screen polish from the platform

Planner spec for the builder. Base: current `master`. This slice is SPA work plus two small server pieces. It does not depend on slices 3b, 4b or 5 and can run beside them, as long as only one builder edits a given screen at a time.
Read first: the delivery plan row "6. Screen polish from the platform", and the "Screen checklist" and "UI scorecard" tabs of the comparison doc (rows 5, 6, 7, 11, 26 and features P13, P14, P17).
Load `ui-ux-pro-max` first, then the Vue and Pinia skill for the file. Material Design and Vuetify components only.

## 1. Goal

Five admin screens take the calmer look of the platform rewrite, on the AWS app's logic. One theme pass makes cards, chips and tables consistent. The on-screen defects found on staging are fixed.

Done when each of the five screens matches its platform counterpart in before and after screenshots, the contrast scan passes, and the staging walk in section 6 passes.

## 2. Design decisions (made here, do not reopen)

1. **No logic moves.** Stores, API calls and rules stay. A screen changes layout, components and copy only, except where section 3 names a small feature.
2. **One set of patterns, built once, used five times.** Add them first (PR 6a), then restyle screens with them. No per-screen one-off styles.
3. **The reference is the screenshot set** in the comparison doc ("Screenshots" tab). The builder does not need the platform repository.
4. **Staff invite is a link, not an email.** There is no email service in the stack and none is added. Adding a member by email creates a pending membership; the screen shows a copy-link. The person signs in with that email and the membership becomes active. Sending email is out of scope.
5. **Court order is a stored number** the organizer sets by drag. It reuses `Court.number`; no new field.
6. **Player import switches to the existing bulk route** (`upsertOrgPlayers` or the tournament equivalent; confirm which one the roster uses). No new import route.
7. **Tablet first for staff screens** (1024 by 768), then desktop, then phone. Every screen must work at 360 wide without sideways scroll.

## 3. Screens

| # | Screen | File today | Change |
|---|---|---|---|
| 1 | Courts | `src/features/tournaments/views/CourtsView.vue`, `components/CourtManagement.vue`, `CourtCard.vue` | Each card shows name, state band (same five bands as Match Control from spec 02), current match and next planned match. Drag to reorder. Maintenance asks for a reason in a dialog, never a browser pop-up. Venue courts from spec 03 3a: show the venue name once above the grid |
| 2 | Players | `src/features/players/views/PlayersListView.vue`, `PlayerMergeView.vue` | The platform's directory table: name, entries, contact, bib, status. A "Possible duplicates (n)" chip above the table that opens the merge review. Two people with the same name show a second line (email or club) so staff can tell them apart. Import uses the bulk route with one progress bar |
| 3 | Registrations | `src/features/registration/views/RegistrationManagementView.vue` | The six large tiles become one strip of count chips that also filter. Filters get full labels. The table starts in the first screen at 768 high |
| 4 | Organizer bracket | `src/features/brackets/components/BracketView.vue`, `DoubleEliminationBracket.vue`, `SmartBracketView.vue` | Match number and best-of label on every box. Empty slots are named ("Winner of M5", "2nd Pool A"). Delete `SmartBracketView.vue` and its route if it is still blank for knockout divisions; confirm no other caller first |
| 5 | Organization staff | `src/features/org/views/OrgProfileView.vue` | Split into tabs: Profile, Branding, Staff, Partner keys. Staff tab: table of members with role chip and status (active, pending), "Add staff" dialog (email, role), copy-link for pending rows, remove with confirm. The Save button uses the primary filled style |

## 4. Server pieces

1. **Pending org membership** (decision 4). `addOrgMember` already takes a member; check whether it accepts an email with no user yet. If not: contract first, add `status: 'active' | 'pending'` to the member and an `email` on pending rows; a pending row becomes active on the first authenticated request from a verified email that matches. This touches permissions, so it gets the security review. If `addOrgMember` already binds by email, only the screen changes.
2. **Court reorder.** If no route sets `Court.number` for several courts at once, add `reorderCourts` (`PUT .../courts/order`, body `{courtIds}`), organizer only, one transaction.

Nothing else on the server.

## 5. Pull requests

### 6a. Theme pass and shared patterns

- `src/plugins/vuetify.ts`: component defaults for `VCard` (flat, 1 px outline in the theme's outline colour, no black borders), `VChip` (tonal, small), `VDataTable` (comfortable density, sticky header), `VBtn` (primary filled for the main action, text for the rest), `VTabs`. Keep the palette; do not rename colours.
- New shared components under `src/components/common/`: `StatusBandCard.vue` (card with a coloured top band and a label), `CountChipStrip.vue` (count chips that filter), `EmptyState.vue`, `PageHeader.vue` (title, one primary action, overflow menu). Search first: reuse anything that already exists under those names.
- Remove hard-coded border and colour styles from the five screens' components as they move to the defaults.
- Run `scripts/testing/contrast-scan.mjs` in light and dark.

### 6b. Courts, players, registrations

Screens 1 to 3 and server piece 2.

### 6c. Bracket and organization staff

Screens 4 and 5 and server piece 1.

### 6d. On-screen defects

| Defect | Where | Fix |
|---|---|---|
| After a deploy, a normal load shows the old app until a hard reload | `vite.config.ts` PWA plugin (`registerType: 'autoUpdate'`) | Make the new worker take over (`skipWaiting`, `clientsClaim`) and show a "New version, reload" snackbar when a controller change happens while a page is open. Never reload by itself while a scoring page has unsent points |
| Settings shows rest 15 when the stored value is 0 | `src/features/tournaments/views/TournamentSettingsView.vue:604,642` (`|| 15`) | Use `?? 15`. Check the same pattern on the other numeric settings in that file |
| Two `blob:` requests blocked by the content security policy on the public page | Find the blocked source in the console on staging first | Fix the source if the page can avoid `blob:`; widen the policy in Terraform only if it cannot, and only for that directive |
| App bar overflows at phone width | The admin shell | Collapse secondary actions into the overflow menu under 600 px |
| Row actions on the super admin list are unlabelled icons | `src/features/super/` | Tooltips and `aria-label` on each |
| Winner labels clipped in the correction dialog | Covered by spec 04 4b; skip if already fixed | |

## 6. Tests and staging gate

- Unit: `CountChipStrip` filters; court reorder emits the new order; the pending member row shows copy-link; settings keeps 0.
- e2e: update `p0-court-management.spec.ts`, the registration and player specs for the new selectors. One new spec for the organization Staff tab (add, pending, sign in as that email, active).
- Authz: `npm run test:authz` if either server piece adds a route.
- Screenshots: before and after of each of the five screens at 1024 by 768 and 360 by 800, light theme, in the PR.
- Staging walk: open each of the five screens on a tablet-sized window and a phone-sized window; reorder two courts and reload; filter registrations by a chip; open a knockout bracket and read the empty slot names; add a staff member by email and accept from a second browser; deploy again and confirm the reload prompt appears without a hard reload.

## 7. Risks

- **Theme defaults change every screen**, not only the five. Take full-page screenshots of Match Control, scoring, check-in and the public page before and after 6a and fix regressions in the same PR.
- **Public page rules.** Anything under `src/features/public/` follows the `public-page-polish` skill; the theme pass must not change public page tokens.
- **Screen collisions with other builders.** Courts (spec 03 3c) and the correction dialog (spec 04 4b) are being edited elsewhere. Rebase before starting each screen, and take Courts last if 3c is still open.
- **Service worker change** can strand an offline scorer. Test with queued points before and after an update.

## 8. Out of scope

Email or SMS. Guest self-registration (RamC's policy call, not made). Settings split into tabs, quick-create, printable draws, the web "my matches" page, percent-complete pills, Hall of Champions shell: all are checklist items outside the five screens named in the delivery plan. They can become a follow-up slice.
