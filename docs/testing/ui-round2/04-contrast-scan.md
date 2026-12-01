# UI round 2: contrast and accessible-name scan

Item 27 (issue #303) asked for an automated axe scan. axe-core is not a dependency and none was added. Instead,
`scripts/testing/contrast-scan.mjs` drives the repo's Playwright Chromium and checks:

- **Text contrast (WCAG 1.4.3).** Every visible element with its own text: the computed text colour against the
  effective background. The probe walks up the ancestors to the first opaque background and composites alpha on the
  way, including Vuetify's tonal underlays (`.v-chip__underlay`, `.v-btn__underlay`, ...). A gradient contributes
  every colour stop and the text is judged against the worst one. The threshold is 4.5:1, or 3:1 for large text
  (24px+, or 18.66px+ bold).
- **Accessible names.** Chromium's own accessibility tree (`Accessibility.getFullAXTree`), so the name is the one a
  screen reader gets. Buttons, checkboxes, comboboxes, text boxes, sliders, switches, radios and tabs with an empty
  name are reported. Disabled controls are left out.
- **Headings.** Pages without exactly one `h1`.
- **Tap targets at phone width.** Buttons, pager buttons and field clear icons under 44px (R4).

## How to run it

Local stack (in-memory API, any password of valid length signs in):

```bash
API_PUBLIC_URL=http://localhost:3000 npm run api:dev
VITE_BACKEND=local npx vite --port 3000 --strictPort
DEMO_DEV_TOKENS=1 DEMO_SECRETS_OUT=<temp file outside the repo> npx tsx scripts/seed/demo-api.ts

SCAN_BASE_URL=http://localhost:3000 \
SCAN_EMAIL=<organizer account> SCAN_PASSWORD=<password> \
SCAN_PLAYER_EMAIL=<account with no staff role> \
SCAN_SLUG=summit-grand-prix-2026 SCAN_OUT=<report.md> \
node scripts/testing/contrast-scan.mjs
```

The accounts come from `scripts/seed/demo-accounts.json`: an org organizer for the staff pages and the
no-membership account for the player dashboard. Credentials are read from the environment and never written to the
report. `PW_CHROMIUM_PATH` sets the browser; it defaults to `/opt/pw-browsers/chromium` when that file exists.

Pages, each at 1440px and 390px: login, the public page `/t/<slug>` (schedule, pools, standings and bracket tabs),
tournament list, tournament dashboard, Categories, Registrations, Match Control, Check-in, Leaderboard, Account
(staff and player) and the player dashboard.

**Themes.** The app has no light/dark switch, and staff and player pages always render in the light theme. The
public page `/t/<slug>` is light too. Only two reachable screens use the dark theme (`TournamentPublicShell`): the
public player view `/tournaments/<id>/player` and the Hall of Champions. The scan covers them as the dark theme.

## Result

| | Before (master b7034e8) | After |
|---|---|---|
| Contrast failures (page views x elements) | 197 | 0 |
| Distinct failing styles | 36 | 0 |
| Unnamed controls (counted) | 54 | 0 (the 12 Vuetify wrappers are fixed too, see Remaining) |
| Page views without exactly one h1 | 2 (Categories) | 0 |
| Tap targets under 44px on the listed staff screens | 0 | 0 |

### What was fixed

| Failure (before) | Fix |
|---|---|
| Tonal chips and alerts in green, orange, red and amber: text on a 12% tint of itself, 4.0-4.4:1 ("Ready", "Live", "In play", "0 ready", "Backlog", "Carry Forward", "State: Live", check-in progress) | Theme tokens in `src/plugins/vuetify.ts`: success Green 800 `#166534`, warning Orange 800 `#9A3412`, secondary and accent Amber 800 `#92400E`, error Red 700 `#B91C1C`. The status tokens that matched them were updated too. Each measures 5.0:1 or better on its own tint and 6.5:1 or better under white text. |
| Nav section labels ("Day Of", 11px) 3.35:1 | `AppNavigation.vue`: `rgba(0,0,0,0.6)` instead of 0.45 |
| Active nav item text on its gradient tint, 2.6-4.3:1 | `AppNavigation.vue`: each failing `--cm-accent` darkened just enough to clear 4.6:1 on its active tint (hue kept) |
| Category status figures on a mid-grey box (3.1-4.1:1) | `CategoryRegistrationStats.vue`: the box used `surface-variant` (dark grey `#424242` in this theme) at 0.26. It is now `on-surface` at 0.05. |
| Match Control stat labels, progress label and toolbar subtitle in `#94A3B8` (2.4-2.6:1) | `MatchControlView.vue`: slate 600 `#475569` on the tinted stat cells, slate 500 `#64748B` on white |
| Dashboard category progress fraction `#94A3B8` (2.45:1) | `CategoryProgressPanel.vue`: `#64748B` |
| Public page panel helper texts at 0.4-0.5 opacity (2.5-3.3:1) | `PublicPagePanel.vue`: 0.7 opacity |
| Contextual action hints 4.49:1 | `ContextualNavigation.vue`: 0.65 opacity instead of 0.55 |
| Dark shell: `.text-grey` (`#64748B`) on the dark surface, 3.1:1 | `style.scss`: `#94A3B8` under `.v-theme--courtmasterDarkTheme` |
| Dark shell: tonal primary button text ("Share Feedback") 4.2:1 | Dark theme primary Blue 400 `#60A5FA`, with `on-primary` `#0F172A` so filled buttons keep 7:1 |
| Registrations: select-all checkbox unnamed at 390px | Vuetify's mobile table header draws its own select-all checkbox with no slot and no name. On phones the table hides that header and renders a `thead` row with a checkbox named "Select all registrations" and the visible text "Select all". The desktop header checkbox has the same name. Sorting on phones uses the Sort filter above the table. |
| Registrations and Leaderboard: row expand chevrons unnamed | `item.data-table-expand` slot: "Details for {participant}", with `aria-expanded` |
| Leaderboard: "Min matches" slider unnamed | `aria-label="Minimum matches"` |
| Match Control at 390px: the view toggle buttons lose their text and had no name | `aria-label` "Command Center view" and "All matches view", with `aria-pressed` |
| Categories: no `h1` | The existing "Categories (n)" heading is now the `h1` (same `text-h6` look) |

The public page `/t/<slug>` had no failures before or after. The public page rules still hold: no side stripe wider
than 1px, no gradient text and no purple-to-blue gradient were added.

**Tap targets.** The 24x24 clear icons and 36px pagers from the retest are already 44px on master: the phone rules
in `src/style.scss` (`.v-pagination .v-btn.v-btn--icon` and `.v-field__clearable > .v-icon`) came with the round 2
fix. The scan measured no pager, clear icon or button under 44px on the listed staff screens at 390px.

### Remaining

None as of 2026-12-01:

- **Vuetify combobox wrappers.** Vuetify 3.11 puts `role="combobox"` (with the menu's aria-haspopup, aria-expanded
  and aria-controls) on each select's `.v-field` wrapper as well as on its focusable, named `<input>`.
  `src/plugins/comboboxWrappers.ts` removes those attributes from the wrapper app-wide, including the data-table
  items-per-page select, and keeps them removed when the menu sets them again. The input stays the single named
  combobox. Naming the wrapper instead would have announced every select twice under the same name, and broken
  e2e locators.
- **EN/ES language toggle:** now 44px wide on phones (#373).
- `e2e/a11y-staff-screens.spec.ts` checks, at 1280px and 360px, that the tournament dashboard, Registrations, Match
  Control and Check-in have no unnamed control and one `h1` each. It reads Chromium's accessibility tree (no axe-core
  dependency).

### Not counted

- **Disabled controls** (WCAG 1.4.3 exempts them): the disabled alert switches on the Account page, which only say
  that alerts are set in the app, and the disabled "Sign In" button before the form is filled, and the disabled "Check In" and
  "Undo last check-in" buttons on Check-in when nothing is selected.
- **Text over images:** none on these pages. Gradients are measured against their worst colour stop instead of being
  skipped.
- **Limits of the probe:** text positioned over a sibling (not an ancestor) is judged against its ancestors. Element
  `opacity` below 1 is not applied to the text colour. Icons (font glyphs) are not text and are not measured. In the
  scan environment the Material Design Icons font did not load, so icons were invisible, but this does not affect
  text or names.

## Raw reports

### Before fixes (master b7034e8)

Widths: 1440, 390. Generated by `node scripts/testing/contrast-scan.mjs`.

| Page | Width | Theme | Text checked | Contrast fails | Not counted | Unnamed controls | h1 count | Tap targets < 44px |
|---|---|---|---|---|---|---|---|---|
| Login | 1440 | light | 17 | 0 | 1 | 0 | 1 | - |
| Public page (schedule) | 1440 | light | 61 | 0 | 0 | 0 | 1 | - |
| Public page (pools) | 1440 | light | 61 | 0 | 0 | 0 | 1 | - |
| Public page (standings) | 1440 | light | 61 | 0 | 0 | 0 | 1 | - |
| Public page (bracket) | 1440 | light | 51 | 0 | 0 | 0 | 1 | - |
| Tournament list | 1440 | light | 34 | 2 | 0 | 0 | 1 | - |
| Tournament dashboard | 1440 | light | 130 | 15 | 0 | 0 | 1 | - |
| Categories | 1440 | light | 154 | 25 | 0 | 0 | 0 (needs 1) | - |
| Registrations | 1440 | light | 163 | 19 | 0 | 14 | 1 | - |
| Match Control | 1440 | light | 318 | 21 | 0 | 1 | 1 | - |
| Check-in | 1440 | light | 63 | 6 | 2 | 0 | 1 | - |
| Leaderboard | 1440 | light | 130 | 6 | 0 | 10 | 1 | - |
| Public player view (dark shell) | 1440 | dark | 17 | 4 | 0 | 0 | 1 | - |
| Hall of champions (dark shell) | 1440 | dark | 22 | 1 | 0 | 0 | 1 | - |
| Account (staff) | 1440 | light | 19 | 0 | 2 | 0 | 1 | - |
| Player dashboard | 1440 | light | 10 | 1 | 0 | 0 | 1 | - |
| Account (player) | 1440 | light | 16 | 0 | 2 | 0 | 1 | - |
| Login | 390 | light | 17 | 0 | 1 | 0 | 1 | 2 |
| Public page (schedule) | 390 | light | 61 | 0 | 0 | 0 | 1 | 0 |
| Public page (pools) | 390 | light | 61 | 0 | 0 | 0 | 1 | 0 |
| Public page (standings) | 390 | light | 61 | 0 | 0 | 0 | 1 | 0 |
| Public page (bracket) | 390 | light | 46 | 0 | 0 | 0 | 1 | 0 |
| Tournament list | 390 | light | 33 | 2 | 0 | 0 | 1 | 0 |
| Tournament dashboard | 390 | light | 124 | 15 | 0 | 0 | 1 | 0 |
| Categories | 390 | light | 147 | 25 | 0 | 0 | 0 (needs 1) | 0 |
| Registrations | 390 | light | 193 | 19 | 0 | 16 | 1 | 0 |
| Match Control | 390 | light | 301 | 18 | 0 | 3 | 1 | 0 |
| Check-in | 390 | light | 61 | 6 | 2 | 0 | 1 | 0 |
| Leaderboard | 390 | light | 94 | 6 | 0 | 10 | 1 | 0 |
| Public player view (dark shell) | 390 | dark | 17 | 4 | 0 | 0 | 1 | 2 |
| Hall of champions (dark shell) | 390 | dark | 22 | 1 | 0 | 0 | 1 | 2 |
| Account (staff) | 390 | light | 18 | 0 | 2 | 0 | 1 | 0 |
| Player dashboard | 390 | light | 9 | 1 | 0 | 0 | 1 | 0 |
| Account (player) | 390 | light | 15 | 0 | 2 | 0 | 1 | 0 |

Totals: 197 contrast failures in 36 distinct styles, 54 unnamed controls, 2 page views without exactly one h1.

#### Contrast failures by style

| Element | Text | Colour on background | Ratio (needs) | Size | Seen on |
|---|---|---|---|---|---|
| `span.nav-section-label` | Day Of | #8C8C8C on #FFFFFF | 3.35 (4.5) | 11px bold | Tournament dashboard @1440, Categories @1440, Registrations @1440, Match Control @1440 +8 (48x) |
| `div.v-chip__content` | Ready | #15803D on #E3F0E8 | 4.27 (4.5) | 10px | Registrations @1440, Match Control @1440, Registrations @390, Match Control @390 (30x) |
| `span.cp-row__fraction (in .v-card)` | 6 / 28 | #94A3B8 on #F8FAFC | 2.45 (4.5) | 10px | Tournament dashboard @1440, Tournament dashboard @390 (10x) |
| `div.v-chip__content` | In play | #15803D on #DDEBE5 | 4.09 (4.5) | 10px | Categories @1440, Categories @390 (10x) |
| `span.status-value.text-success (in .v-card-text)` | 8 | #15803D on #C9CACC | 3.06 (4.5) | 14px | Categories @1440, Categories @390 (10x) |
| `span.status-value.text-info (in .v-card-text)` | 8 | #0369A1 on #C9CACC | 3.62 (4.5) | 14px | Categories @1440, Categories @390 (10x) |
| `span.status-value.text-primary (in .v-card-text)` | 8 | #1D4ED8 on #C9CACC | 4.09 (4.5) | 14px | Categories @1440, Categories @390 (10x) |
| `div.v-chip__content` | 0 ready | #C2410C on #F8E8E2 | 4.35 (4.5) | 10px | Tournament dashboard @1440, Match Control @1440, Tournament dashboard @390, Match Control @390 (6x) |
| `div.v-chip__content` | Roster Registration closed | #C2410C on #DAD7CB | 3.59 (4.5) | 10px | Registrations @1440, Registrations @390 (6x) |
| `div.v-list-item-title` | Tournaments | #2F68DD on #DFE9FE (gradient stop) | 4.16 (4.5) | 13px bold | Tournament list @1440, Tournament dashboard @1440, Tournament list @390, Tournament dashboard @390 (4x) |
| `div.v-list-item-title` | Registrations | #198F60 on #D7EFE5 (gradient stop) | 3.38 (4.5) | 13px bold | Registrations @1440, Check-in @1440, Registrations @390, Check-in @390 (4x) |
| `span.v-btn__content` | Share Feedback | #3B82F6 on #142442 | 4.2 (4.5) | 12px | Public player view (dark shell) @1440, Hall of champions (dark shell) @1440, Public player view (dark shell) @390, Hall of champions (dark shell) @390 (4x) |
| `div.v-chip__content` | Live | #15803D on #E3F0E8 | 4.27 (4.5) | 12px | Tournament list @1440, Tournament list @390 (2x) |
| `div.text-body-2.font-weight-medium.mb-3 (in .v-card-text)` | Use Match Control to assign courts and c | #15803D on #DDEBE5 | 4.09 (4.5) | 14px | Tournament dashboard @1440, Tournament dashboard @390 (2x) |
| `div.pub-panel__meta (in .v-card-text)` | Updates automatically. Last update 20m a | #808692 on #F1F5F9 | 3.34 (4.5) | 11px | Tournament dashboard @1440, Tournament dashboard @390 (2x) |
| `div.pub-panel__section-sub (in .v-card-text)` | Placeholder slots shown on the public pa | #808692 on #F1F5F9 | 3.34 (4.5) | 11px | Tournament dashboard @1440, Tournament dashboard @390 (2x) |
| `div.pub-panel__tbd-empty (in .v-card-text)` | No TBD entries yet | #979CA6 on #F1F5F9 | 2.51 (4.5) | 12px | Tournament dashboard @1440, Tournament dashboard @390 (2x) |
| `div.v-list-item-title` | Categories | #CA4B87 on #F9E2EC (gradient stop) | 3.51 (4.5) | 13px bold | Categories @1440, Categories @390 (2x) |
| `span.text-subtitle-1.font-weight-bold (in .v-card-text)` | State: Live | #15803D on #DDEBE5 | 4.09 (4.5) | 16px bold | Registrations @1440, Registrations @390 (2x) |
| `div.v-list-item-title` | Match Control | #D66A16 on #FCE8D9 (gradient stop) | 2.99 (4.5) | 13px bold | Match Control @1440, Match Control @390 (2x) |
| `span.mc-progress-strip__label (in .v-container)` | 18/52 complete | #94A3B8 on #FFFFFF | 2.56 (4.5) | 11px | Match Control @1440, Match Control @390 (2x) |
| `div.mc-stat-bar__label (in .v-container)` | Courts | #94A3B8 on #FFFFFF | 2.56 (4.5) | 10px | Match Control @1440, Match Control @390 (2x) |
| `div.mc-stat-bar__label (in .v-container)` | Live Now | #94A3B8 on #FFF7ED | 2.41 (4.5) | 10px | Match Control @1440, Match Control @390 (2x) |
| `div.mc-stat-bar__label (in .v-container)` | Free Courts | #94A3B8 on #F0FDF4 | 2.45 (4.5) | 10px | Match Control @1440, Match Control @390 (2x) |
| `div.mc-stat-bar__label (in .v-container)` | In Queue | #94A3B8 on #EFF6FF | 2.36 (4.5) | 10px | Match Control @1440, Match Control @390 (2x) |
| `div.mc-stat-bar__label (in .v-container)` | Complete | #94A3B8 on #F8FAFC | 2.45 (4.5) | 10px | Match Control @1440, Match Control @390 (2x) |
| `div.v-chip__content` | 56 of 56 players checked in · 100% | #15803D on #DDEBE5 | 4.09 (4.5) | 12px | Check-in @1440, Check-in @390 (2x) |
| `div.v-list-item-title` | Leaderboard | #C78922 on #F9EDD8 (gradient stop) | 2.59 (4.5) | 13px bold | Leaderboard @1440, Leaderboard @390 (2x) |
| `div.v-chip__content` | Carry Forward | #B45309 on #F0E6DF | 4.08 (4.5) | 12px | Leaderboard @1440, Leaderboard @390 (2x) |
| `div.text-h6.text-grey (in .v-card)` | Enter your name to see your schedule | #64748B on #1D283A | 3.12 (4.5) | 20px | Public player view (dark shell) @1440, Public player view (dark shell) @390 (2x) |
| `div.text-body-2.text-grey.mt-2 (in .v-card)` | Type your first or last name in the sear | #64748B on #1D283A | 3.12 (4.5) | 14px | Public player view (dark shell) @1440, Public player view (dark shell) @390 (2x) |
| `span.v-btn__content` | View full tournament schedule instead | #64748B on #1D283A | 3.12 (4.5) | 14px | Public player view (dark shell) @1440, Public player view (dark shell) @390 (2x) |
| `div.v-list-item-title` | Overview | #2D6FE0 on #DDE8FA (gradient stop) | 3.81 (4.5) | 13px bold | Player dashboard @1440, Player dashboard @390 (2x) |
| `span.mc-toolbar__sub.hidden-sm-and-down (in .v-container)` | Summit Grand Prix 2026 | #94A3B8 on #FFFFFF | 2.56 (4.5) | 12px | Match Control @1440 (1x) |
| `div.v-chip__content` | Backlog | #DC2626 on #FBE5E5 | 4.01 (4.5) | 12px | Match Control @1440 (1x) |
| `span.ml-1.text-caption (in .v-chip__content)` | 4/8 | #DC2626 on #FBE5E5 | 4.01 (4.5) | 12px | Match Control @1440 (1x) |

#### Controls without an accessible name

| Role | Element | Seen on |
|---|---|---|
| combobox | `div.v-field.v-field--active.v-field--appended (in .v-text-field)` | Registrations @1440, Match Control @1440, Leaderboard @1440, Registrations @390, Match Control @390, Leaderboard @390 |
| button | `button[type=button].v-btn.v-btn--icon.v-btn--density-default (in .v-data-table__td)` | Registrations @1440, Leaderboard @1440, Registrations @390, Leaderboard @390 |
| slider | `div.v-slider-thumb.v-locale--is-ltr (in .elevation-0)` | Leaderboard @1440, Leaderboard @390 |
| combobox | `div.v-field.v-field--appended.v-field--variant-underlined (in .v-text-field)` | Registrations @390 |
| checkbox | `input[type=checkbox] (in .v-text-field)` | Registrations @390 |
| button | `button[type=button].v-btn.v-btn--active.v-btn--flat (in .mc-toolbar)` | Match Control @390 |
| button | `button[type=button].v-btn.v-btn--flat.v-btn--density-compact (in .mc-toolbar)` | Match Control @390 |

#### Pages without exactly one h1

| Page | Width | h1 found |
|---|---|---|
| Categories | 1440 | none |
| Categories | 390 | none |

#### Tap targets under 44px (phone widths)

| Element | Label | Size | Seen on |
|---|---|---|---|
| `button.v-btn.v-btn--active.v-btn--flat.v-btn--density-compact` | EN | 36x44 | Login @390, Public player view (dark shell) @390, Hall of champions (dark shell) @390 |
| `button.v-btn.v-btn--flat.v-btn--density-compact.v-btn--size-small` | ES | 36x44 | Login @390, Public player view (dark shell) @390, Hall of champions (dark shell) @390 |

#### Not counted

| Reason | Element | Example text | Times |
|---|---|---|---|
| disabled control | `label.v-label.v-label--clickable` | Match called | 8 |
| disabled control | `span.v-btn__content` | Sign In | 6 |

### After fixes

Widths: 1440, 390. Generated by `node scripts/testing/contrast-scan.mjs`.

| Page | Width | Theme | Text checked | Contrast fails | Not counted | Unnamed controls | h1 count | Tap targets < 44px |
|---|---|---|---|---|---|---|---|---|
| Login | 1440 | light | 17 | 0 | 1 | 0 | 1 | - |
| Public page (schedule) | 1440 | light | 61 | 0 | 0 | 0 | 1 | - |
| Public page (pools) | 1440 | light | 61 | 0 | 0 | 0 | 1 | - |
| Public page (standings) | 1440 | light | 61 | 0 | 0 | 0 | 1 | - |
| Public page (bracket) | 1440 | light | 51 | 0 | 0 | 0 | 1 | - |
| Tournament list | 1440 | light | 34 | 0 | 0 | 0 | 1 | - |
| Tournament dashboard | 1440 | light | 130 | 0 | 0 | 0 | 1 | - |
| Categories | 1440 | light | 154 | 0 | 0 | 0 | 1 | - |
| Registrations | 1440 | light | 163 | 0 | 0 | 4 | 1 | - |
| Match Control | 1440 | light | 318 | 0 | 0 | 1 | 1 | - |
| Check-in | 1440 | light | 63 | 0 | 2 | 0 | 1 | - |
| Leaderboard | 1440 | light | 130 | 0 | 0 | 1 | 1 | - |
| Public player view (dark shell) | 1440 | dark | 17 | 0 | 0 | 0 | 1 | - |
| Hall of champions (dark shell) | 1440 | dark | 22 | 0 | 0 | 0 | 1 | - |
| Account (staff) | 1440 | light | 22 | 0 | 2 | 0 | 1 | - |
| Player dashboard | 1440 | light | 10 | 0 | 0 | 0 | 1 | - |
| Account (player) | 1440 | light | 19 | 0 | 2 | 0 | 1 | - |
| Login | 390 | light | 17 | 0 | 1 | 0 | 1 | 2 |
| Public page (schedule) | 390 | light | 61 | 0 | 0 | 0 | 1 | 0 |
| Public page (pools) | 390 | light | 61 | 0 | 0 | 0 | 1 | 0 |
| Public page (standings) | 390 | light | 61 | 0 | 0 | 0 | 1 | 0 |
| Public page (bracket) | 390 | light | 46 | 0 | 0 | 0 | 1 | 0 |
| Tournament list | 390 | light | 33 | 0 | 0 | 0 | 1 | 0 |
| Tournament dashboard | 390 | light | 124 | 0 | 0 | 0 | 1 | 0 |
| Categories | 390 | light | 147 | 0 | 0 | 0 | 1 | 0 |
| Registrations | 390 | light | 193 | 0 | 0 | 4 | 1 | 0 |
| Match Control | 390 | light | 301 | 0 | 0 | 1 | 1 | 0 |
| Check-in | 390 | light | 61 | 0 | 2 | 0 | 1 | 0 |
| Leaderboard | 390 | light | 94 | 0 | 0 | 1 | 1 | 0 |
| Public player view (dark shell) | 390 | dark | 17 | 0 | 0 | 0 | 1 | 2 |
| Hall of champions (dark shell) | 390 | dark | 22 | 0 | 0 | 0 | 1 | 2 |
| Account (staff) | 390 | light | 21 | 0 | 2 | 0 | 1 | 0 |
| Player dashboard | 390 | light | 9 | 0 | 0 | 0 | 1 | 0 |
| Account (player) | 390 | light | 18 | 0 | 2 | 0 | 1 | 0 |

Totals: 0 contrast failures in 0 distinct styles, 12 unnamed controls, 0 page views without exactly one h1.

#### Controls without an accessible name

| Role | Element | Seen on |
|---|---|---|
| combobox | `div.v-field.v-field--active.v-field--appended (in .v-text-field)` | Registrations @1440, Match Control @1440, Leaderboard @1440, Registrations @390, Match Control @390, Leaderboard @390 |

#### Tap targets under 44px (phone widths)

| Element | Label | Size | Seen on |
|---|---|---|---|
| `button.v-btn.v-btn--active.v-btn--flat.v-btn--density-compact` | EN | 36x44 | Login @390, Public player view (dark shell) @390, Hall of champions (dark shell) @390 |
| `button.v-btn.v-btn--flat.v-btn--density-compact.v-btn--size-small` | ES | 36x44 | Login @390, Public player view (dark shell) @390, Hall of champions (dark shell) @390 |

#### Not counted

| Reason | Element | Example text | Times |
|---|---|---|---|
| disabled control | `label.v-label.v-label--clickable` | Match called | 8 |
| disabled control | `span.v-btn__content` | Sign In | 6 |
