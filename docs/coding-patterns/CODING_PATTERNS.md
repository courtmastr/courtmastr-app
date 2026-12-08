# Coding Pattern Guide — CourtMastr v2

> **Living Document.** Every bug fix MUST add or update a pattern here.
> See [AGENTS.md § 12](../../AGENTS.md) for the Post-Fix Protocol.

---

## How to Use This File

1. **Before writing code** — scan the relevant category below for anti-patterns to avoid.
2. **After fixing a bug** — add a new pattern entry using `TEMPLATE.md` in this directory.
3. **During code review** — use the "Detection" commands to scan for violations.
4. **Ids are unique.** Issue 202 (2026-12-01) renumbered duplicated headings: the earliest-added entry kept its id, the others moved to CP-176 to CP-191. CP-178 had no body (a Firebase build check) and was removed. Retired entries stay for history; their detection is a no-op.

---

## Category: UI / User Experience

### CP-001: No Native Browser Dialogs

| Field | Value |
|-------|-------|
| **Added** | 2025-02-13 |
| **Source Bug** | Zombie Court — native `confirm()` auto-dismissed |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
async function deleteItem(id: string) {
  if (!confirm('Are you sure?')) return;    // ← BLOCKS thread, auto-dismisses, wrong theme
  await store.delete(id);
}
```

**Correct Pattern (✅):**
```typescript
// 1. Add reactive state
const showDeleteDialog = ref(false);
const itemToDeleteId = ref<string | null>(null);

// 2. Split into request + confirm
function requestDelete(id: string) {
  itemToDeleteId.value = id;
  showDeleteDialog.value = true;
}

async function confirmDelete() {
  if (!itemToDeleteId.value) return;
  showDeleteDialog.value = false;
  try {
    await store.delete(itemToDeleteId.value);
    notificationStore.showToast('success', 'Deleted');
  } catch (error) {
    notificationStore.showToast('error', 'Failed to delete');
  }
}
```
```html
<!-- 3. Add v-dialog in template -->
<v-dialog v-model="showDeleteDialog" max-width="400" persistent>
  <v-card>
    <v-card-title>Delete Item?</v-card-title>
    <v-card-text>This cannot be undone.</v-card-text>
    <v-card-actions>
      <v-spacer />
      <v-btn variant="text" @click="showDeleteDialog = false">Cancel</v-btn>
      <v-btn color="error" @click="confirmDelete">Delete</v-btn>
    </v-card-actions>
  </v-card>
</v-dialog>
```

**Detection:**
```bash
grep -rn "confirm(" src/ --include="*.vue" --include="*.ts" | grep -v "//.*confirm"
grep -rn "prompt(" src/ --include="*.vue" --include="*.ts" | grep -v "//.*prompt"
grep -rn "alert(" src/ --include="*.vue" --include="*.ts" | grep -v "//.*alert"
```

**Fix Guide:** [docs/fix/replace-native-dialogs.md](../fix/replace-native-dialogs.md)

---

### CP-176: Court Cards Must Show One Authoritative Status Chip

| Field | Value |
|-------|-------|
| **Added** | 2026-02-21 |
| **Source Bug** | Court cards showed both `READY` and `Ready` simultaneously |
| **Severity** | Medium |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```vue
<!-- Header chip (court-level state) -->
<v-chip>{{ statusLabel }}</v-chip>

<!-- Match-info chip (match-level state) -->
<v-chip>{{ getMatchStatusLabel(match!) }}</v-chip>
```

**Correct Pattern (✅):**
```vue
<!-- Keep one chip only: the court-level state in card header -->
<v-chip>{{ statusLabel }}</v-chip>

<!-- In match body, keep timing/context text only -->
<span v-if="match?.status === 'in_progress'">{{ formatMatchDuration(matchDuration) }}</span>
```

**Rule:** In `CourtCard`, use the header state chip (`LIVE`/`READY`/`FREE`/`BLOCKED`) as the single status indicator. Do not render a second status chip inside `.match-info`.

**Detection:**
```bash
# Violation if both header status and match status chip logic are present together
if rg -q "statusLabel" src/features/tournaments/components/CourtCard.vue && rg -q "getMatchStatusLabel\\(match!?\\)" src/features/tournaments/components/CourtCard.vue; then
  echo "Violation: dual status chips in CourtCard.vue"
fi
```

### CP-184: Fire-and-Forget Router Helpers Must Return `void`, Not `Promise<void>`

| Field | Value |
|-------|-------|
| **Added** | 2026-04-02 |
| **Source Bug** | Player merge UI wiring broke app build because `router.push()` was narrowed to `Promise<void>` |
| **Severity** | Medium |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
const openMerge = (playerId: string): Promise<void> =>
  router.push({ name: 'player-merge', params: { playerId } });
```

**Correct Pattern (✅):**
```typescript
const openMerge = (playerId: string): void => {
  void router.push({ name: 'player-merge', params: { playerId } });
};
```

**Rule:** If a helper is only used from a click handler and does not need the navigation result, make it `void` and explicitly discard `router.push()` with `void`. Only expose/annotate the navigation promise when the caller actually awaits or inspects navigation failures.

**Detection:**
```bash
rg -n "Promise<void>\\s*=>\\s*router\\.push|Promise<void>\\s*=\\s*\\([^)]*\\)\\s*=>\\s*router\\.push" src --glob "*.vue" --glob "*.ts"
```

### CP-181: Queue, Alerts, and Auto-Assign Must Share the Same Assignment Gate

| Field | Value |
|-------|-------|
| **Added** | 2026-03-19 |
| **Source Bug** | Match Control showed draft level matches as ready/assignable while auto-assign correctly refused to place them |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```vue
<ready-queue
  :matches="pendingMatches"
  :enable-assign="true"
/>
```
```ts
const autoAssignableDueMatches = computed(() =>
  pendingMatches.value.filter((match) => canAssignCourtToMatch(match))
);
```

**Correct Pattern (✅):**
```ts
const pendingMatchAssignmentStates = computed(() =>
  pendingMatches.value.map((match) => ({
    match,
    blockers: getMatchAssignBlockers(match),
    isAssignable: getMatchAssignBlockers(match).length === 0,
  }))
);

const assignablePendingMatches = computed(() =>
  pendingMatchAssignmentStates.value
    .filter((state) => state.isAssignable)
    .map((state) => state.match)
);
```
```vue
<ready-queue
  :matches="pendingMatches"
  :can-assign-match="canAssignCourtToMatch"
  :get-assign-blocked-reason="getQueueBlockedReason"
/>
<alerts-panel
  :assignment-gate-summary="assignmentGateSummary"
  :recent-auto-assign-decision="recentAutoAssignDecision"
/>
```

**Rule:** Any queue affordance, blocker alert, manual assign button, and auto-assign watcher must derive from the same match-level gate (`planned time`, `published`, `checked-in`). Never show a green assign action for rows that `canAssignCourtToMatch()` would reject. If a row has multiple blockers, organizer-facing UI must surface all of them instead of hiding check-in behind publish state. If auto-assign skips a blocked due match, preserve that decision in organizer-visible alerts, not only in a toast.

**Detection:**
```bash
rg -n "<ready-queue|:matches=\"pendingMatches\"|:can-assign-match|assignment-gate-summary|recent-auto-assign-decision|getQueueBlockedReason" src/features/tournaments/views/MatchControlView.vue src/features/tournaments/components/AlertsPanel.vue
```

---

### CP-103: Share Links And QR Codes Must Resolve Named Routes, Not Hardcoded Lookalike Paths

| Field | Value |
|-------|-------|
| **Added** | 2026-04-16 |
| **Source Bug** | Tournament dashboard “Share Scoring Link” copied `/tournaments/:id/score` and generated a QR for the public scoring page instead of the scorekeeper access route |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
const scoringUrl = `${window.location.origin}/tournaments/${tournamentId}/score`;
await QRCode.toDataURL(scoringUrl);
```

**Correct Pattern (✅):**
```typescript
const scoringAccessHref = router.resolve({
  name: 'volunteer-scoring-access',
  params: { tournamentId },
}).href;

const scoringUrl = new URL(scoringAccessHref, window.location.origin).toString();
await QRCode.toDataURL(scoringUrl);
```

**Rule:** Any copied link, QR code payload, or share target that represents a router destination must be built from the named route via `router.resolve(...)`, especially when multiple similar paths exist (for example public score pages vs volunteer scoring access). Do not hardcode “close enough” path strings for share surfaces.

**Detection:**
```bash
rg -n 'QRCode\.toDataURL\([^\n]*`/tournaments/.*/score|clipboard\.writeText\([^\n]*`/tournaments/.*/score|window\.location\.origin\}/tournaments/\$\{.*\}/score' src --glob '*.vue' --glob '*.ts'
```

---

## Category: Data Integrity

### CP-185: Workbook Seed Imports Must Apply Authoritative Corrections Before Dedupe And Persist Registration Seeds

| Field | Value |
|-------|-------|
| **Added** | 2026-04-10 |
| **Source Bug** | TNF 2026 Women's Doubles imported 14 teams, dropped corrected roster entries, and lost manual seeds |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
const rawRegistrations = extractRawRegistrations(rows.slice(1));

const parsedRegistration: ParsedRegistration = {
  categoryKey: registration.categoryKey,
  participants,
  entryId: registration.entryId,
};

await addDoc(collection(db, 'tournaments', tournamentId, 'registrations'), {
  teamName,
  playerId,
  partnerPlayerId,
  status: 'approved',
});
```

**Correct Pattern (✅):**
```typescript
const rawRegistrations = [
  ...workbookRegistrations.filter((registration) => registration.categoryKey !== 'WD'),
  ...buildAuthoritativeWomenDoublesRegistrations(),
];

const parsedRegistration: ParsedRegistration = {
  categoryKey: registration.categoryKey,
  participants,
  entryId: registration.entryId,
  seed: registration.seed,
};

await addDoc(collection(db, 'tournaments', tournamentId, 'registrations'), {
  teamName,
  playerId,
  partnerPlayerId,
  status: 'approved',
  seed: registration.seed,
});
```

**Rule:** If a workbook-backed import has known bad or incomplete category rows, replace that category with an authoritative corrected dataset before deduping player identities. When the source includes manual seeding, carry `seed` through parsing and persist it on the registration document.

**Detection:**
```bash
rg -n "buildAuthoritativeWomenDoublesRegistrations|seed: registration.seed|seed: registration.seed,|seed: null" scripts/seed/tnf2026-core.ts
```

### CP-186: Bracket Viewer Inputs Must Be Sorted By Stored `round.number`

| Field | Value |
|-------|-------|
| **Added** | 2026-04-16 |
| **Source Bug** | MCIA 2026 level brackets rendered rounds in the wrong columns because Firestore match docs were consumed in arbitrary order |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
const matches = matchesData || [];

viewer.render({
  stages,
  matches,
  matchGames,
  participants,
}, {
  selector: '#bracket',
});
```

**Correct Pattern (✅):**
```typescript
const data = prepareViewerData({
  stages,
  rounds,
  matches,
  matchGames,
  participants,
});

viewer.render(data, {
  selector: '#bracket',
});
```

**Rule:** `brackets-viewer.js` groups matches by the order their `round_id`s first appear in the `matches` array. When reading bracket docs from Firestore, always sort matches using the persisted `round.number` values before rendering. Do not rely on Firestore document order.

**Detection:**
```bash
if rg -q "viewer\\.render\\(" src/features/brackets/components/BracketsManagerViewer.vue && ! rg -q "prepareViewerData" src/features/brackets/components/BracketsManagerViewer.vue; then
  echo "Violation: BracketsManagerViewer renders Firestore matches without round-order preparation"
fi
```

### CP-067: Mock or Provide Vuetify Display in AppLayout Unit Tests

| Field | Value |
|-------|-------|
| **Added** | 2026-03-13 |
| **Source Bug** | Horizon-2A regression — `useDisplay()` threw "Could not find Vuetify display injection" in `AppLayout` tests |
| **Severity** | Medium |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
// AppLayout uses useDisplay() internally, but test provides no Vuetify injection.
const wrapper = shallowMount(AppLayout, {
  global: {
    stubs: ['v-layout', 'v-main'],
  },
});
```

**Correct Pattern (✅):**
```typescript
// Provide display context in unit tests (mock or real plugin).
vi.mock('vuetify', () => ({
  useDisplay: () => ({ smAndDown: false }),
}));

const wrapper = shallowMount(AppLayout, { /* ... */ });
```

**Rule:** If a component calls `useDisplay()` (or other Vuetify composables using injection), unit tests must either install Vuetify or mock the composable.

**Detection:**
```bash
# Find AppLayout tests and verify they provide display context
rg -n "mount\\(AppLayout|shallowMount\\(AppLayout" tests/unit --glob "*.test.ts"
rg -n "vi\\.mock\\('vuetify'|createVuetify\\(" tests/unit/AppLayout*.test.ts
```

### CP-182: Playwright Login Assertions Must Follow Real Post-Login Routing

| Field | Value |
|-------|-------|
| **Added** | 2026-03-19 |
| **Source Bug** | E2E setup and auth fixtures waited for `/dashboard` even though login redirects to `/tournaments` |
| **Severity** | Medium |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
await page.getByRole('button', { name: 'Sign In' }).click();
await page.waitForURL('/dashboard', { timeout: 15000 });
```

**Correct Pattern (✅):**
```typescript
await page.getByRole('button', { name: 'Sign In' }).click();
await waitForPostLoginLanding(page, 15000);
```

```typescript
export const POST_LOGIN_URL_RE = /\/(dashboard|tournaments)(?:\/?|[?#].*)?$/;

export const waitForPostLoginLanding = async (page: Page, timeout = 15000): Promise<void> => {
  await expect.poll(() => page.url(), { timeout }).toMatch(POST_LOGIN_URL_RE);
};
```

**Rule:** Playwright auth helpers must follow the app's real post-login landing behavior. Do not hard-code `/dashboard` unless the router contract explicitly guarantees it for that role and flow.

**Detection:**
```bash
rg -n "waitForURL\\('/dashboard'|waitForURL\\(\"/dashboard\"" e2e
```

### CP-183: Workflow E2E Must Seed Exact Match State Instead of Skipping on Generic Data

| Field | Value |
|-------|-------|
| **Added** | 2026-03-19 |
| **Source Bug** | Workflow regressions in publish/check-in/auto-assign passed because E2E reused a generic seed and skipped when the right match state was absent |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
const matchCount = await page.locator('.match-item').count();
test.skip(matchCount === 0, 'Seeded data has no scorable matches');
```

**Correct Pattern (✅):**
```typescript
const scenario = await seedAutoAssignWorkflowScenario();

await page.goto(`/tournaments/${scenario.tournamentId}/match-control`);
await expect(page.getByText('Waiting for check-in')).toBeVisible();
await expect(page.getByText('Auto-assign skipped blocked match')).toBeVisible();
```

**Rule:** E2E coverage for CourtMastr workflows must seed the exact Firestore state required for the scenario under test, especially when behavior depends on `match_scores.scheduleStatus`, `plannedStartAt`, level scope, and per-registration `participantPresence`. Avoid runtime skips for core workflow tests when deterministic seeding is feasible.

**Detection:**
```bash
rg -n "test\\.skip\\(.*Seeded data|No scoreable matches|No matches available|No matches ready" e2e
rg -n "participantPresence|scheduleStatus: 'published'|scheduleStatus: 'draft'|plannedStartAt" e2e
```

| Field | Value |
|-------|-------|
| **Added** | 2026-03-14 |
| **Source Bug** | Production deploy shipped `VITE_FIREBASE_*` as `undefined` from a worktree missing `.env.production`, causing `auth/invalid-api-key` |
| **Severity** | Critical |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```bash
# Build/deploy without checking env propagation in current checkout/worktree
npm run build
firebase deploy
```

**Correct Pattern (✅):**
```bash
# Fail fast if Firebase web config is missing/placeholder in this checkout
npm run check:firebase-env
npm run build
npm run deploy
```

```json
{
  "scripts": {
    "check:firebase-env": "node scripts/check-firebase-env.mjs --mode production",
    "build": "npm run check:firebase-env && vue-tsc -b && vite build"
  }
}
```

**Rule:** Production builds/deploys must validate `VITE_FIREBASE_API_KEY`, `VITE_FIREBASE_AUTH_DOMAIN`, `VITE_FIREBASE_PROJECT_ID`, `VITE_FIREBASE_STORAGE_BUCKET`, `VITE_FIREBASE_MESSAGING_SENDER_ID`, and `VITE_FIREBASE_APP_ID` before bundling.

**Detection:**
```bash
# Ensure guard exists in scripts
rg -n "\"check:firebase-env\"|scripts/check-firebase-env\\.mjs" package.json scripts/

# Ensure build is gated by env check
node -e "const p=require('./package.json'); console.log(p.scripts.build.includes('check:firebase-env')?'OK':'MISSING')"
```

### CP-069: Slow Router Guard Tests Need Explicit Timeout Under Aggregate Logged Runs

| Field | Value |
|-------|-------|
| **Added** | 2026-03-14 |
| **Source Bug** | Combined public-route `test:log` run timed out in `router-guards-auth.test.ts` even though the assertions were passing |
| **Severity** | Medium |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
it('bypasses auth for overlay and obs routes', async () => {
  const overlayRoute = await runGuard('/overlay/t1/court/c1', { isAuthenticated: false });
  expect(overlayRoute.type).toBe('allow');
  const obsRoute = await runGuard('/obs/t1/scoreboard', { isAuthenticated: false });
  expect(obsRoute.type).toBe('allow');
});
```

**Correct Pattern (✅):**
```typescript
const ROUTER_GUARD_TEST_TIMEOUT_MS = 15_000;

it('bypasses auth for overlay and obs routes', async () => {
  const overlayRoute = await runGuard('/overlay/t1/court/c1', { isAuthenticated: false });
  expect(overlayRoute.type).toBe('allow');

  const obsRoute = await runGuard('/obs/t1/scoreboard', { isAuthenticated: false });
  expect(obsRoute.type).toBe('allow');
}, ROUTER_GUARD_TEST_TIMEOUT_MS);
```

**Rule:** Router guard tests that dynamically import the full router and traverse overlay/OBS public routes must set an explicit timeout when they are known to approach Vitest's default 5-second limit under aggregate `test:log` runs.

**Detection:**
```bash
rg -n "runGuard\\('/overlay|runGuard\\('/obs" tests/unit/router-guards-auth.test.ts
rg -n "ROUTER_GUARD_TEST_TIMEOUT_MS|, ROUTER_GUARD_TEST_TIMEOUT_MS\\)" tests/unit/router-guards-auth.test.ts
```

### CP-180: Schedule Workflow Must React To Publish Eligibility, Not Just Draft State

| Field | Value |
|-------|-------|
| **Added** | 2026-03-19 |
| **Source Bug** | Level scheduling workflow reopened scheduling instead of publishing, and Match Control auto-assign ignored later publish/check-in changes |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
case 'publish':
  return {
    label: 'Publish Schedule',
    event: 'schedule-times',
  };

watch(
  [() => autoAssignEnabled.value, () => availableCourts.value, () => pendingMatches.value],
  async ([isEnabled, freeCourts, pending]) => {
    const match = pending.find((m) => canAssignCourtToMatch(m));
    // publish/check-in changes never retrigger this watcher
  }
);
```

**Correct Pattern (✅):**
```typescript
case 'publish':
  return {
    label: 'Publish Schedule',
    event: 'publish-schedule',
  };

const autoAssignableDueMatches = computed(() =>
  pendingMatches.value.filter((match) => {
    if (!canAssignCourtToMatch(match)) return false;
    const plannedTime = getMatchScheduleTime(match);
    return Boolean(plannedTime && plannedTime.getTime() <= now + autoAssignDueWindowMs.value);
  })
);

watch(
  [() => autoAssignEnabled.value, () => availableCourts.value, () => autoAssignableDueMatches.value],
  async ([isEnabled, freeCourts, dueMatches]) => {
    const match = dueMatches[0];
    // re-runs when publish/check-in state changes make a match eligible
  }
);
```

**Rule:** Publish-phase CTAs must emit publish actions, and auto-assignment must watch a computed eligibility list that depends on publication and participant check-in state.

**Detection:**
```bash
rg -n "case 'publish'|case 'pool_publish'" src/features/tournaments/components/CategoryRegistrationStats.vue
rg -n "event: 'schedule-times'" src/features/tournaments/components/CategoryRegistrationStats.vue
rg -n "pendingMatches.value|autoAssignableDueMatches" src/features/tournaments/views/MatchControlView.vue
```

### CP-002: Reverse Lookups for Cross-Collection References

| Field | Value |
|-------|-------|
| **Added** | 2025-02-13 |
| **Source Bug** | Zombie Court — court stuck "In Use" after match lost `courtId` |
| **Severity** | Critical |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
// Relying on a single forward link
async function completeMatch(matchId: string) {
  const matchDoc = await getDoc(matchRef);
  const courtId = matchDoc.data()?.courtId;
  if (!courtId) {
    console.warn('No courtId found');  // ← Gives up. Court stays "In Use" forever.
    return;
  }
  await releaseCourt(courtId);
}
```

**Correct Pattern (✅):**
```typescript
async function completeMatch(matchId: string) {
  const matchDoc = await getDoc(matchRef);
  let courtId = matchDoc.data()?.courtId;

  // Fallback 1: Check in-memory state
  if (!courtId) {
    courtId = currentMatch.value?.courtId;
  }

  // Fallback 2: Reverse lookup — query courts that reference this match
  if (!courtId) {
    const courtsRef = collection(db, `tournaments/${tournamentId}/courts`);
    const q = query(courtsRef, where('currentMatchId', '==', matchId));
    const snap = await getDocs(q);
    if (!snap.empty) courtId = snap.docs[0].id;
  }

  if (courtId) await releaseCourt(courtId);
}
```

**Rule:** Any function that transitions state across collections (match ↔ court, player ↔ registration) MUST have at least one fallback mechanism for finding the related document.

**Detection:**
```bash
# Find state transitions that only use a single forward reference
grep -rn "courtId\|currentMatchId\|assignedMatchId" src/stores/ --include="*.ts" | grep -v "Fallback\|fallback\|reverse"
```

---

### CP-003: Always Clean Both Sides of a Relationship

| Field | Value |
|-------|-------|
| **Added** | 2025-02-13 |
| **Source Bug** | Zombie Court — match completed but court status not updated |
| **Severity** | Critical |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
// Only updating one side of the relationship
await updateDoc(matchRef, { status: 'completed' });
// ← Court still says "in_use" with currentMatchId pointing to this match!
```

**Correct Pattern (✅):**
```typescript
// Use a Firestore batch to update BOTH sides atomically
const batch = writeBatch(db);

// Update match
batch.update(matchRef, { status: 'completed', completedAt: serverTimestamp() });

// Update court (the other side)
batch.update(courtRef, {
  status: 'available',
  currentMatchId: null,
  assignedMatchId: null,
  lastFreedAt: serverTimestamp(),
});

await batch.commit();  // Both succeed or both fail
```

**Rule:** When two documents reference each other (match ↔ court), always use `writeBatch` to update both atomically.

**Detection:**
```bash
# Find status updates that might be missing the other side
grep -rn "status: 'completed'" src/stores/ --include="*.ts" -A 5 | grep -v "batch\|writeBatch"
```

---

### CP-055: Reject Post-Clinch Games in Best-of-N Match Data

| Field | Value |
|-------|-------|
| **Added** | 2026-03-03 |
| **Source Bug** | MCIA leaderboard showed `7-0` games for a `3-0` match record due to an extra third game after a `2-0` clinch |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
// Accepts all score tokens without validating match-clinch sequence.
const scores = scoresRaw.split(',').map(parseScoreToken);

// Later aggregation blindly counts every complete game entry.
for (const game of match.scores) {
  if (game.winnerId === match.participant1Id) p1.gamesWon++;
  else p2.gamesWon++;
}
```

**Correct Pattern (✅):**
```typescript
const gamesNeeded = Math.ceil(gamesPerMatch / 2);
let p1Wins = 0;
let p2Wins = 0;

for (let i = 0; i < scores.length; i += 1) {
  const game = scores[i];
  if (game.teamAScore > game.teamBScore) p1Wins++;
  else p2Wins++;

  const decided = p1Wins >= gamesNeeded || p2Wins >= gamesNeeded;
  if (decided && i < scores.length - 1) {
    throw new Error(`Post-clinch game found: ${rawLine}`);
  }
}

// Leaderboard aggregation must ignore any trailing games if malformed data exists.
if (p1WinsInMatch >= gamesNeeded || p2WinsInMatch >= gamesNeeded) continue;
```

**Rule:** For best-of-N formats, score ingestion MUST reject game entries that appear after a winner has already clinched the match; leaderboard aggregation MUST defensively ignore trailing post-clinch games.

**Detection:**
```bash
# Find files that parse comma-separated score tokens but have no clinch guard markers
for f in $(rg -l "scoresRaw\\.split\\(',\\'" scripts --glob '*.ts'); do
  rg -q "Post-clinch|gamesNeeded|matchDecided" "$f" || echo "$f"
done
```

---

## Category: Code Quality

### CP-004: No Duplicate Function Declarations

| Field | Value |
|-------|-------|
| **Added** | 2025-02-13 |
| **Source Bug** | Duplicate `releaseCourt` function caused runtime error |
| **Severity** | Medium |
| **Status** | ✅ Active |

**Rule:** Before adding a function to a file, search for its name in the file first. If it exists, modify the existing function instead of adding a new one.

**Detection:**
```bash
# Find duplicate function names within each .vue/.ts file
for f in $(find src/ -name "*.vue" -o -name "*.ts"); do
  dups=$(grep -oP "(?:function |const )\K\w+(?= *[=(])" "$f" | sort | uniq -d)
  if [ -n "$dups" ]; then echo "$f: $dups"; fi
done
```

---

### CP-005: Use `notificationStore.showToast` for User Feedback

| Field | Value |
|-------|-------|
| **Added** | 2025-02-13 |
| **Source Bug** | Inconsistent error handling — some errors silent, some use `console.error` only |
| **Severity** | Medium |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
try {
  await doSomething();
} catch (error) {
  console.error(error);  // ← User sees nothing
}
```

**Correct Pattern (✅):**
```typescript
try {
  await doSomething();
  notificationStore.showToast('success', 'Action completed');
} catch (error) {
  console.error('Failed to do something:', error);
  notificationStore.showToast('error', 'Failed to do something');
}
```

**Detection:**
```bash
# Find catch blocks that only log without showing user feedback (the app logs through the shared logger)
grep -rn "catch" src/ --include="*.vue" --include="*.ts" -A 3 | grep -E "logger\.error|console\.error" | grep -v "showToast"
```

---

## Category: Firestore

### CP-006: Use `serverTimestamp()` for All Timestamps (RETIRED)

> Retired 2026-12: Firestore-only. The SPA has no Firebase SDK; the API sets timestamps server-side.

| Field | Value |
|-------|-------|
| **Added** | 2025-02-13 |
| **Source Bug** | N/A — preventive pattern |
| **Severity** | Medium |
| **Status** | Retired |

**Anti-Pattern (❌):**
```typescript
await updateDoc(ref, { updatedAt: new Date() });  // ← Client clock may be wrong
```

**Correct Pattern (✅):**
```typescript
await updateDoc(ref, { updatedAt: serverTimestamp() });  // ← Server's clock, always correct
```

**Detection:**
```bash
grep -rn "new Date()" src/stores/ --include="*.ts" | grep -i "update\|create\|set"
```

---

## Category: PWA

### CP-007: Keep Required Install Icons in `public/`

| Field | Value |
|-------|-------|
| **Added** | 2026-02-15 |
| **Source Bug** | PWA install prompts failed due to missing icon files |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
VitePWA({
  includeAssets: ['favicon.ico', 'apple-touch-icon.png', 'mask-icon.svg'],
  manifest: {
    icons: [
      { src: '/pwa-192x192.png', sizes: '192x192', type: 'image/png' },
      { src: '/pwa-512x512.png', sizes: '512x512', type: 'image/png' },
    ],
  },
});
// Missing files in public/: installability breaks on mobile/desktop
```

**Correct Pattern (✅):**
```bash
# Keep these files present in public/ whenever referenced by VitePWA:
public/favicon.ico
public/apple-touch-icon.png
public/pwa-192x192.png
public/pwa-512x512.png
```

**Detection:**
```bash
for f in public/favicon.ico public/apple-touch-icon.png public/pwa-192x192.png public/pwa-512x512.png; do [ -f "$f" ] || echo "Missing: $f"; done
```

---

## Category: Navigation

### CP-008: Navigation Links Must Map to Real Router Targets

| Field | Value |
|-------|-------|
| **Added** | 2026-02-15 |
| **Source Bug** | Organizer sidebar/search/context links sent users to dead routes |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
router.push('/profile');                      // Route not registered
router.push(`/tournaments/${id}/scoring`);   // Legacy path not in router
const path = `/tournaments/${id}/dashboard`; // Non-existent dashboard route
```

**Correct Pattern (✅):**
```typescript
router.push('/tournaments');
router.push(`/tournaments/${id}`);
router.push(`/tournaments/${id}/matches`);
router.push(`/tournaments/${id}/leaderboard`);
```

**Rule:** Any new `to`/`router.push` target must either:
1. Match a registered route in `src/router/index.ts`, or
2. Be explicitly supported by a redirect alias in `src/router/index.ts`.

**Detection:**
```bash
rg -n "/profile|/preferences|/tournaments/active/match-control|/tournaments/\\$\\{[^}]+\\}/dashboard|/tournaments/.*/dashboard|/scoring\\b|/tournaments/.*/results" src/components src/composables src/features
```

---

## Category: Data Integrity

### CP-009: Resolve Match Round/Bracket via `round_id` + `group_id`

| Field | Value |
|-------|-------|
| **Added** | 2026-02-15 |
| **Source Bug** | Match Control showed `Match #1` / `Round 1` repeatedly because adapter defaulted `round` to 1 |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
// Assumes enhanced fields always exist
const roundNumber = bracketsMatch.round || 1;
const bracketType = bracketsMatch.bracket || 'winners';
```

**Correct Pattern (✅):**
```typescript
// Canonical schema uses /round and /group collections
const maps = buildMatchStructureMaps(rounds, groups);
const roundNumber = maps.roundNumberByRoundId.get(String(match.round_id)) ?? 1;
const bracketType = maps.bracketByRoundId.get(String(match.round_id)) ?? 'winners';
```

**Rule:** For any UI-facing match list/scheduler that reads `/match`, treat `round_id` as authoritative and resolve display round/bracket via `/round` + `/group`, with enhanced `round`/`bracket` only as fallback.

**Detection:**
```bash
rg -n "const\\s+round(Number)?\\s*=\\s*bracketsMatch\\.round\\s*\\|\\|\\s*1|const\\s+bracket(Type)?\\s*=\\s*bracketsMatch\\.bracket\\s*\\|\\|\\s*'winners'" src/stores src/composables
```

---

### CP-010: Do Not Render `match.number` Alone as a Unique Match Identifier

| Field | Value |
|-------|-------|
| **Added** | 2026-02-15 |
| **Source Bug** | Match Control "Match #" looked stuck at `#1` although source data was correct |
| **Severity** | Medium |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```vue
<template #item.matchNumber="{ item }">
  <span>#{{ item.matchNumber }}</span>
</template>
```

**Correct Pattern (✅):**
```vue
<template #item.matchNumber="{ item }">
  <span>#{{ item.id }}</span>
  <span>{{ getBracketCode(item) }}-{{ item.matchNumber }}</span>
</template>
```

**Rule:** In Match Control schedule views, display a source-unique identifier (`match.id`) and optional bracket/slot context. `match.number` alone is not unique in elimination brackets.

**Detection:**
```bash
rg -n "#\\{\\{ item\\.matchNumber \\}\\}" src/features/tournaments/views/MatchControlView.vue
```

---

## Category: Code Reuse / Composables

### CP-011: Use `useParticipantResolver()` for All Participant Name Resolution

| Field | Value |
|-------|-------|
| **Added** | 2026-02-15 |
| **Source Bug** | MatchListView showed "Unknown vs Unknown" because it used wrong lookup pattern |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
// ❌ DON'T: Duplicate getParticipantName() in every component
// MatchListView.vue
function getParticipantName(participantId: string | undefined): string {
  if (!participantId) return 'TBD';
  const player = registrationStore.getPlayerById(participantId); // ← WRONG: participantId is registration ID, not player ID
  return player ? `${player.firstName} ${player.lastName}` : 'Unknown';
}

// ❌ DON'T: Inline lookup logic scattered across 15+ components
const name = registrations.value.find(r => r.id === id)?.teamName || 
             players.value.find(p => p.id === registration.playerId)?.firstName;
```

**Correct Pattern (✅):**
```typescript
// ✅ DO: Use centralized composable
import { useParticipantResolver } from '@/composables/useParticipantResolver';

const { getParticipantName, getParticipantDisplay } = useParticipantResolver();

// In template or computed:
const playerName = getParticipantName(match.participant1Id); // Returns: "John Smith" or "Team A"
const display = getParticipantDisplay(match.participant1Id);  // Returns: { name, isTeam, playerId }
```

**Why This Matters:**
- `participant1Id`/`participant2Id` are **registration IDs** (Firestore doc IDs from `/registrations`)
- To get the name: Registration → (if team) `teamName` OR (if singles) Player lookup
- 15+ components had duplicate implementations with subtle bugs
- Centralized composable ensures consistency and handles all edge cases

**Shared rule (issue 195, 2026-12-01):** the name rule itself lives in `src/utils/participantNames.ts` (`registrationName`, `playerFullName`). The composable delegates to it. Screens that hold their own player lookup, such as Registration Management (doubles shown as "A / B"), call `registrationName` with their own fallback instead of rebuilding the rule.

**Detection:**
```bash
# Find duplicate implementations (should only exist in composable)
grep -rn "function getParticipantName\|const getParticipantName = (" src/ --include="*.vue" --include="*.ts" | grep -v "useParticipantResolver"

# Find inline participant lookups that should use composable
grep -rn "registrations.value.find.*playerId" src/features/ --include="*.vue"

# Inline "First Last" from a registration's player (player-only labels such as search and aria text are fine)
grep -rn 'firstName} ${' src/ --include="*.vue" --include="*.ts" | grep -v "participantNames.ts"
```

**Status (2026-12-01):** no local `getParticipantName` copies remain; the files listed here before (RoundRobinStandings, BracketView, DoubleEliminationBracket, PublicScoringView, ScoringInterfaceView, CourtManagement, WalkoverDialog) no longer define one, and PublicLiveScoresView was removed. Issue 195 moved Registration Management, front desk check-in and check-in history onto the shared rule. Left to their owners: the planner grid (ScheduleGridView), Match Control and the Courts screen.

---

### CP-012: Pass `categoryId` When Navigating to Match Scoring

| Field | Value |
|-------|-------|
| **Added** | 2026-02-15 |
| **Source Bug** | "Match not found" error when correcting scores — categoryId not passed in URL |
| **Severity** | Critical |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
// ❌ DON'T: Navigate without categoryId
function goToScoring(matchId: string) {
  router.push(`/tournaments/${tournamentId}/matches/${matchId}/score`);
}

// ❌ DON'T: Use string template without query params
:to="`/tournaments/${tournamentId}/matches/${matchId}/score`"
```

**Correct Pattern (✅):**
```typescript
// ✅ DO: Pass categoryId as query parameter
function goToScoring(matchId: string, categoryId?: string) {
  router.push({
    path: `/tournaments/${tournamentId}/matches/${matchId}/score`,
    query: categoryId ? { category: categoryId } : undefined
  });
}

// ✅ DO: In template, pass categoryId from match
@click="goToScoring(match.id, match.categoryId)"

// ✅ DO: Use object syntax for router-link
:to="{ 
  path: `/tournaments/${tournamentId}/matches/${item.id}/score`, 
  query: item.categoryId ? { category: item.categoryId } : undefined 
}"
```

**Why This Matters:**
- Matches are stored at: `tournaments/{id}/categories/{categoryId}/match/{matchId}`
- Without `categoryId`, `fetchMatch()` looks in wrong path and returns "Match not found"
- `ScoringInterfaceView` reads `route.query.category` to determine correct Firestore path

**Detection:**
```bash
# Find navigation that doesn't pass categoryId
grep -rn "router.push.*matches.*score" src/features/ --include="*.vue" | grep -v "categoryId\|category"
grep -rn ":to=.*matches.*score" src/features/ --include="*.vue" | grep -v "categoryId\|category"
```

**Files Already Fixed:**
- ✅ `MatchListView.vue` — now passes categoryId
- ✅ `TournamentDashboardView.vue` — now passes categoryId

---

### CP-188: Match Control Scoring Actions Must Carry Full Match Context

| Field | Value |
|-------|-------|
| **Added** | 2026-04-18 |
| **Source Bug** | Court card scoring dialog opened the wrong players when duplicate bracket match ids existed across categories |
| **Severity** | Critical |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
// ❌ DON'T: Emit a bare match id from Match Control scoring actions
emit('score', match.id);
```
```typescript
// ❌ DON'T: Re-resolve Match Control scoring targets by id alone
function openScoreDialog(matchId: string): void {
  const match = matches.value.find((item) => item.id === matchId);
  if (!match) return;
  openManualScoreDialog(match);
}
```

**Correct Pattern (✅):**
```typescript
// ✅ DO: Carry the full match object (or a fully scoped ref) through the score action
emit('score', match);
```
```typescript
// ✅ DO: Open the score dialog from the selected scoped match context
function openScoreDialog(match: Match): void {
  openManualScoreDialog(match);
}
```

**Why This Matters:**
- Bracket-generated `match.id` values are not globally unique across categories or levels.
- Looking up by bare `match.id` can bind a court card or alert to a different match with the same id.
- Score-entry actions in Match Control must preserve category and level scope all the way into the dialog.

**Detection:**
```bash
rg -n "emit\\('score',\\s*match!?\\.id\\)|score: \\[matchId: string\\]|viewMatch: \\[matchId: string\\]|openScoreDialog\\(item\\.id\\)|openCompleteMatchDialog\\(item\\.id\\)|matches\\.value\\.find\\(m => m\\.id === matchId\\)" \
  src/features/tournaments/views/MatchControlView.vue \
  src/features/tournaments/components/CourtCard.vue \
  src/features/tournaments/components/CourtGrid.vue \
  src/features/tournaments/components/AlertsPanel.vue
```

---

### CP-013: Use Shared Composables for Repeated Display Logic

| Field | Value |
|-------|-------|
| **Added** | 2026-02-15 |
| **Source Bug** | N/A — preventive pattern for maintainability |
| **Severity** | Medium |
| **Status** | 🟡 Proposed |

**Anti-Pattern (❌):**
```typescript
// ❌ DON'T: Inline match display formatting in multiple components
// Component A
const display = `${p1Name} vs ${p2Name}`;

// Component B
const display = computed(() => {
  if (!match.value) return '';
  return `${getParticipantName(match.value.participant1Id)} vs ${getParticipantName(match.value.participant2Id)}`;
});

// Component C
const matchLabel = `${match.round} - ${p1Name} vs ${p2Name}`;
```

**Correct Pattern (✅):**
```typescript
// ✅ DO: Create shared composable for match display
// src/composables/useMatchDisplay.ts
export function useMatchDisplay() {
  const { getParticipantName } = useParticipantResolver();
  
  function getMatchDisplayName(match: Match): string {
    const p1 = getParticipantName(match.participant1Id);
    const p2 = getParticipantName(match.participant2Id);
    return `${p1} vs ${p2}`;
  }
  
  function getMatchWithContext(match: Match): string {
    return `Round ${match.round} - Match #${match.matchNumber}: ${getMatchDisplayName(match)}`;
  }
  
  function getMatchWithBracket(match: Match): string {
    const bracket = match.bracketPosition?.bracket || 'winners';
    return `${bracket} Bracket - Round ${match.round}: ${getMatchDisplayName(match)}`;
  }
  
  return { getMatchDisplayName, getMatchWithContext, getMatchWithBracket };
}

// Usage in components:
const { getMatchDisplayName } = useMatchDisplay();
const label = getMatchDisplayName(match);
```

**Proposed New Composables:**
1. `useMatchDisplay()` — Match formatting (names, round, bracket context)
2. `useFirestorePaths()` — Centralized Firestore collection path construction
3. `useCourtManagement()` — Court release/assignment operations
4. `useMatchNavigation()` — Navigation with proper query params

**Detection:**
```bash
# Find inline match display formatting
grep -rn "vs.*getParticipantName\|getParticipantName.*vs" src/features/ --include="*.vue" | grep -v "useMatchDisplay"

# Find repeated Firestore path construction
grep -rn "tournaments/.*categories.*match_scores" src/ --include="*.ts" --include="*.vue" | wc -l
```

---

### CP-014: Standardize List Filters With Shared `FilterBar`

| Field | Value |
|-------|-------|
| **Added** | 2026-02-16 |
| **Source Bug** | TOURNEY-105 — inconsistent filter controls and ordering across list pages |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```vue
<!-- Inline page-specific controls with inconsistent order/labels -->
<v-text-field v-model="searchQuery" label="Search participants" />
<v-select v-model="selectedCategory" label="Category" />
<v-select v-model="selectedStatus" label="Status" />
<v-btn @click="clearFilters">Clear Filters</v-btn>
```

```vue
<!-- Another page duplicates the same concept differently -->
<v-text-field v-model="scheduleFilters.searchQuery" label="Search participants" />
<v-select v-model="scheduleFilters.courtId" label="Filter by Court" />
```

**Correct Pattern (✅):**
```vue
<filter-bar
  :search="searchQuery"
  :category="selectedCategory"
  :status="selectedStatus"
  :court="selectedCourt"
  :sort="selectedSort"
  :enable-category="true"
  :enable-status="true"
  :enable-court="isMatchPage"
  :category-options="categoryOptions"
  :status-options="statusOptions"
  :court-options="courtOptions"
  :sort-options="sortOptions"
  :has-active-filters="hasActiveFilters"
  @update:search="searchQuery = $event"
  @clear="clearFilters"
/>
```

**Rule:** List pages must use the shared `FilterBar` component so Search/Category/Status/Court/Sort/Clear stay consistently labeled, ordered, and reset behavior remains uniform.

**Detection:**
```bash
rg -n "<filter-bar" src/features/registration/views/RegistrationManagementView.vue src/features/registration/views/ParticipantsView.vue src/features/scoring/views/MatchListView.vue src/features/tournaments/views/MatchControlView.vue
rg -n "Search participants|Filter by Category|Filter by Court|Clear Filters" src/features/registration/views/RegistrationManagementView.vue src/features/registration/views/ParticipantsView.vue src/features/scoring/views/MatchListView.vue src/features/tournaments/views/MatchControlView.vue
```

---

## Category: UI / Layout

### CP-015: Command Center 3-Panel Layout Must Be Resizable

| Field | Value |
|-------|-------|
| **Added** | 2026-02-16 |
| **Source Bug** | Match Control command center had fixed 3-column widths and could not be resized for venue/operator preference |
| **Severity** | High |
| **Status** | 🗄️ Retired 2026-12-01 (code removed) |

**Anti-Pattern (❌):**
```vue
<!-- Fixed breakpoints lock panel proportions -->
<v-col cols="12" md="6" lg="7">...</v-col>
<v-col cols="12" md="3" lg="2">...</v-col>
<v-col cols="12" md="3" lg="3">...</v-col>
```

**Correct Pattern (✅):**
```vue
<!-- Desktop: draggable splitters between panels -->
<div ref="commandLayoutRef" class="command-layout" :style="commandLayoutStyle">
  <div class="command-panel command-panel--courts">...</div>
  <button class="command-resizer" @mousedown="beginCommandResize('left-middle', $event)" />
  <div class="command-panel command-panel--queue">...</div>
  <button class="command-resizer" @mousedown="beginCommandResize('middle-right', $event)" />
  <div class="command-panel command-panel--alerts">...</div>
</div>

<!-- Mobile: collapse to courts-only with side panels hidden -->
```

**Rule:** Any 3-panel operational layout (courts/queue/alerts) must support user-driven width adjustment on desktop and collapse cleanly on small screens.

**Detection:**
```bash
# Retired 2026-12-01 (issue 202): the code this pattern guarded was removed, so there is nothing to scan.
true
```

---

### CP-068: Public Website Footer Must Render Inside `v-main`

| Field | Value |
|-------|-------|
| **Added** | 2026-03-14 |
| **Source Bug** | Public footer rendered as a right-side column (Terms link isolated) when mounted as a `v-layout` sibling |
| **Severity** | Medium |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```vue
<v-main id="main-content">
  <v-container fluid>
    <router-view />
  </v-container>
</v-main>

<PublicWebsiteFooter v-if="showPublicWebsiteFooter" />
```

**Correct Pattern (✅):**
```vue
<v-main id="main-content" class="app-main">
  <v-container fluid class="app-main__content">
    <router-view />
  </v-container>
  <PublicWebsiteFooter v-if="showPublicWebsiteFooter" />
</v-main>
```

**Rule:** In Vuetify app-shell layouts, public footers belong inside `v-main` (column flow), not as standalone siblings under `v-layout`.

**Detection:**
```bash
rg -n "<PublicWebsiteFooter|</v-main>" src/components/layout/AppLayout.vue
awk '/<PublicWebsiteFooter/{f=NR} /<\/v-main>/{m=NR} END { if (f && m && f < m) print "OK: footer inside v-main"; else print "Violation: footer outside v-main"; }' src/components/layout/AppLayout.vue
```

---

### CP-179: `PrimaryActionEvent` Literals Must Match the Union Exactly

| Field | Value |
|-------|-------|
| **Added** | 2026-03-14 |
| **Source Bug** | `build:log` fingerprint `20d5d4c3` (`'publish-schedule'` not assignable to `PrimaryActionEvent`) |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```ts
type PrimaryActionEvent =
  | 'setup-category'
  | 'manage-registrations'
  | 'generate-bracket'
  | 'view-bracket'
  | 'schedule-times'
  | 'open-checkin'
  | 'create-levels';

// Invalid literal (not in union) triggers TS2322
return {
  label: 'Publish Level Schedule',
  event: 'publish-schedule',
};
```

**Correct Pattern (✅):**
```ts
return {
  label: 'Publish Level Schedule',
  event: 'schedule-times',
};
```

**Rule:** Any object field typed as `PrimaryActionEvent` must use an exact union member literal. Introducing a nearby-but-different event string causes compile-time failure and blocks `build`/`build:log`.

**Detection:**
```bash
rg -n "type PrimaryActionEvent|event:\s*'publish-schedule'|event:\s*'unpublish-schedule'" src/features/tournaments/components/CategoryRegistrationStats.vue
# Then type-check: npm run type-check (a literal outside the union fails there).
```

---

### CP-016: Use `BaseDialog` for Standardized Dialogs

| Field | Value |
|-------|-------|
| **Added** | 2026-02-18 |
| **Source** | Week 2 Refactoring — Standardized dialog component |
| **Severity** | Medium |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```vue
<v-dialog v-model="showDialog" max-width="600">
  <v-card>
    <v-card-title>Title</v-card-title>
    <v-card-text>Content</v-card-text>
    <v-card-actions>
      <v-btn @click="showDialog = false">Cancel</v-btn>
      <v-btn @click="save">Save</v-btn>
    </v-card-actions>
  </v-card>
</v-dialog>
```

**Correct Pattern (✅):**
```vue
<BaseDialog
  v-model="showDialog"
  title="Add Category"
  @confirm="save"
  :loading="loading"
>
  <v-text-field v-model="form.name" label="Name" />
</BaseDialog>
```

**Detection:**
```bash
grep -rn "v-dialog" src/ --include="*.vue" | grep -v "BaseDialog" | wc -l
```

**Migration:** See [docs/ui-patterns/base-dialog.md](../ui-patterns/base-dialog.md)

---

### CP-017: Use `EmptyState` for List Empty States

| Field | Value |
|-------|-------|
| **Added** | 2026-02-18 |
| **Source** | Week 2 Refactoring — Standardized empty state component |
| **Severity** | Low |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```vue
<v-card-text class="text-center py-8">
  <v-icon size="48" color="grey-lighten-1">mdi-folder-open</v-icon>
  <p class="text-body-2 text-grey mt-2">No items</p>
</v-card-text>
```

**Correct Pattern (✅):**
```vue
<EmptyState
  title="No categories yet"
  message="Add your first category to get started"
  :action="{ label: 'Add Category', handler: openAddDialog }"
/>
```

**Detection:**
```bash
grep -rn "text-center py-8" src/ --include="*.vue"
```

**Migration:** See [docs/ui-patterns/empty-state.md](../ui-patterns/empty-state.md)

---

### CP-018: Use `useAsyncOperation` for Async State Management

| Field | Value |
|-------|-------|
| **Added** | 2026-02-18 |
| **Source** | Week 2 Refactoring — Standardized async operation composable |
| **Severity** | Medium |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
const loading = ref(false);
const error = ref<string | null>(null);

async function save() {
  loading.value = true;
  error.value = null;
  try {
    await store.save();
  } catch (err) {
    error.value = 'Failed';
  } finally {
    loading.value = false;
  }
}
```

**Correct Pattern (✅):**
```typescript
const { loading, error, execute } = useAsyncOperation();

async function save() {
  await execute(() => store.save());
}
```

**Detection:**
```bash
grep -rn "loading.value = true" src/ --include="*.vue" --include="*.ts" | grep -v "useAsyncOperation"
```

**Migration:** See [docs/ui-patterns/use-async-operation.md](../ui-patterns/use-async-operation.md)

---

### CP-019: Operational Match Lists Must Use Shared `ManualScoreDialog`

| Field | Value |
|-------|-------|
| **Added** | 2026-02-18 |
| **Source Bug** | Score Matches `Score` action opened a separate scoring screen instead of manual entry |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
// Score Matches list item click navigates away
function goToScoring(matchId: string, categoryId?: string) {
  router.push({
    path: `/tournaments/${tournamentId}/matches/${matchId}/score`,
    query: categoryId ? { category: categoryId } : undefined,
  });
}
```

**Correct Pattern (✅):**
```typescript
// Reuse shared manual-entry dialog used by match operations views
function openScoreDialog(match: Match): void {
  if (!match.participant1Id || !match.participant2Id) {
    notificationStore.showToast('error', 'Cannot score this match until both participants are assigned');
    return;
  }
  selectedMatch.value = match;
  showManualScoreDialog.value = true;
}
```
```vue
<ManualScoreDialog
  v-model="showManualScoreDialog"
  :match="selectedMatch"
  :tournament-id="tournamentId"
  :tournament="tournament"
  :categories="tournamentStore.categories"
/>
```

**Rule:** In operational scoring lists (`Score Matches`, `Match Control`, live scheduling views), `Score`/`Correct` actions should open shared manual-entry dialog UI, not route to a separate scoring page.  
If a view uses `useDialogManager`, every dialog used in template `v-model` must be bound via `computed` state (or `dialogs.<name>`) and not undefined legacy `show*Dialog` refs.

**Detection:**
```bash
rg -n 'router\.push\(\{\s*path:\s*`/tournaments/\$\{.*\}/matches/\$\{.*\}/score`' src/features/scoring/views src/features/tournaments/views --glob '*.vue'
rg -n 'title="Manual Score Entry"|manualScores' src/features/scoring/views src/features/tournaments/views --glob '*.vue' | grep -v "ManualScoreDialog.vue"
rg -n 'v-model="show[A-Za-z]+Dialog"|const show[A-Za-z]+Dialog = computed<boolean>' src/features/tournaments/views/MatchControlView.vue
```

---

### CP-020: Do Not Block Auth on Firestore Profile Failures

| Field | Value |
|-------|-------|
| **Added** | 2026-02-18 |
| **Source Bug** | Deployed register/login showed generic auth failure when `/users/{uid}` profile read/write failed |
| **Severity** | Critical |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
onAuthStateChanged(auth, async (user) => {
  if (!user) {
    currentUser.value = null;
    return;
  }

  try {
    const userDoc = await getDoc(doc(db, 'users', user.uid));
    if (userDoc.exists()) {
      currentUser.value = mapUser(userDoc.data());
    }
  } catch (err) {
    error.value = 'Failed to load user profile';
    // ❌ currentUser never set => app treats authenticated users as logged out
  }
});
```

**Correct Pattern (✅):**
```typescript
try {
  const userDoc = await getDoc(doc(db, 'users', user.uid));
  if (userDoc.exists()) {
    setCurrentUserFromFirestore(user, userDoc.data());
  } else {
    await createUserProfile(user, 'viewer');
  }
} catch (err) {
  console.error('Error fetching user profile:', err);
  currentUser.value = buildFallbackUser(user, 'viewer');
  error.value = 'Signed in with limited access. Failed to load user profile.';
}
```

**Rule:** Auth success (`onAuthStateChanged` user present) must always populate a safe fallback `currentUser` even if Firestore profile lookup/create fails.

**Detection:**
```bash
rg -n "Error fetching user profile|Failed to load user profile|An authentication error occurred" src/stores/auth.ts
rg -n "catch \\(err\\).*user profile" src/stores/auth.ts -A 5 | rg -v "buildFallbackUser|Signed in with limited access"
```

---

### CP-021: Resolve Player Names with Fallbacks in Registration UI

| Field | Value |
|-------|-------|
| **Added** | 2026-02-18 |
| **Source Bug** | Manual registration dialog showed `undefined undefined` for player choices when legacy player docs lacked `firstName`/`lastName` |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```vue
<!-- Direct concatenation assumes both fields always exist -->
<v-select
  :items="players"
  :item-title="(p) => `${p.firstName} ${p.lastName}`"
/>
```
```typescript
function getPlayerName(playerId: string): string {
  const player = players.value.find((p) => p.id === playerId);
  return `${player?.firstName} ${player?.lastName}`;
}
```

**Correct Pattern (✅):**
```typescript
interface PlayerNameSource {
  id?: string;
  firstName?: string;
  lastName?: string;
  displayName?: string;
  name?: string;
  fullName?: string;
}

function getPlayerDisplayName(player: PlayerNameSource | undefined): string {
  if (!player) return 'Unknown';
  const firstLast = `${player.firstName || ''} ${player.lastName || ''}`.trim();
  if (firstLast) return firstLast;
  return player.displayName || player.name || player.fullName || (player.id ? `Player ${player.id}` : 'Unknown');
}
```
```vue
<v-select
  :items="players"
  :item-title="getPlayerItemTitle"
/>
```

**Rule:** Any player label shown in registration flows (dropdowns, list rows, team name generation) must use a shared fallback resolver, not direct ```${firstName} ${lastName}``` concatenation.

**Detection:**
```bash
rg -n "\\$\\{[^}]*firstName[^}]*\\}\\s*\\$\\{[^}]*lastName[^}]*\\}" src/features/registration --glob "*.vue" --glob "*.ts"
```

---

### CP-022: Preserve Firestore Doc IDs When Hydrating Typed Objects

| Field | Value |
|-------|-------|
| **Added** | 2026-02-18 |
| **Source Bug** | Pool/elimination generation failed because hydrated objects lost required `id` fields (`tournamentId`/`stageId` resolution broke) |
| **Severity** | Critical |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
const category = {
  id: categoryDoc.id,
  ...(categoryDoc.data() as Omit<Category, 'id'>),
};
```
```typescript
const participant = {
  id: Number(docSnap.data().id ?? docSnap.id),
  ...(docSnap.data() as Omit<StoredParticipant, 'id'>),
};
```

**Correct Pattern (✅):**
```typescript
const category = {
  ...(categoryDoc.data() as Omit<Category, 'id'>),
  id: categoryDoc.id,
};
```
```typescript
const participant = {
  ...(docSnap.data() as Omit<StoredParticipant, 'id'>),
  id: Number(docSnap.data().id ?? docSnap.id),
};
```

**Rule:** When combining Firestore `doc.data()` with a canonical `id` from `doc.id`, always spread `doc.data()` first and set `id` last so partial/legacy payloads cannot overwrite the ID.

**Detection:**
```bash
rg -n -U "id:\\s*[^\\n]+,\\n\\s*\\.\\.\\.\\(.*doc.*data\\(" src --glob "*.ts" --glob "*.vue"
```

---

### CP-023: Use Category-Scoped Match Identity in Multi-Category Views

| Field | Value |
|-------|-------|
| **Added** | 2026-02-18 |
| **Source Bug** | Match Control command center showed Vue duplicate-key warnings and unscheduled wrong match doc (`match_scores/<id>` NOT_FOUND) when different categories shared the same match ID |
| **Severity** | Critical |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```vue
<template v-for="match in matches" :key="match.id">
  <v-list-item @click="emit('assign', match.id)" />
</template>
```
```typescript
const match = matches.value.find((m) => m.id === matchId);
await matchStore.unscheduleMatch(tournamentId, matchId, match?.categoryId);
```

**Correct Pattern (✅):**
```vue
<template v-for="match in matches" :key="`${match.categoryId}-${match.id}`">
  <v-list-item @click="emit('assign', { matchId: match.id, categoryId: match.categoryId })" />
</template>
```
```typescript
const match = matches.value.find((m) => m.id === ref.matchId && m.categoryId === ref.categoryId);
await matchStore.unscheduleMatch(tournamentId, ref.matchId, ref.categoryId, releaseCourtId);
```

**Rule:** Any list/action operating on matches aggregated from multiple categories MUST use a composite identity (`categoryId + match.id`) for both render keys and event payloads.

**Detection:**
```bash
rg -n ":key=\"match.id\"|emit\\('(select|assign|unschedule)',\\s*match.id\\)|find\\(m => m.id === .*\\)" src/features/tournaments --glob "*.vue" --glob "*.ts"
```

---

### CP-024: Hide/Lock Provisional Pool Rankings Until Pool Completion

| Field | Value |
|-------|-------|
| **Added** | 2026-02-18 |
| **Source Bug** | Create Levels dialog displayed misleading Pool/Global ranks before pool stage completion |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```vue
<v-data-table :items="assignmentRows">
  <template #item.poolRank="{ item }">{{ item.poolRank }}</template>
  <template #item.globalRank="{ item }">{{ item.globalRank }}</template>
  <template #item.finalLevelIndex="{ item }">
    <v-select :model-value="item.finalLevelIndex" />
  </template>
</v-data-table>
```

**Correct Pattern (✅):**
```vue
<v-alert v-if="pendingMatches > 0" type="warning">
  Pool Rank and Global Rank are provisional until all pool matches are completed.
</v-alert>
<template #item.poolRank="{ item }">
  <span v-if="isPoolStageComplete">{{ item.poolRank }}</span>
  <span v-else>--</span>
</template>
<template #item.globalRank="{ item }">
  <span v-if="isPoolStageComplete">{{ item.globalRank }}</span>
  <span v-else>--</span>
</template>
<v-select :disabled="!isPoolStageComplete" />
```

**Rule:** Any level-splitting UI that depends on pool standings must not present standings as final (or allow manual level overrides) until all required pool matches are complete.

**Detection:**
```bash
rg -n "Create Levels from Pool Results|item.poolRank|item.globalRank|isPoolStageComplete|finalLevelIndex" src/features/tournaments/components/CreateLevelsDialog.vue
```

---

### CP-025: Add Explicit Rules for Every New Firestore Subcollection Path

| Field | Value |
|-------|-------|
| **Added** | 2026-02-18 |
| **Source Bug** | Level generation failed with `FirebaseError: No matching allow statements` |
| **Severity** | Critical |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
await setDoc(doc(db, `tournaments/${tId}/categories/${cId}/levels/${levelId}`), data);
await setDoc(doc(db, `tournaments/${tId}/categories/${cId}/level_assignments/${regId}`), data);
await setDoc(doc(db, `tournaments/${tId}/categories/${cId}/level_generation/config`), data);
```
```rules
match /categories/{categoryId} {
  allow read, write: if isAuthenticated();
  // Missing: /levels, /level_assignments, /level_generation subcollection rules
}
```

**Correct Pattern (✅):**
```rules
match /categories/{categoryId} {
  allow read: if true;
  allow write: if isAuthenticated();

  match /levels/{levelId} { allow read: if true; allow write: if isAuthenticated(); }
  match /level_assignments/{assignmentId} { allow read: if true; allow write: if isAuthenticated(); }
  match /level_generation/{configId} { allow read: if true; allow write: if isAuthenticated(); }
}
```

**Rule:** Firestore rules are not inherited to subcollections. Every newly introduced subcollection path must be explicitly matched in `firestore.rules` before shipping.

**Detection:**
```bash
rg -n "categories/.*/(levels|level_assignments|level_generation)|/levels/\\$\\{levelId\\}" src --glob "*.ts" --glob "*.vue"
rg -n "match /levels/\\{levelId\\}|match /level_assignments/\\{assignmentId\\}|match /level_generation/\\{configId\\}" firestore.rules
```

---

### CP-026: Never Use Truthy Checks for Numeric IDs

| Field | Value |
|-------|-------|
| **Added** | 2026-02-18 |
| **Source Bug** | Seed flow failed to detect generated pool stage because valid `stageId = 0` was treated as false |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
let poolStageId = 0;
if (!poolStageId) {
  throw new Error('Pool stage not found');
}
```

**Correct Pattern (✅):**
```typescript
let poolStageId: number | null = null;
if (poolStageId === null) {
  throw new Error('Pool stage not found');
}
```

**Rule:** IDs can be `0` in brackets-manager tables (`stage`, `group`, `round`, `match`). Use explicit `null/undefined` checks, never generic truthy checks.

**Detection:**
```bash
rg -n "if\\s*\\(\\s*!.*(stageId|groupId|roundId|matchId|id)\\s*\\)" scripts src --glob "*.ts" --glob "*.vue"
```

---

### CP-027: Seed Team Names Must Use Full Player Names

| Field | Value |
|-------|-------|
| **Added** | 2026-02-18 |
| **Source Bug** | Seeded registrations in `seed-simple`/`seed-production` showed repeated team labels (`Davis / Anderson`, `Carter / Carter`) even when teams were different |
| **Severity** | Medium |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
teamName: `${p1.last} / ${p2.last}`;
```

**Correct Pattern (✅):**
```typescript
const formatTeamName = (p1: PlayerName, p2: PlayerName): string =>
  `${p1.first} ${p1.last} / ${p2.first} ${p2.last}`;

teamName: formatTeamName(p1, p2);
```

**Rule:** Seed data must use full-name team labels and deterministic unique name generation so registration lists are human-readable and not collision-prone.

**Detection:**
```bash
rg -n 'teamName:\s*`\$\{\w+\.last\}\s*/\s*\$\{\w+\.last\}`' scripts --glob 'seed*.ts'
```

---

### CP-028: Dashboard Must Show Upcoming and Remaining Matches (Not Only Live)

| Field | Value |
|-------|-------|
| **Added** | 2026-02-18 |
| **Source Bug** | Organizers saw "no matches in progress" even though tournament had many `ready`/`scheduled`/remaining matches |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```vue
<div v-if="stats.inProgressMatches > 0">
  <!-- only active matches -->
</div>
```

**Correct Pattern (✅):**
```vue
<div>
  <ActiveMatchesSection :matches="liveMatches" />
  <ReadyQueue :matches="queueMatches" :enable-assign="false" />
  <v-table>
    <!-- remaining by category + next round -->
  </v-table>
</div>
```
```typescript
const { categoryStageStatuses, queueMatches } = useCategoryStageStatus(categories, matches, getParticipantName);
```

**Rule:** Tournament dashboard views must expose live, upcoming (`ready`/`scheduled`), and remaining context with category and round details so organizers can operate without switching pages; stage derivation must live in a shared composable (`useCategoryStageStatus`) instead of per-view duplicated logic.

**Detection:**
```bash
rg -n "v-if=\\\"stats\\.inProgressMatches > 0\\\"" src/features/tournaments/views/TournamentDashboardView.vue
rg -n "ReadyQueue|Remaining Matches by Category|nextRound|Round" src/features/tournaments/views/TournamentDashboardView.vue
rg -n "useCategoryStageStatus" src/features/tournaments/views/TournamentDashboardView.vue src/features/tournaments/views/MatchControlView.vue
```

---

### CP-029: Initialize Level Bracket `match_scores` on Generation

| Field | Value |
|-------|-------|
| **Added** | 2026-02-19 |
| **Source Bug** | Level brackets were generated under `levels/{levelId}/match` but `levels/{levelId}/match_scores` stayed empty, causing missing operational context for level workflows |
| **Severity** | High |
| **Status** | 🗄️ Retired 2026-12-01 (code removed) |

**Anti-Pattern (❌):**
```typescript
await bracketGen.generateLevelBracket(...);
// no match_scores initialization for generated level matches
```

**Correct Pattern (✅):**
```typescript
const result = await createStageWithStats(...);
await initializeLevelMatchScores(
  tournamentId,
  categoryId,
  levelId,
  storage,
  result.stageId,
  registrationIdByParticipantId
);
```

**Rule:** Whenever a level bracket is generated, initialize `tournaments/{t}/categories/{c}/levels/{levelId}/match_scores` for playable matches (`ready`/`in_progress`/`completed`) in the same flow, using bracket status and participant mapping.

**Detection:**
```bash
# Retired 2026-12-01 (issue 202): the code this pattern guarded was removed, so there is nothing to scan.
true
```

---

### CP-030: Match Operations Must Resolve Category vs Level Scope Explicitly

| Field | Value |
|-------|-------|
| **Added** | 2026-02-19 |
| **Source Bug** | Match Control showed only completed category matches while level matches were ignored, and level actions wrote to category `match_scores` |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
const matchScoresPath = `tournaments/${tournamentId}/categories/${categoryId}/match_scores`;
await setDoc(doc(db, matchScoresPath, matchId), payload, { merge: true });
```

**Correct Pattern (✅):**
```typescript
function getMatchScoresPath(tournamentId: string, categoryId?: string, levelId?: string): string {
  if (categoryId && levelId) {
    return `tournaments/${tournamentId}/categories/${categoryId}/levels/${levelId}/match_scores`;
  }
  if (categoryId) {
    return `tournaments/${tournamentId}/categories/${categoryId}/match_scores`;
  }
  return `tournaments/${tournamentId}/match_scores`;
}

const path = getMatchScoresPath(tournamentId, categoryId, levelId);
await setDoc(doc(db, path, matchId), payload, { merge: true });
```

**Rule:** Any match operation (`start`, `ready`, `assign`, `score`, `complete`, `walkover`, `unschedule`, queue updates) must accept optional `levelId` and write/read from the resolved scope path. Categories without levels must pass `undefined` and continue using category paths unchanged.

**Detection:**
```bash
rg -n -F 'tournaments/${tournamentId}/categories/${categoryId}/match_scores' src/stores/matches.ts src/stores/tournaments.ts
rg -n "assignMatchToCourt\\(|startMatch\\(|submitManualScores\\(|recordWalkover\\(|unscheduleMatch\\(" src/features/tournaments/views/MatchControlView.vue src/features/tournaments/dialogs src/features/scoring/views src/features/public/views
```

---

### CP-031: Critical Action Visibility Must Use Explicit Prop Defaults

| Field | Value |
|-------|-------|
| **Added** | 2026-02-19 |
| **Source Bug** | Live View hid unschedule/release actions because Boolean prop default resolved falsy |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
const props = defineProps<{
  matches: Match[];
  showActions?: boolean;
}>();

const shouldShowActions = computed(() => props.showActions !== false);
```

**Correct Pattern (✅):**
```typescript
const props = withDefaults(defineProps<{
  matches: Match[];
  showActions?: boolean;
}>(), {
  showActions: true,
});

const shouldShowActions = computed(() => props.showActions);
```

**Rule:** For controls that gate operational actions (`Release`, `Unschedule`, `Assign`, `Score`), optional Boolean props must declare explicit defaults via `withDefaults` so UI access is not accidentally hidden.

**Detection:**
```bash
rg -n "showActions\\?: boolean|enableAssign\\?: boolean|show.*Actions\\?: boolean" src/features --glob "*.vue"
rg -n "defineProps<\\{[\\s\\S]*showActions\\?: boolean[\\s\\S]*\\}\\>" src/features --glob "*.vue" | rg -v "withDefaults"
```

---

### CP-032: Leveled Categories Must Not Mix Base and Level Match Scopes

| Field | Value |
|-------|-------|
| **Added** | 2026-02-19 |
| **Source Bug** | Command Center showed a completed category as active with `vs TBD` from stale base bracket matches |
| **Severity** | High |
| **Status** | ✅ Active |

**Model (API):** A category's matches live in scopes. The base scope (`S#<category>#`) holds the pool stage. Elimination play lives **either** in the base scope (the category elimination stage, `category.eliminationStageId`) **or** in level scopes (one bracket per level), never both. `GET .../categories/{categoryId}/matches` returns base and level scopes together on purpose (completed pool matches plus level matches), so a category that had both kinds of elimination would show stale `vs TBD` matches from the one not being played.

**Anti-Pattern (❌):**
```typescript
// Client-side scope picking to hide one of two elimination brackets.
const shown = matches.filter((m) => (hasLevels ? m.levelId : !m.levelId));
```

**Correct Pattern (✅):**
```typescript
// services/api/src/matches/level-service.ts (generateLevels): the server refuses the second kind.
if (category.eliminationStageId) throw errors.conflict('ELIMINATION_EXISTS', 'Delete the elimination stage before generating levels.');
```

**Rule:** The server keeps the two kinds of elimination apart; clients do not filter scopes to work around a category that has both. Enforced in the API (tests in `services/api/test/brackets.test.ts`): levels and level brackets cannot be generated while the category has an elimination stage (409 `ELIMINATION_EXISTS`), and a category elimination stage cannot be generated while any level has a bracket (409 `LEVEL_BRACKETS_EXIST`). Levels without brackets do not block, because levels cannot be deleted through the API.

**Detection:**
```bash
# The guard must be present in generateLevels.
rg -n "ELIMINATION_EXISTS" services/api/src/matches/level-service.ts services/api/src/matches/bracket-service.ts
# No client-side scope filtering to hide a second elimination bracket.
rg -n "hasLevels \? .*levelId" src
```

---

### CP-033: Live View Must Be Read-Only; Operations Belong in Command Center

| Field | Value |
|-------|-------|
| **Added** | 2026-02-19 |
| **Source Bug** | Live View exposed auto-schedule/assignment actions, causing accidental operational changes from a view-only screen |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```vue
<!-- Live View -->
<active-matches-section
  :matches="enrichedInProgressMatches"
  @complete-match="openCompleteMatchDialog"
  @enter-score="openScoreDialog"
  @unschedule="handleUnschedule"
/>

<match-queue-list
  :matches="enrichedPendingMatches"
  :auto-assign-enabled="autoAssignEnabled"
  :auto-start-enabled="autoStartEnabled"
  @manual-assign="handleManualAssign"
/>
```

**Correct Pattern (✅):**
```vue
<!-- Live View (read-only) -->
<active-matches-section
  :matches="enrichedInProgressMatches"
  :show-actions="false"
/>

<match-queue-list
  :matches="enrichedPendingMatches"
  :auto-assign-enabled="autoAssignEnabled"
  :auto-start-enabled="autoStartEnabled"
  :read-only="true"
/>

<!-- Command Center -->
<v-btn @click="openAutoScheduleDialog">Auto-Schedule</v-btn>
<v-switch :model-value="autoAssignEnabled" @update:model-value="toggleAutoAssign(!!$event)" />
<v-switch :model-value="autoStartEnabled" @update:model-value="toggleAutoStart(!!$event)" />
```

**Rule:** `viewMode === 'queue'` (Live View) must not expose operational controls (assign, release, complete, auto-schedule, auto-start toggles). Operational controls must live in `viewMode === 'command'` only.

**Detection:**
```bash
rg -n "viewMode === 'queue'|Live View|show-actions=\"false\"|read-only=\"true\"" src/features/tournaments/views/MatchControlView.vue
rg -n "@manual-assign|@toggle-auto-assign|@toggle-auto-start|@complete-match|@unschedule" src/features/tournaments/views/MatchControlView.vue
```

---

### CP-034: App Build Typecheck Must Scope to `src/` and Keep Shared Types in Sync

| Field | Value |
|-------|-------|
| **Added** | 2026-02-20 |
| **Source Bug** | Production build blocked by `vue-tsc -b` errors from stale test imports and shared model drift |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```json
{
  "include": ["src/**/*.ts", "src/**/*.tsx", "src/**/*.vue", "tests/**/*.ts"]
}
```
```typescript
// Shared type missing properties used across multiple views
export interface User {
  id: string;
  email: string;
  displayName: string;
  role: UserRole;
}
```

**Correct Pattern (✅):**
```json
{
  "include": ["src/**/*.ts", "src/**/*.tsx", "src/**/*.vue"]
}
```
```typescript
// Shared type matches actual UI/store usage
export interface User {
  id: string;
  email: string;
  displayName: string;
  role: UserRole;
  phone?: string;
  isActive?: boolean;
  lastLoginAt?: Date;
}
```

**Rule:** `tsconfig.app.json` is for application build type-checking only; keep test-only files out of this include list and update central shared types in `src/types/index.ts` whenever new cross-feature fields are introduced.

**Detection:**
```bash
rg -n "\"tests/\\*\\*/\\*.ts\"" tsconfig.app.json
rg -n "isActive|lastLoginAt|autoAssignEnabled|calledAt|categoryName|courtName|MatchEvent" src/types/index.ts
```

---

### CP-035: Categories Page Must Use Card-Only Category UI with Category-Level Format Mapping

| Field | Value |
|-------|-------|
| **Added** | 2026-02-22 |
| **Source Bug** | Categories screen duplicated category representation and showed misleading format labels/actions |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```vue
<!-- Duplicate category UIs on same screen -->
<category-management />
<v-list>
  <v-list-item v-for="category in categories" />
</v-list>

<!-- Separate card grid repeats the same categories -->
<category-registration-stats />
```
```typescript
// Display assumes one property and defaults silently
const formatLabel = FORMAT_LABELS[category.format] || 'Single Elimination';
```
```vue
<!-- Multiple cramped action buttons at card bottom -->
<v-card-actions>
  <v-btn>Manage</v-btn>
  <v-btn>Seeds</v-btn>
  <v-btn>Open Check-in</v-btn>
</v-card-actions>
```

**Correct Pattern (✅):**
```vue
<!-- Keep one category representation: cards only -->
<category-management /> <!-- header + dialogs only -->
<category-registration-stats /> <!-- single source of category cards -->
```
```typescript
// Resolve format/type from category-level fields before rendering chips
const resolvedFormat = resolveCategoryFormat(category);
const resolvedType = resolveCategoryType(category);
```
```vue
<!-- One visible primary CTA + top-right overflow menu for secondary actions -->
<v-card-title>
  <v-menu><v-list-item title="Manage" /></v-menu>
</v-card-title>
<v-card-actions>
  <v-btn block>{{ primaryActionLabel }}</v-btn>
</v-card-actions>
```

**Rule:** On Tournament Categories page, categories must appear only in card grid (no duplicate top list). Cards must render format/type from category-level data mapping, and expose secondary actions through a header menu while keeping one always-visible primary CTA.

**Detection:**
```bash
rg -n "Category List|v-list-item\\s+v-for=\\\"category in categories\\\"" src/features/tournaments/components/CategoryManagement.vue
rg -n "FORMAT_LABELS\\[stats\\.category\\.format\\]|FORMAT_LABELS\\[category\\.format\\]\\s*\\|\\|\\s*'Single Elimination'" src/features/tournaments/components/CategoryRegistrationStats.vue src/features/tournaments/components/CategoryManagement.vue
rg -n "<v-card-actions>[\\s\\S]*Manage[\\s\\S]*Seeds[\\s\\S]*Open Check-in" src/features/tournaments/components/CategoryRegistrationStats.vue
```

---

### CP-036: Pool Standings `W` Column Must Show Match Wins (Not Derived Composite Score)

| Field | Value |
|-------|-------|
| **Added** | 2026-02-22 |
| **Source Bug** | Pool schedule table displayed `W` values like `600/333/133` instead of win counts |
| **Severity** | High |
| **Status** | 🗄️ Retired 2026-12-01 (code removed) |

**Anti-Pattern (❌):**
```vue
<!-- W column multiplies unrelated metrics -->
<td>{{ (participant.winRate * participant.matchPoints).toFixed(0) }}</td>
```

**Correct Pattern (✅):**
```typescript
// Carry explicit match wins from aggregate stats
participant.matchesWon = entry.matchesWon;
```
```vue
<!-- W column renders actual number of wins -->
<td>{{ participant.matchesWon }}</td>
```

**Rule:** In pool standings UI, `W` must be bound to explicit match wins (`matchesWon`). Do not compute `W` from `winRate`, `matchPoints`, or other composite values.

**Detection:**
```bash
# Retired 2026-12-01 (issue 202): the code this pattern guarded was removed, so there is nothing to scan.
true
```

---

### CP-189: Pool Standings And Pool-To-Elimination Seeding Must Share One Canonical Ranking Helper

| Field | Value |
|-------|-------|
| **Added** | 2026-04-18 |
| **Source Bug** | Smart-bracket standings ranked teams by `MP -> W -> GD -> PD`, but bracket seeding used a separate `winRate -> pointDifference -> pointsFor` leaderboard |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
// UI standings path
const standings = matches.map((match) => computeSmartBracketEntry(match));
standings.sort((a, b) =>
  b.matchPoints - a.matchPoints ||
  b.matchesWon - a.matchesWon ||
  b.gameDifference - a.gameDifference ||
  b.pointDifference - a.pointDifference
);

// Bracket seeding path recomputes a different leaderboard
participants.sort((a, b) =>
  b.matchPoints - a.matchPoints ||
  b.winRate - a.winRate ||
  b.pointDifference - a.pointDifference ||
  b.pointsFor - a.pointsFor
);
```
```typescript
// Generator fallback silently invents qualifier order
const qualifiers = options.precomputedQualifierRegistrationIds?.length
  ? options.precomputedQualifierRegistrationIds
  : extractPoolQualifiers(matches, participants, settings);
```

**Correct Pattern (✅):**
```typescript
const standings = buildPoolStandingsEntries({
  participants,
  matches,
});

const advancingRegistrationIds = standings
  .slice(0, qualifiersPerCategory)
  .map((entry) => entry.registrationId);
```
```typescript
await generatePoolEliminationBracket(tournamentId, categoryId, {
  advancingRegistrationIds,
  bracketName,
});
```

**Rule:** Pool standings must be calculated once through the shared canonical helper, and every pool-facing consumer must reuse that ordered output. Smart-bracket standings, pool draw standings, pool leveling/global rank, published standings snapshots, and pool-to-elimination seeding must not maintain their own ranking formulas. Pool-to-elimination generation must require the precomputed ordered advancing registration IDs instead of recomputing or falling back to a second qualifier algorithm.

**Snapshot Extension:** The smart-bracket `Pre-Elim Snapshot` is still a pool-only standings view. It must reuse the same shared pool standings helper as `Pool Results`, even after the category transitions to elimination. Do not route that tab back through the generic leaderboard pipeline or any other derived ranking engine, or it can go empty or diverge from the seeds that generated the bracket.

**Tie-Breaker Extension:** When all explicit pool metrics are equal (`MP`, `W`, `GD`, `PD`, `gamesWon`), every consumer must feed the shared helper the same fallback participant order. Do not rely on raw Firestore query order or incidental stable-sort behavior, because one-off Firestore reads and `fetchRegistrations()` can return different source orders and silently swap exact-tied seeds between smart-bracket standings and generated brackets.

**Anti-Pattern (❌):**
```typescript
const standings = buildPoolStandingsEntries(
  registrations.map((registration) => ({
    registrationId: registration.id,
    participantName: resolveParticipantName(registration),
  })),
  matches,
);
```

**Correct Pattern (✅):**
```typescript
const standings = buildPoolStandingsEntries(
  toPoolStandingsParticipants(
    registrations,
    (registration) => resolveParticipantName(registration),
  ),
  matches,
);
```

**Detection:**
```bash
rg -n "sortWithBWFTiebreaker|aggregateStats|extractPoolQualifiers|winRate[^\n]*pointDifference|pointDifference[^\n]*pointsFor" src/composables/usePoolLeveling.ts src/stores/tournaments.ts --glob "*.ts"
rg -n "buildPoolStandingsEntries" packages/domain/src/standings/poolStandings.ts packages/domain/src/pools/leveling.ts src/composables/usePoolLeveling.ts src/composables/usePublishSnapshot.ts src/features/brackets/components/RoundRobinStandings.vue src/features/brackets/components/PoolDrawView.vue --glob "*.ts" --glob "*.vue"
rg -n "toPoolStandingsParticipants" src/composables/usePoolLeveling.ts src/composables/usePublishSnapshot.ts src/features/brackets/components/RoundRobinStandings.vue src/features/brackets/components/PoolDrawView.vue --glob "*.ts" --glob "*.vue"
rg -n "useLeaderboard|generateSnapshot|aggregateStats|sortWithBWFTiebreaker" src/features/brackets/components/SmartBracketView.vue src/features/brackets/components/StandingsTab.vue --glob "*.vue" --glob "*.ts"
```

---

### CP-037: Category Lifecycle Must Derive `Schedule` Step From Match-Level Schedule Fields

| Field | Value |
|-------|-------|
| **Added** | 2026-02-22 |
| **Source Bug** | Categories cards could deadlock on `Schedule` when no matches existed yet, and public schedule leaked court-oriented assumptions |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
const allPlanned = categoryMatches.length > 0 &&
  categoryMatches.every((match) => Boolean(match.plannedStartAt));
const scheduleDone = schedulePublished || allPlanned;

// With 0 matches, scheduleDone stays false forever (Generate Bracket stays blocked)
```
```vue
<!-- Public schedule shows court metadata -->
<td>{{ match.courtName || '—' }}</td>
```

**Correct Pattern (✅):**
```typescript
const categoryMatches = matches.filter((match) => match.categoryId === category.id);
const schedulePublished = categoryMatches.some(
  (match) => match.scheduleStatus === 'published' || Boolean(match.publishedAt)
);
const allPlanned = categoryMatches.every((match) => Boolean(match.plannedStartAt));
const scheduleDone = schedulePublished || allPlanned;

if (!scheduleDone && categoryMatches.length > 0) return 'schedule';
```
```vue
<!-- Public participant schedule: time/category/opponent only -->
<v-list-item-title>{{ matchup }}</v-list-item-title>
<v-list-item-subtitle>{{ roundLabel }}</v-list-item-subtitle>
```

**Rule:** The Categories lifecycle must include `Schedule` between Setup and Check-in, and compute completion from category match schedule fields (`scheduleStatus`/`publishedAt` preferred, `plannedStartAt` fallback). `allPlanned` must use `every()` without a `length > 0` guard so empty match lists are vacuously complete and bracket generation is not blocked. Public schedule views must not render courts/court IDs.

**Detection:**
```bash
if ! rg -q "type PhaseKey = 'setup' \\| 'schedule' \\| 'checkin'" src/features/tournaments/components/CategoryRegistrationStats.vue; then
  echo "Violation: Schedule phase missing from category lifecycle"
fi
rg -n "categoryMatches\\.length > 0 && categoryMatches\\.every\\(\\(match\\) => Boolean\\(match\\.plannedStartAt\\)\\)" src/features/tournaments/components/CategoryRegistrationStats.vue
rg -n "scheduleStatus === 'published'|plannedStartAt|scheduleDone" src/features/tournaments/components/CategoryRegistrationStats.vue
if rg -n "courtId|courtName|\\bCourt\\b" src/features/public/views/PublicScheduleView.vue; then
  echo "Violation: Public schedule leaks court fields"
fi
```

---

### CP-038: Match Control Schedule Table Must Use Public-State Quick Filters, Time-First Sort, and Keep Manual Score Visible For Pre-Match Rows

| Field | Value |
|-------|-------|
| **Added** | 2026-02-22 |
| **Updated** | 2026-04-17 |
| **Source Bug** | Compact All Matches rows hid manual score entry behind assignment state, blocking organizers from entering pre-match scores |
| **Severity** | Medium |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
const scheduleFilters = ref({
  status: 'all',
  sortBy: 'round',
  sortDesc: false,
});
```
```vue
<!-- Both primary actions can appear in a single row -->
<v-btn v-if="item.status === 'ready' || item.status === 'in_progress'">Score</v-btn>
<v-btn v-if="!item.courtId && (item.status === 'scheduled' || item.status === 'ready')">Assign</v-btn>
```
```vue
<!-- Public state is low-emphasis and easy to miss -->
<v-chip variant="tonal" color="grey">Not Scheduled</v-chip>
```

**Correct Pattern (✅):**
```typescript
const scheduleFilters = ref({
  status: 'all',
  publicState: 'all',
  sortBy: 'time',
  sortDesc: false,
});
```
```typescript
function getPrimaryRowAction(match: Match): 'score' | 'assign' | null {
  if (canAssignCourtToMatch(match)) return 'assign';
  if (canScoreMatch(match)) return 'score';
  return null;
}
```
```vue
<!-- Mutually exclusive CTA hides score entry for pre-match rows -->
<v-btn v-if="getPrimaryRowAction(item) === 'score'">Score</v-btn>
<v-btn v-else-if="getPrimaryRowAction(item) === 'assign'">Assign</v-btn>
```

**Rule:** In Match Control → All Matches, default sorting must be planned time ascending (`plannedStartAt` fallback), public state must be filterable with quick toggles (`All/Published/Draft/Not Scheduled`), and each row must expose only one visible primary CTA (`Score` or `Assign`) with secondary actions in the overflow menu.

**Detection:**
```bash
if rg -n "getPrimaryRowAction" src/features/tournaments/views/MatchControlView.vue; then
  echo "Violation: compact Match Control rows still gate Score behind a single primary-action helper"
fi
rg -n "function canScoreMatch\\(match: Match\\): boolean \\{|return match\\.status === 'scheduled' \\|\\| match\\.status === 'ready' \\|\\| match\\.status === 'in_progress'" src/features/tournaments/views/MatchControlView.vue
rg -n "scheduleFilters\\.publicState|sortBy:\\s*'time'|v-if=\"canScoreMatch\\(item\\)\"|v-if=\"canAssignCourtToMatch\\(item\\)\"|v-else-if=\"shouldShowBlockedAssign\\(item\\)\"" src/features/tournaments/views/MatchControlView.vue
```

**Correct Pattern (✅):**
```typescript
const scheduleFilters = ref({
  status: 'all',
  publicState: 'all',
  sortBy: 'time',
  sortDesc: false,
});

function canScoreMatch(match: Match): boolean {
  return match.status === 'scheduled' || match.status === 'ready' || match.status === 'in_progress';
}
```
```vue
<!-- Keep Score available for pre-match rows, and gate Assign independently -->
<v-btn v-if="canScoreMatch(item)">Score</v-btn>
<v-btn v-if="canAssignCourtToMatch(item)">Assign</v-btn>
<v-tooltip v-else-if="shouldShowBlockedAssign(item)">
  <template #activator="{ props }">
    <span v-bind="props"><v-btn disabled>Assign</v-btn></span>
  </template>
</v-tooltip>
```

**Rule:** In Match Control → All Matches, default sorting must be planned time ascending (`plannedStartAt` fallback), public state must be filterable with quick toggles (`All/Published/Draft/Not Scheduled`), and compact rows must keep manual `Score` visible for `scheduled`, `ready`, and `in_progress` matches. `Assign` must remain independently gated by the existing assignment checks, with blocked pre-match rows still surfacing disabled assign UI and tooltip reasons.

---

### CP-039: Court Assignment Must Enforce `Scheduled + Published + Checked-In` Gate (With Admin-Only Check-In Override)

| Field | Value |
|-------|-------|
| **Added** | 2026-02-22 |
| **Source Bug** | Match Control allowed assignment for draft/not-published matches, breaking organizer lifecycle expectations |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
function canAssign(match: Match): boolean {
  return !match.courtId && (match.status === 'scheduled' || match.status === 'ready');
}
```
```typescript
// Assignment mutates planning time fields
await setDoc(matchRef, {
  courtId,
  scheduledTime: Timestamp.fromDate(new Date()),
});
```

**Correct Pattern (✅):**
```typescript
const blockers = await getAssignmentBlockers(tournamentId, matchId, categoryId, levelId, options);
if (blockers.length > 0) throw new Error(blockers.join(' | '));
```
```typescript
// Assign = operational only; planned time remains source-of-truth schedule
await setDoc(matchRef, {
  courtId,
  status: 'ready',
  assignedAt: serverTimestamp(),
}, { merge: true });
```
```typescript
// Admin override only bypasses check-in gate
if (options.ignoreCheckInGate && authStore.currentUser?.role !== 'admin') {
  throw new Error('Blocked: Only admins can assign anyway when players are not checked-in');
}
```
```typescript
const blocked = stats.value.pending - assignablePendingMatches.value.length;
if (tournamentHealth.value.label === 'Backlog' && blocked > 0 && assignablePendingMatches.value.length === 0) {
  return `${stats.value.pending} matches waiting - all blocked (players not checked in). Go to Check-in to mark players as present, or use "Assign Anyway (Admin)" from a match row's dropdown.`;
}
```

**Rule:** Both manual and auto-assignment must require three gates: match is scheduled (`plannedStartAt`/fallback), schedule is published, and both participants are checked in. Admin override may bypass only the check-in gate. Assignment must not rewrite planned schedule timestamps. The Match Control health chip must explain when backlog is blocked by check-in so operators know to use Check-in or admin override.

**Detection:**
```bash
rg -n "Blocked: Not scheduled|Blocked: Not published|Blocked: Players not checked-in|ignoreCheckInGate" src/stores/matches.ts src/features/tournaments/views/MatchControlView.vue
rg -n "assignMatchToCourt|assignedAt|plannedStartAt|scheduledTime" src/stores/matches.ts
rg -n "healthTooltip|players not checked in|Assign Anyway \\(Admin\\)" src/features/tournaments/views/MatchControlView.vue
```

---

### CP-040: Use One Scheduling Entry Point in UI (`useMatchScheduler.scheduleMatches`)

| Field | Value |
|-------|-------|
| **Added** | 2026-02-22 |
| **Source Bug** | Categories and Command Center used different scheduling wrappers, causing workflow drift and confusion |
| **Severity** | Medium |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
// Categories view directly uses time scheduler wrapper
await timeScheduler.scheduleCategory(tournamentId, categoryId, matches, config, levelId);
```
```typescript
// Command Center uses a different wrapper
await scheduler.scheduleMatches(tournamentId, { categoryId, startTime, concurrency });
```

**Correct Pattern (✅):**
```typescript
// Both Categories and Command Center call the same orchestration function
await scheduler.scheduleMatches(tournamentId, {
  categoryId,
  levelId,
  startTime,
  matchDurationMinutes,
  bufferMinutes,
  concurrency,
  respectDependencies: false,
});
```

**Rule:** UI scheduling actions (category card schedule, command center re-schedule, dashboard generate schedule) must go through `useMatchScheduler.scheduleMatches`. `useTimeScheduler` remains the engine utility layer and publish/unpublish helper, not a separate UI entrypoint. In multi-category mode:
`sequential` = categories run one after another with shared pool;
`parallel_partitioned` = categories run in same time window with explicit per-category court budgets.

**Detection:**
```bash
rg -n "scheduleCategory\\(" src/features/tournaments/views/CategoriesView.vue src/features/tournaments/dialogs/AutoScheduleDialog.vue src/features/tournaments/views/TournamentDashboardView.vue
rg -n "scheduleMatches\\(" src/features/tournaments/views/CategoriesView.vue src/features/tournaments/dialogs/AutoScheduleDialog.vue src/features/tournaments/views/TournamentDashboardView.vue
rg -n "parallel_partitioned|setCategoryBudget|Court Partition" src/features/tournaments/dialogs/AutoScheduleDialog.vue
```

---

### CP-041: Never Query Tournament Root `/match_scores`; Always Use Category/Level Scope

| Field | Value |
|-------|-------|
| **Added** | 2026-02-23 |
| **Source Bug** | Legacy root `/tournaments/{id}/match_scores` queries drifted from category-scoped data model and bypassed scheduling gates |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
const queueQuery = query(
  collection(db, `tournaments/${tournamentId}/match_scores`),
  where('status', '==', 'scheduled')
);
```

**Correct Pattern (✅):**
```typescript
const queueQuery = query(
  collection(db, `tournaments/${tournamentId}/categories/${categoryId}/match_scores`),
  where('status', '==', 'scheduled')
);
```
```typescript
const levelQuery = query(
  collection(db, `tournaments/${tournamentId}/categories/${categoryId}/levels/${levelId}/match_scores`),
  where('status', '==', 'scheduled')
);
```

**Rule:** Operational match data must be read/written via category/level scoped paths. Root tournament `/match_scores` paths are deprecated and must not be used for queueing, auto-assignment, or consistency checks.

**Detection:**
```bash
rg -n "tournaments/\\$\\{tournamentId\\}/match_scores" src/composables src/stores src/features --glob "*.ts" --glob "*.vue"
```

---

### CP-042: Do Not Hide Schedule Actions Based Only on `matchesCount`

| Field | Value |
|-------|-------|
| **Added** | 2026-02-23 |
| **Source Bug** | Category menu/CTA lost `Schedule` action even after setup because match cache count was 0 |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
function isScheduleAvailable(stats: CategoryStats): boolean {
  return stats.matchesCount > 0;
}
```

**Correct Pattern (✅):**
```typescript
function isScheduleAvailable(stats: CategoryStats): boolean {
  if (stats.category.status === 'completed') return false;
  return stats.matchesCount > 0 || stats.ready >= 2 || stats.checkInStarted || hasBracket(stats);
}
```

**Rule:** Schedule entry points (menu + primary CTA) must stay available once a category is operationally ready (setup/check-in/bracket context), even if in-memory match cache is temporarily empty.

**Detection:**
```bash
rg -n "function isScheduleAvailable\\(stats: CategoryStats\\).*matchesCount > 0" src/features/tournaments/components/CategoryRegistrationStats.vue
```

---

### CP-043: Court Assignment Must Move Matches to `in_progress`, and Release Must Prompt Keep vs Clear Scores

| Field | Value |
|-------|-------|
| **Added** | 2026-02-23 |
| **Source Bug** | Public Schedule "Now Playing" stayed empty while matches were already on courts because assignment left status at `ready`; release always cleared in-progress scores without operator choice |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
// Assignment leaves match in queue-like status
batch.set(doc(db, matchScoresPath, matchId), {
  courtId,
  status: 'ready',
}, { merge: true });
```
```typescript
// Release path always clears in-progress state
await matchStore.unscheduleMatch(tournamentId, matchId, categoryId, courtId, levelId, {
  clearInProgressState: match.status === 'in_progress',
});
```

**Correct Pattern (✅):**
```typescript
// Assignment means match is on court/live
batch.set(doc(db, matchScoresPath, matchId), {
  courtId,
  status: 'in_progress',
  startedAt: serverTimestamp(),
}, { merge: true });
```
```typescript
// Release asks operator to keep or clear scores, then returns to ready queue
const shouldClearInProgressState = match.status === 'in_progress' && releaseScoreHandling.value === 'clear';
await matchStore.unscheduleMatch(tournamentId, matchId, categoryId, courtId, levelId, {
  clearInProgressState: shouldClearInProgressState,
  returnStatus: 'ready',
});
```

**Rule:** In operational views, "on court" must map to `in_progress` so public live panels and court state remain consistent. Releasing an in-progress match must explicitly ask whether scores are preserved or cleared before returning to `ready`.

**Detection:**
```bash
rg -n "assignMatchToCourt|status: 'in_progress'|startedAt: serverTimestamp\\(\\)" src/stores/matches.ts src/stores/tournaments.ts
rg -n "releaseScoreHandling|clearInProgressState: shouldClearInProgressState|returnStatus: 'ready'" src/features/tournaments/views/MatchControlView.vue
```

---

### CP-044: Pool Scheduling Must Block Missing Pool Brackets Before Running Scheduler

| Field | Value |
|-------|-------|
| **Added** | 2026-02-23 |
| **Source Bug** | Pool-to-elimination categories showed contradictory scheduling feedback (`0 scheduled` success + warning) and still exposed `Schedule Times` in overflow before bracket generation |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
const result = await runSequentialSchedule(start);
lastResult.value = { totalScheduled: result.stats.scheduledCount, ... };

if (result.stats.scheduledCount === 0) {
  const poolCategoriesWithNoStage = selectedCategories.value.filter(
    (category) => category.format === 'pool_to_elimination' && category.poolStageId == null
  );
  if (poolCategoriesWithNoStage.length > 0) {
    notificationStore.showToast('warning', 'Pool brackets not generated ...');
  }
}
```
```vue
<v-list-item
  v-if="isScheduleAvailable(stats)"
  title="Schedule Times"
/>
```

**Correct Pattern (✅):**
```typescript
const poolCategoriesWithNoStage = selectedCategories.value.filter(
  (category) => category.format === 'pool_to_elimination' && category.poolStageId == null
);
if (poolCategoriesWithNoStage.length > 0) {
  notificationStore.showToast('warning', 'Pool brackets not generated ...');
  return;
}

loading.value = true;
const result = await runSequentialSchedule(start);
```
```vue
<v-list-item
  v-if="isScheduleAvailable(stats) && !(stats.resolvedFormat === 'pool_to_elimination' && stats.category.poolStageId == null)"
  title="Schedule Times"
/>
```

**Rule:** For `pool_to_elimination`, scheduling entry points must be blocked until `poolStageId` exists. The scheduler dialog must preflight this before executing scheduling logic so users see one clear warning and no contradictory `0 scheduled` draft/success state.

**Detection:**
```bash
if rg -n -U "if \\(result\\.stats\\.scheduledCount === 0\\)[\\s\\S]*pool_to_elimination" src/features/tournaments/dialogs/AutoScheduleDialog.vue; then
  echo "Violation: pool bracket guard runs after scheduler result"
fi
if rg -n "v-if=\"isScheduleAvailable\\(stats\\)\"$" src/features/tournaments/components/CategoryRegistrationStats.vue; then
  echo "Violation: Schedule Times menu not gated by poolStageId"
fi
rg -n "const poolCategoriesWithNoStage = selectedCategories\\.value\\.filter" src/features/tournaments/dialogs/AutoScheduleDialog.vue
rg -n "pool_to_elimination' && stats\\.category\\.poolStageId == null" src/features/tournaments/components/CategoryRegistrationStats.vue
```

---

### CP-045: Category Phase Detection Must Be Match-Scope Aware (Pool/Level/Elim)

| Field | Value |
|-------|-------|
| **Added** | 2026-02-25 |
| **Source Bug** | Category cards got stuck in wrong lifecycle step because one global `scheduleDone` flag and one generic bracket check were reused across pool, level, and elimination phases |
| **Severity** | Critical |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
const scheduleDone = schedulePublished || allPlannedTimes;
if (scheduleDone) return 'elimination';

function hasBracketForCategory(category: Category): boolean {
  return category.poolStageId != null || category.stageId != null || category.eliminationStageId != null;
}
```

**Correct Pattern (✅):**
```typescript
const poolMatches = categoryMatches.filter((m) => Boolean(m.groupId) && !m.levelId);
const levelMatches = categoryMatches.filter((m) => Boolean(m.levelId));
const elimMatches = categoryMatches.filter((m) => !m.groupId && !m.levelId);

const poolMatchesScheduled = poolMatches.length > 0 && poolMatches.every((m) => Boolean(m.plannedStartAt));
const levelMatchesScheduled = levelMatches.length > 0 && levelMatches.every((m) => Boolean(m.plannedStartAt));
const elimMatchesScheduled = elimMatches.length > 0 && elimMatches.every((m) => Boolean(m.plannedStartAt));

const poolSchedulePublished = poolMatches.some((m) => Boolean(m.publishedAt) || m.scheduleStatus === 'published');
const levelSchedulePublished = levelMatches.some((m) => Boolean(m.publishedAt) || m.scheduleStatus === 'published');
const elimSchedulePublished = elimMatches.some((m) => Boolean(m.publishedAt) || m.scheduleStatus === 'published');

function hasPoolStage(category: Category): boolean {
  return category.poolStageId != null;
}

function hasEliminationBracket(category: Category): boolean {
  return category.eliminationStageId != null || category.stageId != null;
}
```

**Rule:** Category lifecycle phase logic must derive schedule/publish/complete state per match scope (`pool`, `level`, `elim`) and must not treat `poolStageId` as proof that elimination bracket exists.

**Detection:**
```bash
rg -n "scheduleDone|hasPlannedTimes|allPlannedTimes|schedulePublished|hasBracketForCategory" src/features/tournaments/components/CategoryRegistrationStats.vue
rg -n "poolMatchesScheduled|levelMatchesScheduled|elimMatchesScheduled|poolSchedulePublished|levelSchedulePublished|elimSchedulePublished" src/features/tournaments/components/CategoryRegistrationStats.vue
rg -n "poolCompletedAt: null|levelingStatus: null|levelCount: null|levelsVersion: null|poolPhase: 'pool'|eliminationStageId: null" src/stores/tournaments.ts
```

---

### CP-046: Front Desk Rapid Check-In Must Resolve Typed Participant Names and Bulk Rows Must Visually Mark Checked-In State

| Field | Value |
|-------|-------|
| **Added** | 2026-02-26 |
| **Source Bug** | Front desk operators could not check in by typing participant name, and bulk list rows did not clearly show which participants were already checked in |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
if (parsed.kind === 'registration') {
  const registration = eligibleRegistrations.value.find((item) => item.id === parsed.value);
  if (!registration) throw new Error('No matching participant for scanned code');
  return registration;
}
```
```vue
<v-list-item
  v-for="row in rows"
  :key="row.id"
  :title="row.name"
/>
```

**Correct Pattern (✅):**
```typescript
const typedMatch = findRegistrationByTypedQuery(
  parsed.value,
  eligibleRegistrations.value,
  options.getParticipantName
);
if (typedMatch.type === 'match') return matchedRegistration;
if (typedMatch.type === 'ambiguous') {
  throw new Error('Multiple participants match this name. Type more of the name or use bib number.');
}
```
```vue
<v-list-item
  :class="[
    'bulk-checkin-panel__row',
    `bulk-checkin-panel__row--${row.status ?? 'unknown'}`
  ]"
>
  <v-chip :color="getStatusColor(row.status)" variant="tonal">
    {{ getStatusLabel(row.status) }}
  </v-chip>
</v-list-item>
```
```vue
<v-list v-if="searchSuggestions.length > 0" data-testid="rapid-search-results">
  <v-list-item
    v-for="row in searchSuggestions"
    :key="row.id"
    :title="row.name"
  >
    <template #append>
      <v-btn
        data-testid="search-suggestion-checkin-btn"
        :disabled="row.status !== 'approved'"
      >
        Check In
      </v-btn>
    </template>
  </v-list-item>
</v-list>
```

**Rule:** Rapid check-in input must support typed participant-name resolution (with explicit ambiguity handling) in addition to scanned bib/ID values, and rapid mode should surface live typed-name suggestions so operators can select a participant directly. Bulk mode must make checked-in state obvious via both status chip and row styling.

**Detection:**
```bash
if ! rg -n "findRegistrationByTypedQuery\\(" src/features/checkin/composables/useFrontDeskCheckInWorkflow.ts; then
  echo "Violation: rapid check-in missing typed-name fallback"
fi
if ! rg -n "rapid-search-results|search-suggestion-checkin-btn|searchSuggestions" src/features/checkin/components/RapidCheckInPanel.vue; then
  echo "Violation: rapid check-in missing live typed-name suggestion list"
fi
if ! rg -n "bulk-checkin-panel__row--checked_in|getStatusColor\\(row.status\\)|getStatusLabel\\(row.status\\)" src/features/checkin/components/BulkCheckInPanel.vue; then
  echo "Violation: bulk checked-in rows are not visually differentiated"
fi
```

---

### CP-047: Shallow-Mounted Vuetify Error-State Tests Must Assert Reactive State (Not Nested Stub Text)

| Field | Value |
|-------|-------|
| **Added** | 2026-02-27 |
| **Source Bug** | Public view tests failed even though not-found logic worked, because `wrapper.text()` did not include text rendered inside shallow-stubbed Vuetify components |
| **Severity** | Medium |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
const wrapper = shallowMount(PublicScheduleView, {
  global: { stubs: ['v-alert'] },
});
await flushPromises();
expect(wrapper.text()).toContain('Tournament not found');
```

**Correct Pattern (✅):**
```typescript
const wrapper = shallowMount(PublicScheduleView, { global: { stubs } });
await flushPromises();

const vm = wrapper.vm as unknown as { notFound: boolean | { value: boolean } };
expect(readBoolean(vm.notFound)).toBe(true);
expect(mockDeps.subscribeTournament).not.toHaveBeenCalled();
```

**Rule:** When testing error/not-found branches in `shallowMount` tests with Vuetify stubs, assert reactive state and side effects (`notFound`, skipped subscriptions) instead of expecting nested UI text in `wrapper.text()`.

**Detection:**
```bash
rg -n "wrapper\\.text\\(\\)\\.toContain\\('Tournament not found'\\)" tests/unit tests/integration --glob "*.test.ts"
```

---

### CP-048: Scripts Moved Under `scripts/` Must Resolve and Use Repo Root for Root-Level Commands

| Field | Value |
|-------|-------|
| **Added** | 2026-02-27 |
| **Source Bug** | `start-dev-terminal.sh` failed after moving to `scripts/` because it ran root-level paths (`functions/`, `node_modules/.bin`) from `scripts/` |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```bash
SCRIPT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"
cd "$SCRIPT_DIR"

cd functions && npm run build
./node_modules/.bin/firebase emulators:start
```

**Correct Pattern (✅):**
```bash
SCRIPT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$PROJECT_ROOT"

cd "$PROJECT_ROOT/functions" && npm run build
cd "$PROJECT_ROOT"
./node_modules/.bin/firebase emulators:start
```

**Rule:** Any script located in `scripts/` that invokes root-level folders (`functions/`, `node_modules/`, root `npm run`) must resolve `PROJECT_ROOT` from `SCRIPT_DIR/..` and execute those commands from repo root (or absolute root paths).

**Detection:**
```bash
if rg -n 'cd "\\$SCRIPT_DIR"' scripts/start-dev-terminal.sh >/dev/null && rg -n '^cd functions|do script "cd '\\''\\$SCRIPT_DIR'\\''' scripts/start-dev-terminal.sh >/dev/null; then
  echo "Violation: start-dev-terminal.sh still assumes it runs from repo root"
fi
rg -n 'PROJECT_ROOT=|cd "\\$PROJECT_ROOT/functions"|do script "cd '\\''\\$PROJECT_ROOT'\\''' scripts/start-dev-terminal.sh
```

---

### CP-049: Dialog Open Watchers Must Handle `modelValue=true` on Initial Mount

| Field | Value |
|-------|-------|
| **Added** | 2026-02-27 |
| **Source Bug** | Create Levels dialog opened with empty data until level count changed because preview load watcher did not run when mounted already open |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
watch(
  () => props.modelValue,
  async (isOpen) => {
    if (!isOpen) return;
    await reloadPreview();
  }
);
// If component mounts with modelValue=true, callback never runs.
```

**Correct Pattern (✅):**
```typescript
watch(
  () => props.modelValue,
  async (isOpen) => {
    if (!isOpen) return;
    await reloadPreview();
  },
  { immediate: true }
);
```

**Rule:** Any dialog/component that loads data when opened via `watch(() => props.modelValue, ...)` must support initial mount in already-open state (`modelValue=true`) by using `immediate: true` (or equivalent `onMounted` open-state check).

**Fixed 2026-12-01 (issue 158, AUD-057):** WalkoverDialog, ScoringQrDialog, ManualScoreDialog and StateChangeDialog now use `immediate: true`; ManualScoreDialog and ScoringQrDialog have mount-open tests. Still flagged by the detection below, left to the owners of that code: AssignCourtDialog and SelectMatchForCourtDialog (Match Control only) and ScheduleMatchDialog (no importer).

**Detection:**
```bash
for f in $(rg -l "watch\\(\\s*\\(\\) => props\\.modelValue" src/features --glob "*.vue"); do
  if ! rg -n -U "watch\\(\\s*\\(\\) => props\\.modelValue[\\s\\S]{0,260}immediate:\\s*true" "$f" >/dev/null; then
    echo "Violation: modelValue watcher may miss initial open load => $f"
  fi
done
```

---

### CP-050: Categories Must Expose Draft Schedule Via Match Control Deep Link

| Field | Value |
|-------|-------|
| **Added** | 2026-02-27 |
| **Source Bug** | Category had draft scheduled matches but operators could only see "View Public Schedule" (published-only), so draft schedule was not visible |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```vue
<!-- Only published schedule entry is available -->
<v-list-item
  title="View Public Schedule"
  :disabled="!hasPublishedSchedule(stats)"
  @click="emit('view-public-schedule', stats.category)"
/>
```
```typescript
// No draft route handler
// CategoriesView lacks @view-draft-schedule binding and match-control draft query routing.
```

**Correct Pattern (✅):**
```vue
<v-list-item
  v-if="hasDraftSchedule(stats)"
  title="View Draft Schedule"
  @click="emit('view-draft-schedule', stats.category)"
/>
```
```typescript
function viewDraftSchedule(category: Category): void {
  router.push({
    path: `/tournaments/${tournamentId.value}/match-control`,
    query: {
      view: 'schedule',
      category: category.id,
      publicState: 'draft',
      scheduleLayout: 'full',
    },
  });
}
```

**Rule:** If a category has planned schedule entries that are not published, Categories UI must provide a "View Draft Schedule" action and deep-link into Match Control schedule view with `publicState=draft` scoped to the category.

**Detection:**
```bash
if ! rg -n "view-draft-schedule" src/features/tournaments/components/CategoryRegistrationStats.vue >/dev/null; then
  echo "Violation: missing draft schedule menu action in CategoryRegistrationStats"
fi
if ! rg -n "@view-draft-schedule=\"viewDraftSchedule\"|publicState:\\s*'draft'|scheduleLayout:\\s*'full'|view:\\s*'schedule'" src/features/tournaments/views/CategoriesView.vue >/dev/null; then
  echo "Violation: missing draft schedule routing from CategoriesView"
fi
```

---

### CP-051: Scheduling Must Preflight Court Capacity Against Existing Draft/Published Windows

| Field | Value |
|-------|-------|
| **Added** | 2026-02-27 |
| **Source Bug** | Re-running schedule could place a category into already occupied time windows from other categories, producing `0 matches scheduled` or overlapping drafts instead of shifting to next available time |
| **Severity** | High |
| **Status** | 🗄️ Retired 2026-12-01 (code removed) |

**Anti-Pattern (❌):**
```typescript
// Directly commits new schedule from requested start.
const result = await scheduler.scheduleMatches(tournamentId, {
  categoryId,
  startTime,
  concurrency,
});
```

**Correct Pattern (✅):**
```typescript
const occupied = buildOccupiedWindows(matchStore.matches, {
  fallbackDurationMinutes: matchDuration.value,
  excludeScopes: scheduleTargets.value, // same scope can be replaced
});

const preview = await scheduler.scheduleMatches(tournamentId, {
  categoryId,
  levelId,
  startTime: requestedStart,
  concurrency,
  dryRun: true,
});

const candidate = extractScheduledWindows(preview.scheduled);
const conflict = findCapacityConflict(occupied, candidate, availableCapacity);
if (conflict) {
  requestedStart = new Date(conflict.nextBoundaryMs);
}

// Commit only after conflict-free preflight
await scheduler.scheduleMatches(tournamentId, {
  categoryId,
  levelId,
  startTime: requestedStart,
  concurrency,
});
```

**Rule:** Category scheduling flows must run a dry-run preflight and resolve start-time conflicts against existing draft/published windows before committing schedule changes. Same target scope may be excluded during reschedule.

**Detection:**
```bash
# Retired 2026-12-01 (issue 202): the code this pattern guarded was removed, so there is nothing to scan.
true
```

---

### CP-052: BYE/TBD Semantics Must Be Centralized, and Scheduler Must Exclude BYE

| Field | Value |
|-------|-------|
| **Added** | 2026-02-27 |
| **Source Bug** | Bracket views labeled BYE correctly but Match Control/Scheduler used separate logic, causing inconsistent TBD/BYE display and accidental BYE scheduling candidates |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
// BracketView.vue / DoubleEliminationBracket.vue
function isBye(match: Match, participantId: string | undefined): boolean {
  const otherParticipant = participantId === match.participant1Id
    ? match.participant2Id
    : match.participant1Id;
  return !!(otherParticipant && (match.status === 'completed' || match.winnerId));
}

function getParticipantName(registrationId: string | undefined, match?: Match): string {
  if (!registrationId) return isBye(match!, registrationId) ? 'BYE' : 'TBD';
  return resolveParticipantName(registrationId);
}
```
```typescript
// useMatchScheduler.ts
matches = adaptedMatches.filter((m) => {
  if (m.status === 'completed' || m.status === 'walkover' || m.status === 'cancelled') return false;
  return true; // BYE match can still slip through here
});
```

**Correct Pattern (✅):**
```typescript
import { useMatchSlotState } from '@/composables/useMatchSlotState';

const { getSlotState, getSlotLabel, isSchedulableMatch } = useMatchSlotState();

// UI display
const label = getSlotLabel(match, 'participant2', getParticipantName); // BYE/TBD/resolved
const isBye = getSlotState(match, 'participant2') === 'bye';

// Scheduler gate
matches = adaptedMatches.filter((m) => {
  if (!isSchedulableMatch(m)) return false; // excludes BYE + terminal statuses
  return true; // TBD remains schedulable
});
```

**Rule:** All BYE/TBD slot classification must come from `useMatchSlotState`; components must not implement local BYE/TBD inference. Auto-scheduling must call `isSchedulableMatch` so BYE matches are never scheduled while TBD placeholders remain eligible.

**Detection:**
```bash
rg -n "function isBye\(|return 'BYE'|return 'TBD'" src/features/brackets/components/BracketView.vue src/features/brackets/components/DoubleEliminationBracket.vue
```

---

### CP-053: Category Alias Parsing Must Use Word-Boundary Gender Tokens

| Field | Value |
|-------|-------|
| **Added** | 2026-02-27 |
| **Source Bug** | Display-code generator mapped `"Women's Singles"` to `MS` because `"women's"` contains `"men"` as a substring |
| **Severity** | Medium |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
const normalized = categoryName.toLowerCase();
const isMen = normalized.includes('men');
const isWomen = normalized.includes('women');
```

**Correct Pattern (✅):**
```typescript
const normalized = categoryName.toLowerCase();
const isWomen = /\bwomen(?:'s)?\b/i.test(normalized);
const isMen = /\bmen(?:'s)?\b/i.test(normalized);
```

**Rule:** Any alias/token parser that distinguishes `men` vs `women` must use word-level matching (regex boundaries or tokenization), never raw substring checks.

**Detection:**
```bash
rg -n "includes\\(['\"]men['\"]\\)|includes\\(['\"]women['\"]\\)" src/features src/composables src/stores --glob "*.ts" --glob "*.vue"
```

---

### CP-054: Pool Categories Must Not Treat `stageId` as Elimination Bracket

| Field | Value |
|-------|-------|
| **Added** | 2026-02-27 |
| **Source Bug** | Categories UI skipped the `Levels` CTA (`Setup & Generate Levels` / `Generate Levels`) because pool stage `stageId` was interpreted as elimination-ready |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
function hasEliminationBracket(category: Category): boolean {
  return category.eliminationStageId != null || category.stageId != null;
}
```
```typescript
if (format === 'pool_to_elimination' || format === 'round_robin') {
  if (hasEliminationBracket(category)) return 'elimination';
  if (ctx.poolComplete) return 'levels';
}
```

**Correct Pattern (✅):**
```typescript
function hasEliminationBracket(category: Category, format: TournamentFormat): boolean {
  if (format === 'pool_to_elimination' || format === 'round_robin') {
    return category.eliminationStageId != null;
  }
  return category.eliminationStageId != null || category.stageId != null;
}
```
```typescript
if (format === 'pool_to_elimination' || format === 'round_robin') {
  if (hasEliminationBracket(category, format)) return 'elimination';
  if (ctx.poolComplete) return 'levels';
}
```

**Rule:** For `pool_to_elimination` / `round_robin`, treat `stageId` as current stage pointer (often pool stage) and use only `eliminationStageId` to infer elimination bracket existence.

**Detection:**
```bash
if rg -n "function hasEliminationBracket\(category: Category\): boolean[\s\S]*category\.eliminationStageId != null \|\| category\.stageId != null" src/features/tournaments/components/CategoryRegistrationStats.vue; then
  echo "Violation: pool formats may misclassify pool stageId as elimination bracket"
fi
rg -n "function hasEliminationBracket\(category: Category, format: TournamentFormat\)" src/features/tournaments/components/CategoryRegistrationStats.vue
```

---

### CP-177: Pool Stage Bracket View Must Use Round-Robin-Only Split Layout Guard

| Field | Value |
|-------|-------|
| **Added** | 2026-03-03 |
| **Source Bug** | Pool-stage bracket pages were hard to read because games and pool table were not visible together in browser view |
| **Severity** | Medium |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```vue
<div class="brackets-manager-viewer">
  <div class="bracket-container brackets-viewer" />
</div>
```
```css
.bracket-container {
  overflow-x: auto;
}
/* No round-robin-specific layout: pool rounds and table stay stacked */
```

**Correct Pattern (✅):**
```vue
<div
  class="brackets-manager-viewer"
  :class="{ 'is-round-robin-stage': isRoundRobinStageLayout }"
>
  <div class="bracket-container brackets-viewer" />
</div>
```
```css
.brackets-manager-viewer.is-round-robin-stage .bracket-container :deep(.round-robin .group) {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(300px, 420px);
}

.brackets-manager-viewer.is-round-robin-stage .bracket-container :deep(.round-robin .group table) {
  grid-column: 2;
  position: sticky;
}
```

**Rule:** `BracketsManagerViewer` pool (`round_robin`) stages must apply a guarded split layout (games + table visible together on desktop) and keep mobile fallback stacked; elimination stages must remain unaffected.

**Detection:**
```bash
rg -n "is-round-robin-stage|isRoundRobinStageLayout|round-robin \\.group|round-robin \\.group table" src/features/brackets/components/BracketsManagerViewer.vue
```

---

### CP-056: Public Schedule Unpublished Banner Must Respect Visible Live Activity

| Field | Value |
|-------|-------|
| **Added** | 2026-03-03 |
| **Source Bug** | Public Schedule could show `Schedule not published yet.` even when live/queue/category activity was visible, creating contradictory state messaging |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```vue
<v-alert v-if="!hasPublishedSchedule" type="info" variant="tonal">
  Schedule not published yet.
</v-alert>
```

**Correct Pattern (✅):**
```typescript
const hasVisibleScheduleActivity = computed(() =>
  nowPlayingItems.value.length > 0 ||
  displayQueueItems.value.length > 0 ||
  recentResultItems.value.length > 0 ||
  categoryPulseItems.value.length > 0
);

const shouldShowUnpublishedScheduleAlert = computed(
  () => !hasPublishedSchedule.value && !hasVisibleScheduleActivity.value
);
```
```vue
<v-alert v-if="shouldShowUnpublishedScheduleAlert" type="info" variant="tonal">
  Schedule not published yet.
</v-alert>
```

**Rule:** Public Schedule "unpublished" messaging must be gated by both publish state and visible live/schedule activity. Never key the banner only off `!hasPublishedSchedule`.

**Detection:**
```bash
if rg -n "v-if=\"!hasPublishedSchedule\"" src/features/public/views/PublicScheduleView.vue; then
  echo "Violation: unpublished banner is keyed only to publish state"
fi
rg -n "hasVisibleScheduleActivity|shouldShowUnpublishedScheduleAlert" src/features/public/views/PublicScheduleView.vue
```

---

### CP-057: Queue Wait Labels Must Use Timestamp Fallbacks and Numeric Output

| Field | Value |
|-------|-------|
| **Added** | 2026-03-03 |
| **Source Bug** | Match queue rows could render `Waited` with no duration when `queuedAt` was missing, blocking manual urgency-threshold validation |
| **Severity** | Medium |
| **Status** | 🗄️ Retired 2026-12-01 (code removed) |

**Anti-Pattern (❌):**
```typescript
function getWaitTime(match: Match): string {
  if (!match.queuedAt) return '';
  const minutes = differenceInMinutes(new Date(), match.queuedAt);
  if (minutes < 1) return 'Just now';
  return `${minutes} min`;
}
```

**Correct Pattern (✅):**
```typescript
function getQueueTimestamp(match: Match): Date | undefined {
  return match.queuedAt ?? match.plannedStartAt ?? match.scheduledTime;
}

function getWaitMinutes(match: Match): number {
  const queueTimestamp = getQueueTimestamp(match);
  if (!queueTimestamp) return 0;
  return Math.max(0, differenceInMinutes(new Date(), queueTimestamp));
}

function getWaitTime(match: Match): string {
  const minutes = getWaitMinutes(match);
  if (minutes < 1) return '0 min';
  return `${minutes} min`;
}
```

**Rule:** Match queue wait display and urgency inputs must never depend exclusively on `queuedAt`; use `queuedAt ?? plannedStartAt ?? scheduledTime`, clamp negatives to `0`, and always render a numeric wait label.

**Detection:**
```bash
# Retired 2026-12-01 (issue 202): the code this pattern guarded was removed, so there is nothing to scan.
true
```

---

### CP-058: Pinia Firestore Mutations Must Keep Local Reactive Collections in Sync

| Field | Value |
|-------|-------|
| **Added** | 2026-03-04 |
| **Source Bug** | Category/Court UI stayed stale after add/update/maintenance actions because Firestore writes succeeded but local `categories`/`courts` refs were not updated |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
async function addCourt(tournamentId: string, courtData: CourtInput): Promise<string> {
  const docRef = await addDoc(collection(db, `tournaments/${tournamentId}/courts`), courtData);
  return docRef.id; // UI stays stale unless a separate fetch/subscription runs
}

async function setCourtMaintenance(tournamentId: string, courtId: string): Promise<void> {
  await updateDoc(doc(db, `tournaments/${tournamentId}/courts`, courtId), { status: 'maintenance' });
  // no local courts.value update
}
```

**Correct Pattern (✅):**
```typescript
const createdAt = new Date();
courts.value = [...courts.value, {
  id: docRef.id,
  tournamentId,
  name: courtData.name,
  number: courtData.number,
  status: 'available',
  createdAt,
  updatedAt: createdAt,
}];

courts.value = courts.value.map((court) =>
  court.id === courtId
    ? { ...court, status: 'maintenance', currentMatchId: undefined, updatedAt: new Date() }
    : court
);
```

**Rule:** Any Pinia action that writes to Firestore collections backing active UI lists must either (1) maintain a guaranteed live subscription for that view or (2) apply a local reactive sync update (`categories.value` / `courts.value`) in the same action path.

**Detection:**
```bash
rg -n "categories\\.value = \\[\\.\\.\\.categories\\.value, optimisticCategory\\]" src/stores/tournaments.ts
rg -n "courts\\.value = \\[\\.\\.\\.courts\\.value, optimisticCourt\\]" src/stores/tournaments.ts
rg -n "courts\\.value = courts\\.value\\.map\\(" src/stores/tournaments.ts
```

---

### CP-059: E2E Auth Redirect Assertions Must Use URL Pattern Matching

| Field | Value |
|-------|-------|
| **Added** | 2026-03-04 |
| **Source Bug** | E2E suites intermittently failed after login because tests waited for exact `'/tournaments'` while app redirects could include query/path variants (for example `/tournaments?foo=bar` or `/tournaments/...`) |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
await page.getByRole('button', { name: 'Sign In' }).click();
await page.waitForURL('/tournaments', { timeout: 10000 });
```

**Correct Pattern (✅):**
```typescript
await page.getByRole('button', { name: 'Sign In' }).click();
await page.waitForURL(/\/tournaments(?:\/|$|\?)/, { timeout: 15000 });
```

**Rule:** E2E authentication flows must not assert exact post-login URL strings for tournament landing. Use regex/predicate assertions that accept `/tournaments`, nested tournament routes, and query-bearing redirects.

**Detection:**
```bash
rg -n "waitForURL\\('/tournaments'|waitForURL\\(\"/tournaments\"" e2e
```

---

### CP-060: Public Self-Registration Must Remain Player-Safe

| Field | Value |
|-------|-------|
| **Added** | 2026-03-11 |
| **Source Bug** | Public registration exposed organizer and scorekeeper role selection, allowing privileged-looking account creation from `/register` |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
const selectedRole = ref('player');

const roleOptions = [
  { title: 'Player', value: 'player', description: 'Participate in tournaments' },
  { title: 'Tournament Organizer', value: 'organizer', description: 'Create and manage tournaments' },
  { title: 'Scorekeeper', value: 'scorekeeper', description: 'Record match scores' },
];
```
```vue
<v-select
  v-model="selectedRole"
  :items="roleOptions"
  label="I am a..."
/>
```

**Correct Pattern (✅):**
```typescript
const selectedRole = ref<UserRole>('player');
```
```vue
<v-alert type="info" variant="tonal" class="mb-3">
  Player accounts are created here. Staff and volunteer access is issued from tournament settings.
</v-alert>
```

**Rule:** The public `/register` flow may create player accounts only. Do not render organizer, scorekeeper, or other privileged role selection in public self-registration. Staff and volunteer access must be issued through staff-managed flows.

**Detection:**
```bash
if rg -n "Tournament Organizer|Scorekeeper|value: 'organizer'|value: 'scorekeeper'" src/features/auth/views/RegisterView.vue; then
  echo "Violation: privileged roles exposed in public registration"
fi
rg -n "const selectedRole = ref<UserRole>\\('player'\\)|Player accounts are created here" src/features/auth/views/RegisterView.vue
```

---

### CP-061: Volunteer Kiosk Mutations Must Use Callable Session Paths

| Field | Value |
|-------|-------|
| **Added** | 2026-03-11 |
| **Source Bug** | Volunteer routes could still mutate registrations and match scores through direct Firestore client writes, bypassing the tournament PIN session model |
| **Severity** | Critical |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
await updateDoc(
  doc(db, `tournaments/${tournamentId}/registrations`, registrationId),
  { status: 'checked_in', updatedAt: serverTimestamp() },
);

await setDoc(
  doc(db, matchScoresPath, matchId),
  { scores, status: 'completed', winnerId, updatedAt: serverTimestamp() },
  { merge: true },
);
```

**Correct Pattern (✅):**
```typescript
const sessionToken = getVolunteerSessionToken(tournamentId, 'checkin');
if (sessionToken) {
  const volunteerCheckInFn = httpsCallable(functions, 'applyVolunteerCheckInAction');
  await volunteerCheckInFn({ tournamentId, registrationId, action: 'check_in', sessionToken });
  return;
}

const scorekeeperToken = getVolunteerSessionToken(tournamentId, 'scorekeeper');
if (scorekeeperToken) {
  const updateMatchFn = httpsCallable(functions, 'updateMatch');
  await updateMatchFn({
    tournamentId,
    categoryId,
    matchId,
    status: 'in_progress',
    scores,
    sessionToken: scorekeeperToken,
  });
  return;
}
```

**Rule:** Any mutation triggered from check-in or scorekeeper volunteer sessions must go through a callable that validates the tournament-scoped session token. Direct Firestore writes remain acceptable only for authenticated staff paths.

**Detection:**
```bash
rg -n "applyVolunteerCheckInAction|applyVolunteerMatchUpdate|getVolunteerSessionToken" src/stores/registrations.ts src/stores/matches.ts
```

---

### CP-062: Bracket Primary ID Queries Must Preserve Numeric IDs

| Field | Value |
|-------|-------|
| **Added** | 2026-03-11 |
| **Source Bug** | Volunteer score submissions reached `updateMatch`, but the Cloud Function storage adapter queried bracket matches with string IDs while Firestore stored primary `id` fields as numbers |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
if (typeof arg === 'number' || typeof arg === 'string') {
  const snapshot = await this.getCollectionRef(table)
    .where('id', '==', String(arg))
    .get();
}

for (const [key, val] of Object.entries(arg)) {
  const queryVal = (key.endsWith('_id') || key === 'id') ? String(val) : val;
  query = query.where(key, '==', queryVal);
}
```

**Correct Pattern (✅):**
```typescript
private normalizeQueryValue(key: string, value: unknown): unknown {
  if (key === 'id' && typeof value === 'string' && /^\\d+$/.test(value)) {
    return Number.parseInt(value, 10);
  }

  if (key.endsWith('_id')) {
    return value === null ? value : String(value);
  }

  return value;
}

query = query.where('id', '==', this.normalizeQueryValue('id', arg));
```

**Rule:** In bracket storage adapters, primary `id` queries must match the stored type. Numeric bracket IDs must stay numeric for `id` lookups, while foreign-key `*_id` fields may still be normalized to strings.

**Detection:**
```bash
rg -n "where\\('id', '==', String\\(arg\\)\\)|key === 'id'\\) \\? String\\(val\\)|normalizeQueryValue" functions/src/storage/firestore-adapter.ts
```

### CP-063: Bracket Foreign-Key Queries Must Preserve Numeric IDs

| Field | Value |
|-------|-------|
| **Added** | 2026-03-12 |
| **Source Bug** | Volunteer manual-score completion returned `Error getting rounds.` after `updateMatch` |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
if (key.endsWith('_id')) {
  if (value && typeof value === 'object' && 'id' in value) {
    return String((value as { id?: unknown }).id);
  }

  return value === null ? value : String(value);
}
```

**Correct Pattern (✅):**
```typescript
const normalizeBracketId = (candidate: unknown): unknown => {
  if (typeof candidate === 'number') return candidate;
  if (typeof candidate === 'string' && /^\d+$/.test(candidate)) {
    return Number.parseInt(candidate, 10);
  }
  return candidate === null ? candidate : String(candidate);
};

if (key.endsWith('_id')) {
  if (value && typeof value === 'object' && 'id' in value) {
    return normalizeBracketId((value as { id?: unknown }).id);
  }

  return normalizeBracketId(value);
}
```

**Rule:** In the server `FirestoreStorage` adapter, bracket-manager foreign-key filters such as `stage_id`, `group_id`, and `round_id` must preserve numeric IDs when the stored documents use numeric bracket IDs. Converting them to strings breaks `BracketsManager.update.match()` and similar traversal queries.

**Detection:**
```bash
rg -n "key\\.endsWith\\('_id'\\).*String\\(|return value === null \\? value : String\\(value\\)" functions/src/storage/firestore-adapter.ts
```

---

### CP-064: Point-by-Point Scoring Must Require Explicit Game Completion

| Field | Value |
|-------|-------|
| **Added** | 2026-03-12 |
| **Source Bug** | Accidental tap at game point (for example 20→21) immediately ended the game without scorer confirmation, preventing safe undo workflows |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
if (validation.isValid) {
  currentGame.isComplete = true;
  currentGame.winnerId = participant === 'participant1' ? match.participant1Id : match.participant2Id;
  scores.push({ gameNumber: 2, score1: 0, score2: 0, isComplete: false });
}
```

**Correct Pattern (✅):**
```typescript
const pendingCompletion = getPendingGameCompletion(currentGame, match.participant1Id, match.participant2Id, config);
if (pendingCompletion.canComplete) {
  return; // Lock further +1 taps until scorer confirms or undoes
}
```
```typescript
async function completeCurrentGame(...) {
  // Validate legal finish, then mark winner and advance game/match explicitly
}
```
```vue
<p v-if="currentGameReadyToComplete">
  Game point reached. Complete the game or undo the last point.
</p>
<v-btn v-if="currentGameReadyToComplete" @click="completeCurrentGame">
  Complete Game
</v-btn>
```

**Rule:** Reaching a legal winning score must lock further point increments and require an explicit scorer action (`Complete Game`) before the game is finalized. Undo must remain available while locked.

**Detection:**
```bash
rg -n "completeCurrentGame|getPendingGameCompletion|scoreEntryLocked|currentGameReadyToComplete" src/stores/matches.ts src/features/scoring/views/ScoringInterfaceView.vue
```

---

### CP-065: Match Detail Must Apply Full `match_scores` Overlay

| Field | Value |
|-------|-------|
| **Added** | 2026-03-12 |
| **Source Bug** | Match detail view stayed in `ready` after Start Match because `fetchMatch()` copied only scores/court fields and ignored `match_scores.status` |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
if (scoreDoc.exists()) {
  const scoreData = scoreDoc.data();
  adapted.scores = scoreData.scores || [];
  if (scoreData.courtId) adapted.courtId = scoreData.courtId;
}
```

**Correct Pattern (✅):**
```typescript
if (scoreDoc.exists()) {
  applyScoreOverlay(adapted, scoreDoc.data(), bMatch);
}
```

**Rule:** Single-match loaders (`fetchMatch`) must reuse the same score-overlay adapter used by list loaders (`fetchMatches`) so `status`, `winnerId`, court metadata, and timing fields stay consistent across views.

**Detection:**
```bash
rg -n "applyScoreOverlay\\(adapted, scoreDoc\\.data\\(\\), bMatch\\)" src/stores/matches.ts
```

---

### CP-066: E2E Scoring Completion Assertions Must Be Capability-Gated

| Field | Value |
|-------|-------|
| **Added** | 2026-03-12 |
| **Source Bug** | Scorekeeper concurrency E2E expected automatic completion artifacts (`Recent Results`, completed status) even when completion controls were manual/role-gated |
| **Severity** | Medium |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
await addPointsToParticipantOne(page, 3);
await expect.poll(async () => getCompletedMatchesCount(db, scenario)).toBe(5);
await expect(schedulePage.getByText('Recent Results')).toBeVisible();
```

**Correct Pattern (✅):**
```typescript
await expect.poll(async () => arePointScoresUpdated(db, scenario)).toBe(true);

const completionResults = await Promise.all(scorerPages.map((page) => completeCurrentGame(page)));
if (completionResults.every(Boolean)) {
  await expect.poll(async () => getCompletedMatchesCount(db, scenario)).toBe(5);
  await expect(schedulePage.getByText('Recent Results')).toBeVisible();
}
```

**Rule:** E2E scoring tests must always verify point propagation, then assert completion-specific UI/data only when the acting role/view can perform completion (`Complete Game` or manual entry controls available).

**Detection:**
```bash
rg -n "getCompletedMatchesCount\\(db, scenario\\)|Recent Results|Games 1 - 0" e2e/concurrent-five-scorers.spec.ts
```

---

### CP-070: Public Homepage Fallbacks Must Stay User-Facing and Relevant

| Field | Value |
|-------|-------|
| **Added** | 2026-03-15 |
| **Source Bug** | Homepage credibility strip showed raw failure copy ("Unable to load featured tournament metrics.") and placeholder `--` values when live data fetch failed |
| **Severity** | Medium |
| **Status** | 🗄️ Retired 2026-12-01 (code removed) |

**Anti-Pattern (❌):**
```typescript
if (!featuredMetrics.value) {
  return [
    { label: 'Registered', value: '--' },
    { label: 'Completed Matches', value: '--' },
    { label: 'Check-In Rate', value: '--' },
  ];
}

return featuredMetricsError.value || 'Featured tournament metrics are temporarily unavailable.';
```

**Correct Pattern (✅):**
```typescript
if (!featuredMetrics.value) {
  return [
    { label: 'Player Registration', value: 'Live Roster' },
    { label: 'Match Operations', value: 'Real-Time Scores' },
    { label: 'Check-In Workflow', value: 'Self + Front Desk' },
  ];
}
```
```typescript
if (!hasFeaturedTournament.value) {
  return 'Featured event metrics will appear here once a tournament is selected.';
}

return 'Live featured tournament metrics are temporarily unavailable. Showing core workflow highlights instead.';
```

**Rule:** Public marketing surfaces must not show raw backend/internal errors or low-information placeholders. When live metrics fail, show user-facing, context-relevant fallback content.

**Detection:**
```bash
# Retired 2026-12-01 (issue 202): the code this pattern guarded was removed, so there is nothing to scan.
true
```

---

### CP-071: Match Score Listeners Must Apply Incremental Overlays Before Full Scope Refetch

| Field | Value |
|-------|-------|
| **Added** | 2026-03-15 |
| **Source Bug** | Live scoring screens triggered full scope `fetchMatches()` on every `match_scores` update, causing read amplification and UI lag in multi-category tournaments |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
onSnapshot(collection(db, scoresPath), () => fetchMatches(tournamentId, categoryId, levelId));
```

**Correct Pattern (✅):**
```typescript
onSnapshot(collection(db, scoresPath), (snapshot) => {
  const changes = snapshot.docChanges().map(change => ({
    type: change.type,
    id: change.doc.id,
    data: change.type === 'removed' ? undefined : change.doc.data(),
  }));
  const { requiresRefresh } = applyScoreChangesToLocalState(changes, categoryId, levelId);
  if (requiresRefresh) fetchMatches(tournamentId, categoryId, levelId);
});
```

**Rule:** Realtime `match_scores` listeners must patch in-memory matches from `docChanges()` and only run scoped full reloads for structural misses (`removed` docs or unknown matches). Avoid full scope refetches for ordinary score/status updates.

**Detection:**
```bash
rg -n "onSnapshot\\(collection\\(db, .*match_scores.*\\), \\(\\) => .*fetchMatches\\(" src/stores/matches.ts
rg -n "applyScoreChangesToLocalState\\(" src/stores/matches.ts
```

---

### CP-072: `useDisplay()` Refs Must Be Unwrapped Before Binding to Vuetify Boolean Props

| Field | Value |
|-------|-------|
| **Added** | 2026-03-15 |
| **Source Bug** | App shell emitted repeated runtime warnings: `Invalid prop: type check failed for prop "temporary". Expected Boolean, got Object` |
| **Severity** | Medium |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```vue
<AppNavigation
  :temporary="display.smAndDown"
  :permanent="!display.smAndDown"
/>
```

**Correct Pattern (✅):**
```typescript
const isSmallScreen = computed(() => display.smAndDown.value);
```
```vue
<AppNavigation
  :temporary="isSmallScreen"
  :permanent="!isSmallScreen"
/>
```

**Rule:** Values returned by `useDisplay()` are refs. When passing to strict boolean props, always bind unwrapped booleans (`.value` or computed wrappers), not the ref object.

**Detection:**
```bash
rg -n ":temporary=\"display\\.[a-zA-Z]+\"|:permanent=\"!display\\.[a-zA-Z]+\"" src/components --glob "*.vue"
```

---

### CP-073: OBS Overlay Routes Must Bypass App Shell Layout

| Field | Value |
|-------|-------|
| **Added** | 2026-03-15 |
| **Source Bug** | `/obs/*` overlays rendered inside `AppLayout` (header/drawer visible), breaking broadcast framing on web and mobile |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
const isOverlayRoute = computed(() => route.meta.overlayPage === true);
```

**Correct Pattern (✅):**
```typescript
const isOverlayRoute = computed(() => (
  route.meta.overlayPage === true || route.meta.obsOverlay === true
));
```

**Rule:** Root app shell checks must include both classic overlay routes and OBS overlay routes so broadcast views render standalone without nav chrome.

**Detection:**
```bash
rg -n "route\\.meta\\.overlayPage === true\\)" src/App.vue
rg -n "obsOverlay" src/router/index.ts src/App.vue
```

---

### CP-074: Cross-Category Match Lists Must Use Composite Vue Keys

| Field | Value |
|-------|-------|
| **Added** | 2026-03-15 |
| **Source Bug** | Public scoring emitted runtime warnings (`Duplicate keys found during update: "1"`, `"2"`, etc.) when matches from multiple categories shared the same `match.id` |
| **Severity** | Medium |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```vue
<v-card
  v-for="match in scorableMatches"
  :key="match.id"
>
```

**Correct Pattern (✅):**
```vue
<v-card
  v-for="match in scorableMatches"
  :key="`scorable-${match.categoryId}-${match.levelId ?? 'root'}-${match.id}`"
>
```

**Rule:** Any list that can combine matches across categories or levels must use a composite key (`categoryId`, optional `levelId`, and `match.id`). `match.id` alone is not globally unique.

**Detection:**
```bash
if rg -n 'v-for="match in scorableMatches"' src/features/public/views/PublicScoringView.vue >/dev/null && rg -n ':key="match.id"' src/features/public/views/PublicScoringView.vue >/dev/null; then
  echo "Violation: PublicScoringView uses non-unique match keys"
fi
# Issue 159 (AUD-058): the schedule grid's unscheduled list spans categories.
rg -n -A1 'v-for="match in unscheduledMatches"' src/features/tournaments/components/ScheduleGridView.vue | rg ':key="match.id"' && echo "Violation: ScheduleGridView unscheduled list keyed by bare match.id"
```

**Also fixed:** `ScheduleGridView.vue` unscheduled list (issue 159, AUD-058) now keys by `${categoryId}-${levelId || 'base'}-${id}`, the key `matches.ts` dedupes with. Regression test: `tests/unit/ScheduleGridView.ledger.test.ts`.

---

### CP-075: Match Store Subscriptions Must Prime Initial Fetches

| Field | Value |
|-------|-------|
| **Added** | 2026-03-20 |
| **Source Bug** | Scoring E2E seeded valid category-scoped matches, but Match Scoring Queue stayed at `0 Ready / 0 Scheduled` until a later Firestore change arrived |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
function subscribeMatches(tournamentId: string, categoryId?: string, levelId?: string): void {
  const refresh = () => fetchMatches(tournamentId, categoryId, levelId);

  onSnapshot(collection(db, matchPath), (snapshot) => {
    if (snapshot.docChanges().length > 0) {
      refresh();
    }
  });
}
```

**Correct Pattern (✅):**
```typescript
function subscribeMatches(tournamentId: string, categoryId?: string, levelId?: string): void {
  const refresh = () => fetchMatches(tournamentId, categoryId, levelId);

  onSnapshot(collection(db, matchPath), (snapshot) => {
    if (snapshot.docChanges().length > 0) {
      refresh();
    }
  });

  refresh();
}
```

**Rule:** Any store subscription that powers a page-load view must perform an initial fetch immediately after wiring listeners. Do not wait for a later snapshot delta when the page may open against already-seeded data.

**Detection:**
```bash
rg -n "function subscribeMatches|function subscribeMatch|refresh\\(\\);" src/stores/matches.ts
```

---

### CP-076: Active E2E Specs Must Not Depend on Conditional `test.skip(...)`

| Field | Value |
|-------|-------|
| **Added** | 2026-03-20 |
| **Source Bug** | E2E suite reported broad coverage while silently skipping workflow scenarios whenever the generic seed did not happen to contain the right state |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
const matchCount = await page.locator('.match-item').count();
test.skip(matchCount === 0, 'Seeded data has no scorable matches');
```

**Correct Pattern (✅):**
```typescript
const scenario = await seedScoringWorkflowScenario('ready');
await page.goto(`/tournaments/${scenario.tournamentId}/matches`);
await expect(page.getByText(scenario.participantOneTeamName).first()).toBeVisible();
```

**Rule:** Active Playwright specs must seed or create the exact data they need. If a test cannot be made deterministic yet, remove it from the active suite rather than hiding it behind conditional skips.

**Detection:**
```bash
rg -n "test\\.skip|describe\\.skip|\\.todo\\(" e2e tests
```

---

### CP-077: Active E2E Specs Must Assert Behavior, Not Duplicate Page-Load Smoke Checks

| Field | Value |
|-------|-------|
| **Added** | 2026-03-20 |
| **Source Bug** | The active suite carried extra “page loads” checks that consumed runtime but did not catch workflow regressions or state bugs |
| **Severity** | Medium |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
test('loads tournament settings page', async ({ page }) => {
  await page.goto(`/tournaments/${tournamentId}/settings`);
  await expect(page.getByRole('heading', { name: /settings/i })).toBeVisible();
});
```

**Correct Pattern (✅):**
```typescript
test('updates tournament basic information', async ({ page }) => {
  await page.goto(`/tournaments/${tournamentId}/settings`);
  await page.getByTestId('tournament-name').locator('input').fill('Updated Tournament Name');
  await page.getByRole('button', { name: /save/i }).click();
  await expect(page.getByText(/saved|success/i).first()).toBeVisible();
});
```

**Rule:** Active Playwright specs should verify state changes, permissions, validations, or data flow. Remove duplicate heading-only or route-load checks when another active test already exercises the same page.

**Detection:**
```bash
rg -n "should load .*page|should display .*tab|should load the .*route" e2e --glob '*.spec.ts'
```

---

### CP-078: Vitest Must Bootstrap Browser Storage Before Import-Time Reads

| Field | Value |
|-------|-------|
| **Added** | 2026-03-20 |
| **Source Bug** | Full Vitest release gate failed because modules reading `localStorage` at import time loaded before per-test stubs were installed |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
const rail = ref(localStorage.getItem(RAIL_KEY) === 'true');
```
```typescript
import AppLayout from '@/components/layout/AppLayout.vue';

beforeEach(() => {
  vi.stubGlobal('localStorage', {
    getItem: vi.fn(() => null),
  });
});
```

**Correct Pattern (✅):**
```typescript
// vitest.config.ts
test: {
  environment: 'happy-dom',
  setupFiles: ['tests/setup/browser-storage.ts'],
}
```
```typescript
// tests/setup/browser-storage.ts
beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});
```

**Rule:** If production modules or tests touch `localStorage` or `sessionStorage` during import/setup time, Vitest must install a real Storage-like bootstrap in `setupFiles` before test files import those modules. Per-test stubs alone are too late for import-time reads.

**Detection:**
```bash
rg -n "localStorage|getItem\\(|sessionStorage" src tests --glob "*.ts" --glob "*.vue"
rg -n "setupFiles" vitest.config.ts
```

---

### CP-079: Preserve Raw `git status --porcelain` Output Until After Parsing

| Field | Value |
|-------|-------|
| **Added** | 2026-03-29 |
| **Source Bug** | `release:deploy` misreported the first dirty file because the porcelain output was trimmed before parsing status codes |
| **Severity** | Medium |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
const statusOutput = execSync('git status --porcelain', { encoding: 'utf8' }).trim();
const dirtyEntries = statusOutput.split('\n').map(parsePorcelainLine);
```

**Correct Pattern (✅):**
```typescript
const statusOutput = execSync('git status --porcelain', { encoding: 'utf8' });
const dirtyEntries = parseDirtyWorktreeEntries(statusOutput);
const isClean = statusOutput.trim() === '';
```

**Rule:** Never call `.trim()` on raw porcelain output before parsing individual status lines. Leading spaces are part of Git's status code format and trimming them corrupts the first entry.

**Detection:**
```bash
rg -n "git status --porcelain.*trim\\(" scripts src tests --glob "*.mjs" --glob "*.ts"
```

---

### CP-080: Release Plan and Deploy Must Share the Same Clean-Worktree Gate

| Field | Value |
|-------|-------|
| **Added** | 2026-03-31 |
| **Source Bug** | `release:plan` allowed dirty working trees while `release:deploy` blocked them, creating inconsistent release workflow guardrails |
| **Severity** | Medium |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
const runPlanMode = () => {
  const gitState = getCurrentGitState();
  // no clean-worktree guard
  printPlan(buildReleasePlan({ gitState, ... }));
};

const runDeployMode = () => {
  const gitState = getCurrentGitState();
  assertCleanGitState('release:deploy', gitState);
};
```

**Correct Pattern (✅):**
```typescript
const runPlanMode = () => {
  const gitState = getCurrentGitState();
  assertCleanGitState('release:plan', gitState);
  printPlan(buildReleasePlan({ gitState, ... }));
};

const runDeployMode = () => {
  const gitState = getCurrentGitState();
  assertCleanGitState('release:deploy', gitState);
};
```

**Rule:** Any release workflow entrypoint that inspects or records a release candidate must enforce the same clean-worktree precondition. Do not let preview commands bypass the cleanliness gate if deploy commands depend on it.

**Detection:**
```bash
rg -n "assertCleanGitState\\('release:(plan|deploy)'" scripts/release/release-cli.mjs
```

---

### CP-081: Level-Scoped Match Selection Must Use Composite Match Keys

| Field | Value |
|-------|-------|
| **Added** | 2026-04-01 |
| **Source Bug** | Match Control court-assignment dialog selected multiple rows at once when pool-to-elimination levels reused the same `match.id` across scopes |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```vue
<v-list-item
  v-for="match in matches"
  :key="match.id"
  :active="selectedMatchId === match.id"
  @click="selectedMatchId = match.id"
/>
```
```typescript
const selectedMatch = matches.find((match) => match.id === selectedMatchId);
```

**Correct Pattern (✅):**
```vue
<v-list-item
  v-for="match in matches"
  :key="buildGlobalMatchKey(match)"
  :active="selectedMatchKey === buildGlobalMatchKey(match)"
  @click="selectedMatchKey = buildGlobalMatchKey(match)"
/>
```
```typescript
const selectedMatch = matches.find(
  (match) => buildGlobalMatchKey(match) === selectedMatchKey
);
```

**Rule:** Any selection state, Vue key, or assignment lookup for matches that can exist in multiple scopes must use the full tournament/category/level/match identity, not `match.id` alone. When pool-to-elimination levels are present, organizer UI must also surface the level label so duplicate round or match numbers remain distinguishable.

**Detection:**
```bash
rg -n ":key=\"match.id\"|selectedMatchId === match.id|selectedMatchId = match.id|find\\(.*match.id === selectedMatchId" src/features/tournaments/dialogs src/features/tournaments/components --glob "*.vue"
```

---

### CP-082: Public Match Labels Must Prefer Level Names Over Raw Pool IDs

| Field | Value |
|-------|-------|
| **Added** | 2026-04-01 |
| **Source Bug** | Public schedule and live scoring showed `Pool 0` for level-scoped pool-to-elimination matches even when the level was known |
| **Severity** | Medium |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
function getPoolLabel(match: Match): string | null {
  return match.groupId ? `Pool ${match.groupId}` : null;
}
```
```vue
<v-card-subtitle>
  {{ getCategoryName(match.categoryId) }} | {{ getCourtName(match.courtId) }}
</v-card-subtitle>
```

**Correct Pattern (✅):**
```typescript
const { getMatchScopeLabel } = useMatchScopeLabels(
  tournamentId,
  computed(() => matchStore.matches),
);
```
```vue
<v-chip v-if="item.scopeLabel">
  {{ item.scopeLabel }}
</v-chip>
```
```vue
<v-card-subtitle>
  {{ getCategoryName(match.categoryId) }}
  <template v-if="getMatchScopeLabel(match)">
    | {{ getMatchScopeLabel(match) }}
  </template>
  | {{ getCourtName(match.courtId) }}
</v-card-subtitle>
```

**Rule:** Any public or live match list that already knows `levelId` must resolve and display the human level name (`Advanced`, `Intermediate`, etc.) before falling back to raw pool labels. `Pool ${groupId}` is only acceptable when no level scope exists for that match.

**Detection:**
```bash
rg -n "Pool \\$\\{match\\.groupId\\}|All Pools|Sort: Pool" src/features/public/views src/features/tournaments/views --glob "*.vue"
```

---

### CP-083: Release Verification Tests Must Not Depend on Live Repo Version Files

| Field | Value |
|-------|-------|
| **Added** | 2026-04-01 |
| **Source Bug** | `release:deploy` failed after bumping to `2.0.0` because a unit test expected the repo to still be on `1.1.0` with matching checked-in release notes |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
const metadata = verifyReleaseNotes({ enforceVersionBump: false });

expect(metadata.version).toBe('1.1.0');
expect(metadata.releaseId).toBe('v1.1.0');
```

**Correct Pattern (✅):**
```typescript
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'courtmastr-release-notes-current-'));
const packageJsonPath = writePackageJson(tempDir, '2.0.0');
const releaseNotesPath = writeReleaseNotes(tempDir, '2.0.0');

const metadata = verifyReleaseNotes({
  packageJsonPath,
  releasesDir: path.join(tempDir, 'docs/releases'),
  enforceVersionBump: false,
});

expect(metadata.version).toBe('2.0.0');
expect(metadata.releaseNotesPath).toBe(releaseNotesPath);
```

**Rule:** Any test covering release/version utilities must provide its own temporary `package.json` and release-note fixtures. Do not bind assertions to the repository's current semantic version or checked-in release files, because `release:deploy` intentionally mutates those during verification.

**Detection:**
```bash
rg -n "verifyReleaseNotes\\(\\{ enforceVersionBump: false \\}\\)|expect\\(metadata\\.version\\)\\.toBe\\('1\\.1\\.0'\\)" tests/unit --glob "*.test.ts"
```

---

### CP-084: Failed Release Rollback Must Restore the Worktree from Git State

| Field | Value |
|-------|-------|
| **Added** | 2026-04-01 |
| **Source Bug** | Failed `release:deploy` runs rolled back version files but could still leave tracked verification artifacts dirty, causing the next clean-worktree gate to fail |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
const originalState = {
  packageJson: fs.readFileSync(packageJsonPath, 'utf8'),
  packageLock: fs.readFileSync(packageLockPath, 'utf8'),
  lastDeploy: lastDeployContent,
  releaseNotesExisted: fs.existsSync(releaseNotesPath),
};

const rollback = () => {
  fs.writeFileSync(packageJsonPath, originalState.packageJson, 'utf8');
  fs.writeFileSync(packageLockPath, originalState.packageLock, 'utf8');
  fs.writeFileSync(LAST_DEPLOY_RECORD_PATH, originalState.lastDeploy, 'utf8');
};
```

**Correct Pattern (✅):**
```typescript
const rollback = () => {
  const rollbackGitState = getCurrentGitState();
  rollbackReleaseWorktree({
    cwd: process.cwd(),
    headCommit: gitState.headCommit,
    dirtyEntries: rollbackGitState.dirtyEntries,
  });
};
```
```typescript
export const rollbackReleaseWorktree = ({ cwd, headCommit, dirtyEntries }) => {
  const { trackedPaths, untrackedPaths } = splitRollbackPaths(dirtyEntries);

  if (trackedPaths.length > 0) {
    execFileSync('git', ['restore', '--source', headCommit, '--staged', '--worktree', '--', ...trackedPaths], { cwd });
  }

  for (const relativePath of untrackedPaths) {
    fs.rmSync(path.resolve(cwd, relativePath), { recursive: true, force: true });
  }
};
```

**Rule:** Release automation that starts from a clean worktree must roll back by restoring every tracked dirty path to the starting `HEAD` and removing any newly-created untracked files. Do not hardcode a short list of version files, because verification steps can legitimately rewrite other tracked artifacts.

**Detection:**
```bash
rg -n "const originalState = \\{|packageJson: fs\\.readFileSync\\(|releaseNotesExisted|fs\\.unlinkSync\\(releaseNotesPath\\)" scripts/release --glob "*.mjs"
```

---

### CP-085: Release Preflight Must Auto-Restore Known Generated Test Artifacts

| Field | Value |
|-------|-------|
| **Added** | 2026-04-01 |
| **Source Bug** | `release:deploy` was blocked after successful Playwright runs because tracked auth and test-data artifacts were left modified by the test harness |
| **Severity** | Medium |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
const gitState = getCurrentGitState();
assertCleanGitState('release:deploy', gitState);
```

**Correct Pattern (✅):**
```typescript
restorePreReleaseGeneratedFiles();
const gitState = getCurrentGitState();
assertCleanGitState('release:deploy', gitState);
```
```typescript
export const PRE_RELEASE_AUTORESTORE_PATHS = [
  'e2e/.auth/admin.json',
  'e2e/.auth/scorekeeper.json',
  'e2e/.test-data.json',
  'docs/testing/TEST_CATALOG.md',
  'docs/testing/TEST_CATALOG.html',
  'docs/testing/test-run-summary.json',
];
```

**Rule:** Release preflight should preserve the clean-worktree guard, but it must first auto-restore tracked files that are intentionally rewritten by the repo’s own test/report generators. Do not make operators manually clean Playwright auth state or test catalog artifacts before every release.

**Detection:**
```bash
rg -n "assertCleanGitState\\('release:(plan|deploy)'|restorePreReleaseGeneratedFiles|PRE_RELEASE_AUTORESTORE_PATHS" scripts/release --glob "*.mjs"
```

---

### CP-086: Mutable Test Collector Arrays Must Be Explicitly Typed

| Field | Value |
|-------|-------|
| **Added** | 2026-04-01 |
| **Source Bug** | `release:deploy` passed tests but failed `vue-tsc -b` because release utility tests used untyped mutable arrays that inferred to implicit `any[]` |
| **Severity** | Medium |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
const restoredCommands = [];
const removedPaths = [];
```

**Correct Pattern (✅):**
```typescript
const restoredCommands: string[][] = [];
const removedPaths: string[] = [];
```

**Rule:** In strict TypeScript tests, any mutable collector array used across callback boundaries must declare its element type explicitly. Do not rely on empty-array inference inside helper/mocking tests, because `vue-tsc` can treat them as implicit `any[]` even when Vitest itself passes.

**Detection:**
```bash
rg -n "const [A-Za-z0-9_]+ = \\[\\];" tests/unit --glob "*.test.ts"
```

---

### CP-087: Optimistic Store Writes Must Refresh Local Source of Truth

| Field | Value |
|-------|-------|
| **Added** | 2026-04-01 |
| **Source Bug** | Tournament settings saves reverted visible form values because `updateTournament()` wrote to Firestore but left `currentTournament` stale until a later snapshot, and a category watcher repopulated the form from that stale store state |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
await updateDoc(doc(db, 'tournaments', tournamentId), updateData);
```

**Correct Pattern (✅):**
```typescript
await updateDoc(doc(db, 'tournaments', tournamentId), updateData);

const optimisticUpdates: Partial<Tournament> = {
  ...updates,
  updatedAt: new Date(),
};

tournaments.value = tournaments.value.map((tournament) => {
  if (tournament.id !== tournamentId) return tournament;
  return {
    ...tournament,
    ...optimisticUpdates,
  };
});

if (currentTournament.value?.id === tournamentId) {
  currentTournament.value = {
    ...currentTournament.value,
    ...optimisticUpdates,
  };
}
```

**Rule:** Any store action that writes the current entity to Firestore and is also used as the UI's immediate source of truth must update the local store copy after a successful write. Do not rely on a later snapshot when the view can be repopulated from local store state in the same interaction.

**Detection:**
```bash
rg -n "async function updateTournament|await updateDoc\\(doc\\(db, 'tournaments', tournamentId\\), updateData\\);" src/stores/tournaments.ts
```

---

### CP-088: Do Not Declare Single-Field Firestore Indexes as Composite Indexes

| Field | Value |
|-------|-------|
| **Added** | 2026-04-01 |
| **Source Bug** | Production deploy failed because `firestore.indexes.json` declared single-field indexes like `players.emailNormalized` and `activities.createdAt` as composite indexes, and Firestore rejected them as definitions that should be handled through single-field controls instead |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```json
{
  "collectionGroup": "players",
  "queryScope": "COLLECTION",
  "fields": [
    { "fieldPath": "emailNormalized", "order": "ASCENDING" }
  ]
}
```

**Correct Pattern (✅):**
```json
{
  "collectionGroup": "players",
  "queryScope": "COLLECTION",
  "fields": [
    { "fieldPath": "isActive", "order": "ASCENDING" },
    { "fieldPath": "lastName", "order": "ASCENDING" }
  ]
}
```

**Rule:** `firestore.indexes.json` should contain only true composite indexes. If an index uses just one explicit field plus the implicit `__name__`, remove it from the composite index list and manage any needed behavior through Firestore single-field index controls instead.

**Detection:**
```bash
node -e "const fs=require('fs');const data=JSON.parse(fs.readFileSync('firestore.indexes.json','utf8'));console.log(data.indexes.filter((index)=>index.fields.length===1));"
```

---

### CP-089: Production Deploy Scripts Must Pin the Firebase Project Alias

| Field | Value |
|-------|-------|
| **Added** | 2026-04-01 |
| **Source Bug** | Local release and deploy commands relied on the operator's previously selected Firebase project, making production deploys depend on shell state instead of repo state |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```json
{
  "scripts": {
    "deploy": "npm run build && firebase deploy",
    "deploy:log": "node scripts/run-and-log.mjs --shell \"npm run build && firebase deploy\""
  }
}
```

**Correct Pattern (✅):**
```json
{
  "scripts": {
    "deploy": "npm run build && firebase deploy --project production",
    "deploy:log": "node scripts/run-and-log.mjs --shell \"npm run build && firebase deploy --project production\""
  }
}
```

**Rule:** Any production deploy or release script must pass the intended Firebase project alias explicitly. Never rely on `firebase use` state or whichever project the caller last selected in their shell.

**Detection:**
```bash
rg -n "\"deploy(?::log|:hosting)?\": \".*firebase deploy(?!.*--project production)\"" package.json -P
```

---

### CP-090: Terraform Must Filter Single-Field Firestore Index Specs Out of Composite Index Management

| Field | Value |
|-------|-------|
| **Added** | 2026-04-01 |
| **Source Bug** | Platform IaC treated every entry in `firestore.indexes.json` as a `google_firestore_index`, causing `terraform apply` to fail when Firestore rejected single-field indexes as “not necessary” |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```hcl
locals {
  composite_indexes = try(local.firestore_index_spec.indexes, [])
}

resource "google_firestore_index" "composite" {
  for_each = {
    for index in local.composite_indexes :
    "${index.collectionGroup}-${index.queryScope}-..." => index
  }
}
```

**Correct Pattern (✅):**
```hcl
locals {
  composite_indexes = [
    for index in try(local.firestore_index_spec.indexes, []) :
    index
    if length(try(index.fields, [])) > 1
  ]
}

resource "google_firestore_index" "composite" {
  for_each = {
    for index in local.composite_indexes :
    "${index.collectionGroup}-${index.queryScope}-..." => index
  }
}
```

**Rule:** `google_firestore_index` must only manage true composite indexes. If `firestore.indexes.json` contains single-field entries, filter them out before building the Terraform `for_each`, because Firestore manages those through single-field index controls instead of composite index resources.

**Detection:**
```bash
rg -n "composite_indexes\\s*=\\s*try\\(local\\.firestore_index_spec\\.indexes, \\[\\]\\)" infra/terraform/platform/main.tf
```

---

### CP-091: Root App Dependencies Must Stay Cross-Platform

| Field | Value |
|-------|-------|
| **Added** | 2026-04-02 |
| **Source Bug** | GitHub Actions failed at `npm ci` because the root app dependencies included `oh-my-opencode-darwin-arm64`, a package that only installs on macOS arm64 |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```json
{
  "dependencies": {
    "firebase": "^12.8.0",
    "oh-my-opencode-darwin-arm64": "^3.11.2"
  }
}
```

**Correct Pattern (✅):**
```json
{
  "dependencies": {
    "firebase": "^12.8.0"
  }
}
```

**Rule:** The root `package.json` must not include OS-specific binary packages unless they are truly optional and CI-safe across Linux runners. Platform-specific local tooling belongs outside the app dependency graph.

**Detection:**
```bash
node -e "const pkg=require('./package.json');const entries=Object.entries({...pkg.dependencies,...pkg.devDependencies,...pkg.optionalDependencies});const bad=entries.filter(([name])=>/(darwin|linux|win32).*(arm64|x64)|.*-(darwin|linux|win32)-.*/i.test(name));console.log(bad)"
```

---

### CP-092: Firebase Deploy Identities Must Have Service Usage Consumer

| Field | Value |
|-------|-------|
| **Added** | 2026-04-02 |
| **Source Bug** | GitHub Actions reached `firebase deploy` but failed with `serviceusage.services.use` denied while enabling Storage-backed deploy steps |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```hcl
locals {
  deploy_roles = toset([
    "roles/firebase.admin",
    "roles/storage.admin"
  ])
}
```

**Correct Pattern (✅):**
```hcl
locals {
  deploy_roles = toset([
    "roles/firebase.admin",
    "roles/serviceusage.serviceUsageConsumer",
    "roles/storage.admin"
  ])
}
```

**Rule:** Any service account that runs `firebase deploy` must have project-level `roles/serviceusage.serviceUsageConsumer` in addition to the obvious Firebase and storage roles. Firebase deploy shells out to Service Usage protected APIs during hosting/functions/storage rollout.

**Detection:**
```bash
rg -n 'roles/serviceusage\\.serviceUsageConsumer' infra/terraform/deploy/main.tf
```

---

### CP-093: Bootstrap Must Enable Cloud Billing API Before Firebase Deploy Automation

| Field | Value |
|-------|-------|
| **Added** | 2026-04-02 |
| **Source Bug** | GitHub Actions release got through Functions/Firestore prep but failed when Firebase CLI requested `cloudbilling.googleapis.com` and the project had never enabled it |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```hcl
locals {
  required_services = toset([
    "cloudbuild.googleapis.com",
    "cloudfunctions.googleapis.com"
  ])
}
```

**Correct Pattern (✅):**
```hcl
locals {
  required_services = toset([
    "cloudbilling.googleapis.com",
    "cloudbuild.googleapis.com",
    "cloudfunctions.googleapis.com"
  ])
}
```

**Rule:** The bootstrap Terraform layer must enable `cloudbilling.googleapis.com` for any Firebase production project. Firebase CLI checks project billing status during deploys even when billing is already attached, so leaving the API disabled breaks release automation late in the pipeline.

**Detection:**
```bash
rg -n 'cloudbilling\\.googleapis\\.com' infra/terraform/bootstrap/main.tf
```

---

### CP-094: Firebase Functions Deploy Identities Must Also Act As the Compute Default Service Account

| Field | Value |
|-------|-------|
| **Added** | 2026-04-02 |
| **Source Bug** | GitHub Actions release failed with fingerprint `8189453e` after Firebase deploy reached Cloud Functions v2 updates |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```hcl
locals {
  app_engine_default_service_account_email = "${var.project_id}@appspot.gserviceaccount.com"
}

resource "google_service_account_iam_member" "appspot_act_as" {
  service_account_id = "projects/${var.project_id}/serviceAccounts/${local.app_engine_default_service_account_email}"
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${google_service_account.firebase_deploy.email}"
}
```

**Correct Pattern (✅):**
```hcl
data "google_project" "current" {
  project_id = var.project_id
}

locals {
  app_engine_default_service_account_email = "${var.project_id}@appspot.gserviceaccount.com"
  compute_default_service_account_email    = "${data.google_project.current.number}-compute@developer.gserviceaccount.com"
}

resource "google_service_account_iam_member" "appspot_act_as" {
  service_account_id = "projects/${var.project_id}/serviceAccounts/${local.app_engine_default_service_account_email}"
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${google_service_account.firebase_deploy.email}"
}

resource "google_service_account_iam_member" "compute_default_act_as" {
  service_account_id = "projects/${var.project_id}/serviceAccounts/${local.compute_default_service_account_email}"
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${google_service_account.firebase_deploy.email}"
}
```

**Rule:** A Firebase deploy identity that updates Cloud Functions 2nd Gen must have `roles/iam.serviceAccountUser` on both `${project_id}@appspot.gserviceaccount.com` and `${project_number}-compute@developer.gserviceaccount.com`. Granting only the App Engine default service account is insufficient.

**Detection:**
```bash
rg -n "compute_default_service_account_email|compute_default_act_as" infra/terraform/deploy/main.tf
```

---

### CP-095: Release Metadata Must Store Repo-Relative Artifact Paths and Fully Mark Deployed Notes

| Field | Value |
|-------|-------|
| **Added** | 2026-04-02 |
| **Source Bug** | CI release metadata recorded `/home/runner/...` paths in `LAST_DEPLOY.md`, and `docs/releases/v2.0.0.md` still showed `Status: planned` in the deployment section after a successful deploy |
| **Severity** | Medium |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```js
const updated = content
  .replace(/^- Status: .*/m, '- Status: deployed')
  .replace(/^- Release date: .*/m, `- Release date: ${deployedAt}`);

- [docs/releases/${path.basename(newDeploy.releaseNotesPath)}](${newDeploy.releaseNotesPath})
- \`${newDeploy.deployLogPath}\`
```

**Correct Pattern (✅):**
```js
export const normalizeRepoArtifactPath = (artifactPath) => {
  const docsMatch = artifactPath?.replace(/\\\\/g, '/').match(/(?:^|\\/)(docs\\/.+)$/);
  return docsMatch?.[1] ?? artifactPath ?? null;
};

export const markReleaseNotesDeployed = (content, deployedAt) =>
  content
    .replace(/^- Status: .*/gm, '- Status: deployed')
    .replace(/^- Release date: .*/m, `- Release date: ${deployedAt}`);
```

**Rule:** Release automation must write repo-relative artifact paths like `docs/releases/v2.0.0.md` and `docs/debug-kb/_artifacts/...`, never runner-local absolute paths. When a release is marked deployed, both the release header status and the `## Deployment` status must flip to `deployed`.

**Detection:**
```bash
rg -n "/home/runner/work|markReleaseNotesDeployed|normalizeRepoArtifactPath" scripts/release docs/deployment/LAST_DEPLOY.md docs/releases
```

---

### CP-096: Release Utility Tests Must Not Hardcode Local Repo Paths

| Field | Value |
|-------|-------|
| **Added** | 2026-04-02 |
| **Source Bug** | Metadata-only `master` CI run failed because `tests/unit/release-utils.test.ts` tried to `chdir` into a laptop-specific path that does not exist on GitHub runners |
| **Severity** | Medium |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```ts
const repoPath = '/Users/ramc/Documents/Code/courtmaster-v2';
const originalCwd = process.cwd();
process.chdir(repoPath);
```

**Correct Pattern (✅):**
```ts
const repoPath = process.cwd().replace(/\\/g, '/');
expect(normalizeRepoArtifactPath(`${repoPath}/docs/debug-kb/_artifacts/deploy.log`))
  .toBe('docs/debug-kb/_artifacts/deploy.log');
```

**Rule:** Cross-environment tests for release tooling must derive paths from `process.cwd()` or fixture strings, never from developer-machine absolute paths.

**Detection:**
```bash
rg -n "/Users/|process\\.chdir\\(" tests/unit/release-utils.test.ts
```

---

### CP-097: Seed Helpers Must Hoist Shared Timestamps Above Conditional Branches

| Field | Value |
|-------|-------|
| **Added** | 2026-04-02 |
| **Source Bug** | TNF 2026 local seed crashed when `seedGlobalPlayer()` hit an existing `playerEmailIndex` entry and referenced `now` before it was defined |
| **Severity** | Medium |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```ts
if (indexSnap.exists()) {
  await setDoc(existingPlayerRef, {
    updatedAt: now,
  }, { merge: true });
} else {
  const now = serverTimestamp();
  await setDoc(playerRef, { createdAt: now, updatedAt: now });
}
```

**Correct Pattern (✅):**
```ts
const now = serverTimestamp();

if (indexSnap.exists()) {
  await setDoc(existingPlayerRef, {
    updatedAt: now,
  }, { merge: true });
} else {
  await setDoc(playerRef, { createdAt: now, updatedAt: now });
}
```

**Rule:** When both seed branches reuse the same timestamp token, define it before the branch. Do not declare `const now = serverTimestamp()` only inside the create path and then reference it from the reuse path.

**Detection:**
```bash
rg -n "updatedAt: now|createdAt: now" scripts/seed
```

---

### CP-098: Org-Scoped Tournament Seeds Must Include Real Organizer UIDs In `organizerIds`

| Field | Value |
|-------|-------|
| **Added** | 2026-04-02 |
| **Source Bug** | TNF organizer could open the tournament but hit `PERMISSION_DENIED` when updating categories because the local seed only stored the admin UID in `organizerIds` |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```ts
const tournamentRef = await addDoc(collection(db, 'tournaments'), {
  orgId,
  createdBy: adminId,
  organizerIds: [adminId],
});
```

**Correct Pattern (✅):**
```ts
const organizerIds = [...new Set([adminId, tnfOrganizerId])];

const tournamentRef = await addDoc(collection(db, 'tournaments'), {
  orgId,
  createdBy: adminId,
  organizerIds,
});
```

**Rule:** If a seed creates an org-scoped tournament for a non-admin organizer login, that organizer must be present in `tournament.organizerIds`. Org membership alone is not enough for category/court/registration writes under the current Firestore rules.

**Detection:**
```bash
rg -n "organizerIds: \\[adminId\\]|organizerIds,?$" scripts/seed
```

---

### CP-099: GitHub OIDC Deploy Trust Must Match The Live Repository Identity

| Field | Value |
|-------|-------|
| **Added** | 2026-04-03 |
| **Source Bug** | `master` deploy rerun passed build but Google auth failed because the workload identity provider still trusted `Ramc4685/courtmaster-v2` after the repo moved to `courtmastr/courtmastr-app` |
| **Severity** | Critical |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```hcl
github_owner = "Ramc4685"
github_repo  = "courtmaster-v2"
```

**Correct Pattern (✅):**
```hcl
github_owner = "courtmastr"
github_repo  = "courtmastr-app"
```

```bash
cd infra/terraform/deploy
terraform apply
```

**Rule:** The deploy layer's `github_owner` and `github_repo` inputs must always match the current GitHub remote that runs `.github/workflows/ci-cd.yml`. If the repository is renamed or transferred, update the Terraform inputs and re-apply before relying on GitHub OIDC deploys.

**Detection:**
```bash
REMOTE_URL="$(git remote get-url origin)"
EXPECTED_OWNER="$(printf '%s' "$REMOTE_URL" | sed -E 's#.*github.com[:/]([^/]+)/([^/.]+)(\\.git)?#\\1#')"
EXPECTED_REPO="$(printf '%s' "$REMOTE_URL" | sed -E 's#.*github.com[:/]([^/]+)/([^/.]+)(\\.git)?#\\2#')"
ACTUAL_OWNER="$(terraform -chdir=infra/terraform/deploy console <<< 'var.github_owner' | tr -d '\"[:space:]')"
ACTUAL_REPO="$(terraform -chdir=infra/terraform/deploy console <<< 'var.github_repo' | tr -d '\"[:space:]')"
test "$EXPECTED_OWNER" = "$ACTUAL_OWNER" && test "$EXPECTED_REPO" = "$ACTUAL_REPO"
```

---

### CP-100: Release Metadata Automation Must Respect Protected `master` Branches

| Field | Value |
|-------|-------|
| **Added** | 2026-04-03 |
| **Source Bug** | Release workflow deployed production successfully but still failed because it tried to `git push` release metadata directly to protected `master` |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```yaml
- name: Commit release metadata
  run: |
    git commit -m "chore: record release metadata [skip release]"
    git push origin HEAD:master
```

**Correct Pattern (✅):**
```yaml
- name: Commit release metadata
  env:
    GH_TOKEN: ${{ github.token }}
  run: |
    git commit -m "chore: record release metadata [skip release]"
    if git push origin HEAD:master; then
      exit 0
    fi

    metadata_branch="release-metadata/${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"
    git push origin HEAD:"${metadata_branch}"
    gh pr create --base master --head "${metadata_branch}" --title "chore: record release metadata [skip release]"
```

**Rule:** CI release jobs must not assume they can push directly to `master`. When branch protection requires pull requests, the workflow must fall back to a metadata branch plus PR so a successful deploy does not end in a failed run.

**Detection:**
```bash
rg -n "git push origin HEAD:master" .github/workflows/ci-cd.yml
rg -n "release-metadata/\\$\\{GITHUB_RUN_ID\\}-\\$\\{GITHUB_RUN_ATTEMPT\\}|gh pr create|pull-requests: write" .github/workflows/ci-cd.yml
```

---

### CP-109: Release Metadata PRs Must Take The Metadata-Only CI Fast Path

| Field | Value |
|-------|-------|
| **Added** | 2026-04-19 |
| **Source Bug** | CI-created release metadata PRs (`#85`, `#87`, `#89`, `#97`) were forced through the normal app lint/test/build gate or failed metadata validation because the fast path lacked base-history recovery and diffed against stale base tips instead of the PR range |
| **Severity** | Medium |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```yaml
# package.json/package-lock.json changes trigger the normal CI path
if printf '%s\n' "$changed_files" | grep -qE '^(src/|functions/|public/|tests/|index\.html$|vite\.config\.|vitest\.config\.|tsconfig|package\.json$|package-lock\.json$|eslint\.config\.)'; then
  echo "should_ci=true" >> "$GITHUB_OUTPUT"
fi
```

**Correct Pattern (✅):**
```yaml
metadata_only_pattern='^(package\.json|package-lock\.json|docs/deployment/LAST_DEPLOY\.md|docs/releases/.*|docs/testing/TEST_CATALOG\.md|docs/testing/TEST_CATALOG\.html|docs/testing/test-run-summary\.json)$'

if [[ "${GITHUB_EVENT_NAME}" == "pull_request" && "${{ github.head_ref }}" == release-metadata/* && "$metadata_files_only" == "true" ]]; then
  ci_mode="metadata"
elif [[ "${GITHUB_EVENT_NAME}" == "push" && "${{ github.event.head_commit.message }}" == *"[skip release]"* && "$metadata_files_only" == "true" ]]; then
  ci_mode="metadata"
fi
```
```yaml
- uses: actions/checkout@v4
  with:
    fetch-depth: 0

- name: Validate release metadata changes
  run: |
    if ! git rev-parse --verify "${base_sha}^{commit}" >/dev/null 2>&1; then
      git fetch --no-tags origin "${{ github.event.pull_request.base.ref }}"
    fi

    changed_files="$(git diff --name-only "${base_sha}...${head_sha}")"
```

**Rule:** CI-owned release metadata branches and metadata-only `[skip release]` merge commits must keep the existing required check name but switch it into a lightweight metadata validation mode. That mode validates allowed files only plus `LAST_DEPLOY` release-note/version consistency, and must not rerun the full app lint/test/build pipeline. The validation must read the release ID from `LAST_DEPLOY.md` instead of assuming the note filename is always `v<package-version>.md`, because repeated deploys may legitimately use build metadata such as `v2.18.0+deploy.2`. The fast path must also fetch enough history to resolve `base.sha` and must diff the PR/push range (`base...head`), not a raw tree-to-tree comparison against the current base tip.

**Detection:**
```bash
rg -n "ci_mode|metadata_only_pattern|Validate release metadata changes" .github/workflows/ci-cd.yml
rg -n "fetch-depth:\\s*0|git diff --name-only .*\\.\\.\\.|git rev-parse --verify .*\\^\\{commit\\}" .github/workflows/ci-cd.yml
```

---

### CP-101: Frontend Trace Logs Must Use The Shared Logger

| Field | Value |
|-------|-------|
| **Added** | 2026-04-12 |
| **Source Bug** | Production DevTools showed app-owned debug traces such as `[fetchMatches]` and `[adaptBracketsMatch]` alongside real errors |
| **Severity** | Medium |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```ts
console.log('[fetchMatches] Fetching matches:', scopes);
console.log('[adaptBracketsMatch] Converting match:', match);
console.error('[fetchMatches] Failed to fetch matches:', err);
```

**Correct Pattern (✅):**
```ts
import { logger } from '@/utils/logger';

logger.debug('[fetchMatches] Fetching matches:', scopes);
logger.debug('[adaptBracketsMatch] Converting match:', match);
logger.error('[fetchMatches] Failed to fetch matches:', err);
```

**Rule:** Frontend app code must not call `console.*` directly outside `src/utils/logger.ts`. Use `logger.debug()` for local-only tracing, `logger.info()` only for explicitly enabled informational logs, `logger.warn()` for meaningful recoverable issues, and `logger.error()` for real failures that must remain visible in production.

**Detection:**
```bash
rg -n "console\.(log|debug|info|warn|error)" src --glob "*.ts" --glob "*.vue" --glob "!src/utils/logger.ts"
rg -n "logger\.debug.*\[fetchMatches\]" src/stores/matches.ts
```

---

### CP-102: SPA Hosting Rewrites Must Exclude Built Assets And Service Worker Files

| Field | Value |
|-------|-------|
| **Added** | 2026-04-16 |
| **Source Bug** | Stale custom-domain app shells rewrote deleted JS chunks to `index.html`, breaking tournament pages with module MIME errors |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```json
{
  "hosting": {
    "rewrites": [
      {
        "source": "**",
        "destination": "/index.html"
      }
    ],
    "headers": [
      {
        "source": "**/*.@(js|css)",
        "headers": [
          {
            "key": "Cache-Control",
            "value": "max-age=31536000, immutable"
          }
        ]
      }
    ]
  }
}
```

**Correct Pattern (✅):**
```json
{
  "hosting": {
    "rewrites": [
      {
        "source": "!/assets/**",
        "destination": "/index.html"
      }
    ],
    "headers": [
      {
        "source": "!/assets/**",
        "headers": [
          {
            "key": "Cache-Control",
            "value": "no-cache, no-store, must-revalidate"
          }
        ]
      },
      {
        "source": "/assets/**",
        "headers": [
          {
            "key": "Cache-Control",
            "value": "max-age=31536000, immutable"
          }
        ]
      }
    ]
  }
}
```

**Rule:** Firebase Hosting SPA rewrites must never catch built asset URLs. Use Hosting `source` globs/extglob for exclusions, not negative-lookahead regexes. Mutable app shell files must be `no-store`, while only hashed build assets under `/assets/**` may be cached immutably. Otherwise, deleted chunks can resolve to `index.html` and leave clients stuck on stale builds, and unsupported regex syntax can block deploys entirely.

**Detection:**
```bash
rg -n '"source": "!/assets/\\*\\*"' firebase.json
rg -n '"source": "!/assets/\\*\\*"|"source": "/assets/\\*\\*"' firebase.json
```

---

### CP-187: Firestore Bracket Stage References Must Be Compared As Normalized Strings

| Field | Value |
|-------|-------|
| **Added** | 2026-04-16 |
| **Source Bug** | MCIA 2026 Create Levels dialog loaded zero participants because pool stages, rounds, groups, and matches were filtered out when Firestore stage ids were string doc ids |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```ts
const poolStage = stages.find((stage) => Number(stage.id) === Number(category.poolStageId));
const matches = storedMatches.filter((match) => Number(match.stage_id) === Number(poolStage?.id));
const rounds = storedRounds.filter((round) => Number(round.stage_id ?? poolStage?.id) === Number(poolStage?.id));
```

**Correct Pattern (✅):**
```ts
function matchesStageId(
  candidate: number | string | null | undefined,
  expected: number | string | null | undefined
): boolean {
  const normalizedCandidate = candidate == null ? null : String(candidate);
  const normalizedExpected = expected == null ? null : String(expected);
  return normalizedCandidate !== null && normalizedCandidate === normalizedExpected;
}

const poolStage = stages.find((stage) => matchesStageId(stage.id, category.poolStageId));
const matches = storedMatches.filter((match) => matchesStageId(match.stage_id, poolStage?.id));
const rounds = storedRounds.filter((round) => matchesStageId(round.stage_id ?? poolStage?.id, poolStage?.id));
```

**Rule:** Bracket stage ids coming from Firestore may be numeric, numeric strings, or opaque document ids. Never coerce stage references with `Number(...)` when joining stages, rounds, groups, and matches. Normalize both sides to strings so seeded emulator data and production data resolve the same pool stage.

**Detection:**
```bash
rg -n "Number\\(stage\\.id\\).*poolStageId|Number\\(category\\.poolStageId\\)|Number\\(match\\.stage_id\\)|Number\\(.*stage_id.*\\) ===" src --glob "*.ts"
```

---

### CP-104: Snapshot Form Overrides Before Optimistic Store Updates Trigger Rehydration Watchers

| Field | Value |
|-------|-------|
| **Added** | 2026-04-16 |
| **Source Bug** | Tournament settings saved the tournament doc first, the view watcher rehydrated category scoring from stale store data, and category override writes persisted the old defaults while showing a success toast |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```ts
async function saveSettings() {
  await tournamentStore.updateTournament(tournamentId.value, {
    settings: settings.value,
  });

  await Promise.all(
    categories.value.map((category) =>
      tournamentStore.updateCategory(tournamentId.value, category.id, {
        scoringOverrideEnabled: categoryScoringOverrides.value[category.id].enabled,
        scoringConfig: categoryScoringOverrides.value[category.id].config,
      })
    )
  );
}
```

**Correct Pattern (✅):**
```ts
async function saveSettings() {
  const categoriesToSave = [...categories.value];
  const scoringOverridesSnapshot = cloneOverrideRecord(categoryScoringOverrides.value);

  await tournamentStore.updateTournament(tournamentId.value, {
    settings: settings.value,
  });

  await Promise.all(
    categoriesToSave.map((category) =>
      tournamentStore.updateCategory(tournamentId.value, category.id, {
        scoringOverrideEnabled: scoringOverridesSnapshot[category.id].enabled,
        scoringConfig: scoringOverridesSnapshot[category.id].config,
      })
    )
  );
}
```

**Rule:** If a save flow updates store-backed documents in multiple phases and the view has watchers that rehydrate local form state from that store, snapshot the local form state before the first optimistic store mutation. Never read the mutable form refs again after an awaited store update that can trigger rehydration.

**Detection:**
```bash
rg -n "updateTournament\\([^\\n]*\\)[\\s\\S]{0,600}updateCategory\\(" src/features --glob "*.vue"
```

---

### CP-105: Court Release Flows Must Upsert `match_scores` And Respect Explicit `courtId: null`

| Field | Value |
|-------|-------|
| **Added** | 2026-04-16 |
| **Source Bug** | Match Control release-court failed with `FirebaseError: No document to update` and left stale court cards because ready matches can exist in `/match` before `/match_scores/{matchId}` is created |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```ts
const matchUpdate = {
  courtId: null,
  status: 'ready',
  updatedAt: serverTimestamp(),
};

batch.update(doc(db, matchScoresPath, matchId), matchUpdate);

if (scoreData.courtId) {
  updated.courtId = scoreData.courtId as string;
}
```

**Correct Pattern (✅):**
```ts
const matchUpdate = {
  tournamentId,
  courtId: null,
  status: 'ready',
  updatedAt: serverTimestamp(),
};

batch.set(doc(db, matchScoresPath, matchId), matchUpdate, { merge: true });

if (Object.prototype.hasOwnProperty.call(scoreData, 'courtId')) {
  updated.courtId = typeof scoreData.courtId === 'string'
    ? scoreData.courtId
    : undefined;
}
```

**Rule:** Match Control release, unschedule, and similar operational transitions must not assume a `/match_scores/{matchId}` document already exists. Use merge writes when a transition may be the first operational write for that match. When applying Firestore overlay data, treat an explicit `courtId: null` as authoritative so local state clears stale court assignments.

**Detection:**
```bash
rg -n "batch\\.update\\(doc\\(db, matchScoresPath, matchId\\)|if \\(scoreData\\.courtId\\)" src/stores/matches.ts
```

---

### CP-106: Match Scoring Must Resolve Effective Config From Tournament + Category + Stage

| Field | Value |
|-------|-------|
| **Added** | 2026-04-17 |
| **Source Bug** | Category scoring overrides saved successfully but live scorer pages, correction dialogs, and fallback score entry paths still behaved like 21-point badminton because they trusted cached `match.scoringConfig` or `BADMINTON_CONFIG` |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```ts
const scoringConfig = computed(() => match.value?.scoringConfig ?? BADMINTON_CONFIG);

const correctionConfig = selectedMatch.value?.scoringConfig || BADMINTON_CONFIG;

const gamesNeeded = Math.ceil(BADMINTON_CONFIG.gamesPerMatch / 2);
```

**Correct Pattern (✅):**
```ts
const currentCategory = computed(() => (
  tournamentStore.categories.find((category) => category.id === match.value?.categoryId)
));

const scoringConfig = computed(() => resolveMatchScoringConfig(
  tournament.value?.settings,
  currentCategory.value,
  match.value?.stageId
));

const gamesNeeded = getGamesNeeded(scoringConfig.value);
```

**Rule:** Any scoring UI, store mutation, leaderboard calculation, or correction path must resolve the effective scoring rule from tournament defaults plus category and elimination-stage overrides. Do not trust cached `match.scoringConfig` for live behavior, and do not fall back straight to `BADMINTON_CONFIG` when tournament/category context is available.

**Detection:**
```bash
rg -n "match\\.scoringConfig|selectedMatch\\?\\.scoringConfig|\\|\\| BADMINTON_CONFIG|\\?\\? BADMINTON_CONFIG" src/features/scoring src/features/tournaments/dialogs/ManualScoreDialog.vue src/composables/useLeaderboard.ts --glob '!packages/domain/src/scoring/validation.ts'
```

---

### CP-107: Court Scorer Scope Resolution Must Rank Operational Match Data, Not First Match-ID Hit

| Field | Value |
|-------|-------|
| **Added** | 2026-04-18 |
| **Source Bug** | Court scorer route resolved `matchId=3` to the wrong category because multiple categories reused the same bracket match id and the resolver returned the first `/match/{id}` document it found |
| **Severity** | High |
| **Status** | 🗄️ Retired 2026-12-01 (code removed) |

**Anti-Pattern (❌):**
```ts
for (const category of tournamentStore.categories) {
  const matchSnap = await getDoc(doc(db, `tournaments/${tournamentId}/categories/${category.id}/match/${matchId}`));
  if (matchSnap.exists()) {
    return { categoryId: category.id };
  }
}
```

**Correct Pattern (✅):**
```ts
const candidate = await buildMatchScopeCandidate(matchId, category.id);

const bestCandidate = candidates.sort((left, right) =>
  Number(right.courtMatches) - Number(left.courtMatches)
  || right.statusRank - left.statusRank
  || right.updatedAtMs - left.updatedAtMs
)[0];

return bestCandidate
  ? { categoryId: bestCandidate.categoryId, levelId: bestCandidate.levelId }
  : {};
```

**Rule:** Court-based scoring links must not infer category scope from the first bracket `match/{matchId}` hit because bracket match ids are only category-local. Resolve candidates from operational `match_scores` metadata and rank them using court match, active status, and freshest assignment/update timestamps before injecting `category` / `level` into the scorer route.

**Detection:**
```bash
# Retired 2026-12-01 (issue 202): the code this pattern guarded was removed, so there is nothing to scan.
true
```

---

### CP-108: Shared Manual Scoring Dialogs Must Expose Walkover Through The Same Reusable Surface

| Field | Value |
|-------|-------|
| **Added** | 2026-04-18 |
| **Source Bug** | Staff scoring could submit manual game scores from Match Control and Match List, but the shared `ManualScoreDialog` had no walkover path even though the store and full scoring screen already supported `recordWalkover()` |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```ts
await matchStore.submitManualScores(
  tournamentId,
  match.id,
  games,
  match.categoryId,
  match.levelId
);
```
```vue
<template #actions>
  <v-btn @click="$emit('update:modelValue', false)">Cancel</v-btn>
  <v-btn @click="submitScores">Save Scores</v-btn>
</template>
```

**Correct Pattern (✅):**
```ts
async function submitWalkover(winnerId: string): Promise<void> {
  await matchStore.recordWalkover(
    tournamentId,
    match.id,
    winnerId,
    match.categoryId,
    match.levelId
  );
}
```
```vue
<template #actions>
  <v-btn color="warning" @click="showWalkoverDialog = true">Walkover</v-btn>
  <v-btn @click="$emit('update:modelValue', false)">Cancel</v-btn>
  <v-btn @click="submitScores">Save Scores</v-btn>
</template>

<WalkoverDialog
  v-model="showWalkoverDialog"
  :match="match"
  @confirm="submitWalkover"
/>
```

**Rule:** Any reusable staff-facing manual scoring surface must expose both score entry and walkover from the same shared dialog. Do not force parent views to invent their own ad hoc walkover affordance when they already depend on `ManualScoreDialog`, and do not fake walkovers as normal game scores when `recordWalkover()` already models the correct terminal state.

**Detection:**
```bash
if rg -q "submitManualScores" src/features/tournaments/dialogs/ManualScoreDialog.vue && ! rg -q "recordWalkover|WalkoverDialog" src/features/tournaments/dialogs/ManualScoreDialog.vue; then
  echo "Violation: shared manual scoring dialog cannot record walkovers"
fi
```

---

### CP-190: Published Standings Snapshots Must Serialize Match Points, Not Matches Played

| Field | Value |
|-------|-------|
| **Added** | 2026-04-19 |
| **Source Bug** | Public `/t/:slug` standings showed `MP` values like `3/2/1` and misordered rows because the snapshot export wrote `played` into the `mp` field instead of the canonical pool `matchPoints` |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```ts
return buildPoolStandingsEntries(participants, matches).map((entry, index) => ({
  rank: index + 1,
  name: entry.participantName,
  mp: entry.played,
  wins: entry.matchesWon,
}));
```

**Correct Pattern (✅):**
```ts
return buildPoolStandingsEntries(participants, matches).map((entry, index) => ({
  rank: index + 1,
  name: entry.participantName,
  mp: entry.matchPoints,
  wins: entry.matchesWon,
}));
```

**Rule:** Any published standings payload that reuses canonical pool standings must preserve semantic field meanings during serialization. If the public contract exposes `mp`, it must contain match points, not matches played. Snapshot builders must not rename or remap shared standings fields into lookalike values.

**Detection:**
```bash
rg -n "mp:\\s*entry\\.played" src/composables/usePublishSnapshot.ts tests
```

---

### CP-191: Tournament Stat Rollups Must Expand Team Registrations Without Depending On Collection-Group Match Score Indexes

| Field | Value |
|-------|-------|
| **Added** | 2026-04-21 |
| **Source Bug** | TNF 2026 completed without updating global player stats because the rollup used an unindexed `collectionGroup('match_scores')` query and only credited `playerId`, dropping doubles `partnerPlayerId` |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```ts
const regMap = new Map<string, { playerId: string; categoryId: string }>();
for (const regDoc of registrationsSnap.docs) {
  const data = regDoc.data();
  if (data.playerId && data.categoryId) {
    regMap.set(regDoc.id, { playerId: data.playerId, categoryId: data.categoryId });
  }
}

const matchScoresSnap = await db
  .collectionGroup('match_scores')
  .where('tournamentId', '==', tournamentId)
  .where('status', '==', 'completed')
  .get();
```

**Correct Pattern (✅):**
```ts
const registrationLookup = buildRegistrationLookup(
  registrationsSnap.docs.map((regDoc) => ({
    id: regDoc.id,
    playerId: regDoc.data().playerId,
    partnerPlayerId: regDoc.data().partnerPlayerId,
    categoryId: regDoc.data().categoryId,
  }))
);

const levelIdsByCategory = await fetchLevelIdsByCategory(db, tournamentId, categoryIds);
const targets = buildMatchScoreCollectionTargets(tournamentId, categoryIds, levelIdsByCategory);

for (const { target, snap } of matchScoreCollections) {
  for (const matchScoreDoc of snap.docs) {
    applyMatchScoreDeltas(deltas, registrationLookup, categoryTypeMap, sport, {
      categoryId: target.categoryId,
      participant1Id: matchScoreDoc.data().participant1Id,
      participant2Id: matchScoreDoc.data().participant2Id,
      winnerId: matchScoreDoc.data().winnerId,
      scores: matchScoreDoc.data().scores ?? [],
    });
  }
}
```

**Rule:** Tournament completion rollups must map each registration to every attached player (`playerId` and `partnerPlayerId`) and must read match score docs from known category/level paths instead of relying on an extra collection-group index to exist in production. If a match score references a doubles or mixed registration, both teammates must receive identical win/loss/game deltas.

**Detection:**
```bash
if rg -q "collectionGroup\\('match_scores'\\)" functions/src/playerStats.ts; then
  echo "Violation: player stats aggregation depends on collection-group match_scores index"
fi

if ! rg -q "partnerPlayerId|playerIds" functions/src/playerStats.ts; then
  echo "Violation: player stats aggregation is not partner-aware"
fi
```

---

### CP-110: Tournament Stat Rollups Must Resolve Registration IDs From Bracket Storage When Match Scores Are Sparse

| Field | Value |
|-------|-------|
| **Added** | 2026-04-22 |
| **Source Bug** | TNF 2026 still produced zero player stat deltas after the first rollup fix because production `match_scores` docs only stored `winnerId` and status, while participant registration IDs lived in sibling `participant` and `match` collections |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```ts
applyMatchScoreDeltas(deltas, registrationLookup, categoryTypeMap, sport, {
  categoryId: target.categoryId,
  participant1Id: matchScoreDoc.data().participant1Id,
  participant2Id: matchScoreDoc.data().participant2Id,
  winnerId: matchScoreDoc.data().winnerId,
  scores: matchScoreDoc.data().scores ?? [],
});
```

**Correct Pattern (✅):**
```ts
const participantRegistrationLookup = buildParticipantRegistrationLookup(
  participantsSnap.docs.map((participantDoc) => participantDoc.data())
);
const bracketMatchesById = new Map(
  matchesSnap.docs.map((matchDoc) => [String(matchDoc.data().id ?? matchDoc.id), matchDoc.data()])
);

const resolvedMatchScore = resolveMatchScoreParticipants(
  {
    categoryId: target.categoryId,
    participant1Id: matchScoreData.participant1Id,
    participant2Id: matchScoreData.participant2Id,
    winnerId: matchScoreData.winnerId,
    scores: matchScoreData.scores ?? [],
  },
  bracketMatchesById.get(matchScoreDoc.id),
  participantRegistrationLookup
);

applyMatchScoreDeltas(deltas, registrationLookup, categoryTypeMap, sport, resolvedMatchScore);
```

**Rule:** Player stat rollups cannot assume operational `match_scores` docs are fully denormalized. When `participant1Id` and `participant2Id` are missing, resolve them from the matching bracket `match` doc plus the local `participant` collection where `participant.name` stores the registration ID. A tournament should still roll up correctly when match_scores only carries terminal outcome fields like `winnerId` and `status`.

**Detection:**
```bash
if rg -q "participant1Id: matchScoreData\\.participant1Id" functions/src/playerStats.ts && ! rg -q "resolveMatchScoreParticipants|buildParticipantRegistrationLookup" functions/src/playerStats.ts; then
  echo "Violation: player stats rollup assumes match_scores always includes participant registration IDs"
fi
```

---

## Category: AWS API (services/api, DynamoDB)

### CP-111: Round-Robin Corrections Must Not Walk `nextMatches`

| Field | Value |
|-------|-------|
| **Added** | 2026-11-26 |
| **Source Bug** | COR-01 regression (fixed in 36bac57): brackets-manager's `find.nextMatches` returns the next round of a round-robin group, so a winner change on a pool match "cascaded" into every other pool match of the participant |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```ts
// Any stage: the walk follows round-robin "next rounds" as if they were bracket links.
next = (await manager.find.nextMatches(Number(id))).map((m) => String(m.id));
```

**Correct Pattern (✅):**
```ts
const stage = record ? session.store.records('stage').find((s) => String(s.id) === String(record.stage_id)) : undefined;
if (!stage || (stage.type !== 'single_elimination' && stage.type !== 'double_elimination')) return [];
// ... only then walk manager.find.nextMatches(...)
// A round-robin correction rewrites the result on the match record itself (it is archived, nothing depends on it).
```

**Rule:** Only elimination stages have downstream bracket links. A correction or reset of a round-robin match touches that match only; never derive "downstream" from `nextMatches` without an elimination-stage guard.

**Detection:**
```bash
rg -n "nextMatches\(" services/api/src --type ts | while IFS=: read -r file line _; do
  sed -n "$((line > 20 ? line - 20 : 1)),${line}p" "$file" | rg -q "single_elimination|double_elimination" || echo "Violation: $file:$line walks nextMatches without an elimination-stage guard (COR-01)"
done
```

---

### CP-112: Non-Atomic (Bulk) Flushes Must Verify the Finalize Conditions Before Writing

| Field | Value |
|-------|-------|
| **Added** | 2026-11-26 |
| **Source Bug** | f783937: a bulk bracket flush batch-wrote every record, then the finalize transaction checked the caller's conditions (category version, court holder, idempotency record). A failing condition left a half-written scope behind a held lease (BRACKET_BUSY for 120 s, then BRACKET_EXISTS) |
| **Severity** | Critical |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```ts
await this.takeLease(options);                 // lease only
await this.table.batchWrite(items);            // written ...
const tx = transaction(this.table);
options.decorate?.(tx);                        // ... before these conditions are ever checked
await tx.commit();
```

**Correct Pattern (✅):**
```ts
const finalize = transaction(this.table);      // 1. build the finalize first
this.addMetaFinalize(finalize, options, options.opId);
options.decorate?.(finalize);
// 2. lease + ConditionChecks of the finalize's own conditions, in ONE transaction
await this.takeLease(options, finalize.conditionChecks().slice(1));
await this.table.batchWrite(items);            // 3. only now write
await finalize.commit();                       // 4. finalize (lease owner condition)
```

**Rule:** Every `BatchWriteItem` path that ends in a finalize transaction must first take its lease in one transaction with `ConditionCheck`s of that finalize's conditions (`Transaction.conditionChecks()`), so a foreseeable finalize failure aborts before anything is written.

**Detection:**
```bash
rg -n "batchWrite\(" services/api/src --type ts -g '!**/data/table.ts' | while IFS=: read -r file line _; do
  sed -n "$((line > 12 ? line - 12 : 1)),${line}p" "$file" | rg -q "takeLease\([^)]*conditionChecks|lease\.commit\(\)" || echo "Violation: $file:$line batch-writes without first taking a lease that checks the finalize conditions"
done
```

---

### CP-113: Direct MatchState Writers Must Respect the Bulk-Lease Fence

| Field | Value |
|-------|-------|
| **Added** | 2026-11-26 |
| **Source Bug** | E6 follow-up: a bulk bracket flush (regeneration, deletion, large correction) batch-wrote MatchStates unconditionally, while `scorePoint`, `startMatch`, court assignment, non-deciding `completeGame`, score replacement, release, auto-assign and scheduling write MatchState directly without looking at the scope lease. A point scored between the bulk load and the flush was silently overwritten |
| **Severity** | Critical |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```ts
// Bulk side: unconditional overwrite of a MatchState loaded earlier.
await this.table.batchWrite(writes.map((w) => ({ put: w.item })));
// Direct side: only its own version check, blind to the bulk lease.
tx.put(toMatchStateItem(written), { condition: '#ver = :expectedVer', /* ... */ });
```

**Correct Pattern (✅):**
```ts
// Bulk side (BracketSession.commit): after the lease, fence every existing MatchState it rewrites or deletes.
//   SET bulkLease = {opId, leaseUntil} IF ver = :loadedVer   -> a failure means a direct write moved the match:
//   remove the fences, release the lease, throw TransactionConflictError (withScopeRetry reloads).
const lock = await this.takeLease(options, finalize.conditionChecks().slice(1));
await this.fenceMatchStates(writes, lock);
await this.table.batchWrite(/* a Put clears the fence */);

// Direct side: AND the fence to the condition, load with `now`, commit through commitMatchWrites.
const ms = await loadMatchState(ctx.deps.table, tournamentId, matchId, now);        // fenced -> 409 BRACKET_BUSY
tx.put(toMatchStateItem(written), andNotBulkLeased({ condition: '#ver = :expectedVer', /* ... */ }, now));
await commitMatchWrites(ctx, tx, [ms]);                                             // lost to a fence -> BRACKET_BUSY
```

**Rule:** Outside `BracketSession`, every write of a MatchState item ANDs `andNotBulkLeased(now)` to its condition, and a command reads with `loadMatchState(..., now)` and commits with `commitMatchWrites`. The fence lives on the MatchState itself, so `scorePoint` stays one `UpdateItem` (DDB 4.2, 5.3).

**Detection:**
```bash
rg -n "toMatchStateItem\(|Key: \{ \.\.\.bracketKeys\.matchState|^\s+bracketKeys\.matchState\(tournamentId, ms\.scope, ms\.bracketMatchId\),$" services/api/src/matches --type ts -g '!bracket-session.ts' -g '!match-state.ts' | while IFS=: read -r file line _; do
  sed -n "$((line > 25 ? line - 25 : 1)),$((line + 5))p" "$file" | rg -q "andNotBulkLeased\(|notBulkLeased\(" || echo "Violation: $file:$line writes a MatchState without the bulk-lease fence"
done
rg -n "loadMatchState\(ctx\.deps\.table, [^)]*\)" services/api/src/matches --type ts | rg -v ", now\)|ctx\.now\.toISOString\(\)\)" | sed 's/^/Check (commands must pass now): /'
```

---

### CP-114: Batch-Written Level Generation Must Lease the Category and Pre-Check Its Finalize

| Field | Value |
|-------|-------|
| **Added** | 2026-11-26 |
| **Source Bug** | E6 follow-up: `generateLevels` batch-wrote levels, assignments and the config before its finalize transaction checked the category version and the idempotency record (partial commit on failure), and its unconditional level Puts could erase a `stageId` set by a level bracket generated concurrently |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```ts
await ctx.deps.table.batchWrite(items);            // levels overwritten unconditionally
const tx = transaction(ctx.deps.table);
ctx.deps.repos.categories.updateInTransaction(tx, category, changes, now, onFail); // checked only now
decorate(tx);
await tx.commit();
```

**Correct Pattern (✅):**
```ts
const finalize = transaction(ctx.deps.table);      // category fields IF levelsLock.opId = :op, REMOVE levelsLock
/* ... audit, decorate(finalize) ... */
const lease = transaction(ctx.deps.table);
lease.update(categoryKey, 'SET #levelsLock = :lock', { condition: `#ver = :expected AND ${levelsLeaseFree.condition}`, /* ... */ });
for (const level of existing) lease.conditionCheck(repo.levelKey(level), { condition: 'attribute_not_exists(stageId) OR stageId = :noStage', /* ... */ });
for (const check of finalize.conditionChecks().slice(1)) lease.raw(check.item, check.onConditionFailed);
await lease.commit();
await ctx.deps.table.batchWrite(items);
await finalize.commit();
// Level-bracket generation/deletion add levelsNotBusy(tx, ...) (409 LEVELS_BUSY); updateInTransaction ANDs levelsLeaseFree.
```

**Rule:** CP-112 applies to every batch path, not only brackets. Writers of the items a batch overwrites (here: a level's `stageId`) must refuse while the batch's lease is live.

**Detection:**
```bash
rg -n "levels\.levelKey\(level\), 'SET" services/api/src --type ts | while IFS=: read -r file line _; do
  sed -n "$((line - 3)),${line}p" "$file" | rg -q "levelsNotBusy\(" || echo "Violation: $file:$line writes a level without checking the levels lease"
done
rg -q "levelsLeaseFree" services/api/src/data/repositories/workspace.ts || echo "Violation: category bracket writes ignore the levels lease"
```

---

### CP-115: Transaction Sizing Must Fall Back to Bulk Mode, Not Throw

| Field | Value |
|-------|-------|
| **Added** | 2026-11-26 |
| **Source Bug** | E6 follow-up: `BracketSession.commit` sized its transactional path with a fixed 12-item reserve for caller items. A score correction with `cascade` adds one court release per reset match, so `decorate` could push past 100 items and the command failed with a plain `Error` (500) |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```ts
if (writes.length + 1 + reserve <= TRANSACTION_LIMIT) {
  /* ... */
  options.decorate?.(tx);   // Transaction.push: throw new Error('A transaction holds at most 100 items')
  await tx.commit();
}
```

**Correct Pattern (✅):**
```ts
let fits = true;
try {
  options.decorate?.(tx);
} catch (err) {
  if (!(err instanceof TransactionTooLargeError)) throw err;
  fits = false;              // fall through to the leased bulk path
}
if (fits) { await tx.commit(); return; }
```

**Rule:** A reserve is an estimate. When caller items do not fit, take the bulk path; the 100-item limit is a typed `TransactionTooLargeError`, never a plain `Error`.

**Detection:**
```bash
rg -n "throw new Error\('A transaction holds" services/api/src --type ts && echo "Violation: the transaction size limit must raise TransactionTooLargeError"
rg -q "instanceof TransactionTooLargeError" services/api/src/matches/bracket-session.ts || echo "Violation: BracketSession.commit does not fall back to bulk mode"
```

---

### CP-116: Array Query Parameters Must Be Split Before Ajv Validation

| Field | Value |
|-------|-------|
| **Added** | 2026-11-26 |
| **Source Bug** | E6 follow-up (9c90351 only split in the handlers): `status` filters (`style: form, explode: false`) arrive as one comma-joined string; the generated Ajv query validator never wraps or splits scalars, so every `?status=` filter answered 400 before the handler ran |
| **Severity** | Medium |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```ts
const query = { ...request.query };          // { status: 'ready,in_progress' }
run('query', validators.query, query);       // type: array -> 400
```

**Correct Pattern (✅):**
```ts
// scripts/api/generate.mjs emits `export const queryArrays = ["status"]` per operation.
for (const name of validators.queryArrays) {
  const value = query[name];
  if (typeof value === 'string') query[name] = value === '' ? [] : value.split(',');
}
run('query', validators.query, query);       // each item validated and coerced
```

**Rule:** Query arrays are split once, in `validateRequest`, from the generated `queryArrays` list (regenerate with `npm run api:gen`). Handlers read arrays, never re-parse strings.

**Detection:**
```bash
rg -q "validators\.queryArrays" services/api/src/middleware/validate.ts || echo "Violation: validateRequest does not split array query parameters"
node -e "
const y=require('yaml'),fs=require('fs');const d=y.parse(fs.readFileSync('api/openapi.yaml','utf8'));
const deref=(n)=>{while(n&&n.\$ref){n=n.\$ref.slice(2).split('/').reduce((a,k)=>a[k],d);}return n;};
for(const item of Object.values(d.paths))for(const m of ['get','put','post','patch','delete']){const op=item[m];if(!op)continue;
for(const p of [...(item.parameters||[]),...(op.parameters||[])].map(deref)){if(p.in!=='query'||deref(p.schema||{}).type!=='array')continue;
const js=fs.readFileSync('packages/api-schema/src/validators/'+op.operationId+'.gen.js','utf8');
if(!new RegExp('queryArrays = \\\\[[^\\\\]]*\"'+p.name+'\"').test(js))console.log('Violation: '+op.operationId+' query '+p.name+' is not split (run npm run api:gen)');}}"
```

---

### CP-117: A Missing Required If-Match Is 428 Problem+JSON, and the Spec Must Say So

| Field | Value |
|-------|-------|
| **Added** | 2026-11-26 |
| **Source Bug** | E6 follow-up: the spec documents 428 for a missing `If-Match` on match mutations, but the header is `required: true`, so the generated header validator answered 400 `VALIDATION_FAILED` before `parseIfMatch` ran; `scorePoint` listed 428 although its `If-Match` is optional |
| **Severity** | Medium |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```ts
run('headers', validators.headers, { ...request.headers });   // required If-Match missing -> 400
```

**Correct Pattern (✅):**
```ts
if (OPERATIONS[operationId].ifMatch === 'required' && request.headers['if-match'] === undefined) throw errors.preconditionRequired(); // 428 PRECONDITION_REQUIRED
run('headers', validators.headers, { ...request.headers });
```

**Rule:** Status codes the spec promises must be what the pipeline answers: an operation lists a 428 response exactly when its `If-Match` is required, and the validator maps the missing header to 428 before generic header validation.

**Detection:**
```bash
node -e "
const y=require('yaml'),fs=require('fs');const d=y.parse(fs.readFileSync('api/openapi.yaml','utf8'));
const deref=(n)=>{while(n&&n.\$ref){n=n.\$ref.slice(2).split('/').reduce((a,k)=>a[k],d);}return n;};
for(const item of Object.values(d.paths))for(const m of ['get','put','post','patch','delete']){const op=item[m];if(!op)continue;
const h=[...(item.parameters||[]),...(op.parameters||[])].map(deref).find((p)=>p.in==='header'&&p.name==='If-Match');
if(Boolean(h&&h.required)!==Boolean((op.responses||{})['428']))console.log('Violation: '+op.operationId+' If-Match '+(h&&h.required?'required':'optional')+' but 428 '+((op.responses||{})['428']?'listed':'missing'));}"
rg -q "ifMatch === 'required'" services/api/src/middleware/validate.ts || echo "Violation: validateRequest answers 400 for a missing required If-Match"
```

---

### CP-118: A Record Field Named `type` Must Not Share the Item's Entity-Type Attribute

| Field | Value |
|-------|-------|
| **Added** | 2026-11-26 |
| **Source Bug** | E5 registrations: `CategoryRepository.create` wrote `{ type: 'Category', ...record }`, so the category's `type` (singles/doubles) overwrote the entity type, and `withoutKeys` (which strips `type`) dropped it on read. Every category read back without a type: imports and self-registration treated singles as doubles, and `GET /categories/{id}` answered no `type` |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```ts
tx.put({ ...keys.category(t, c), type: 'Category', ...strip(record) });       // record.type wins, then is stripped on read
```

**Correct Pattern (✅):**
```ts
const { type, ...rest } = strip(record);
tx.put({ ...keys.category(t, c), ...rest, categoryType: type, type: 'Category' }); // map back in readCategory()
// updates write `categoryType`, never `type` (updateCategory maps the field)
```

**Rule:** The item attribute `type` is reserved for the entity type. A domain field called `type` is stored under its own name (`categoryType`, `operationType`) and mapped in the repository's read and write functions.

**Detection:**
```bash
rg -n "type: '[A-Z][A-Za-z]+', \.\.\.(strip\()?(record|rest|next)" services/api/src && echo "Check: a spread after the entity type can overwrite it"
rg -n "categoryType|CATEGORY_TYPE_ATTRIBUTE" services/api/src/data/repositories/workspace.ts >/dev/null || echo "Violation: categories store their type under the entity-type attribute"
```

---

### CP-119: Guards That Can Refuse a Command Run Before Its Write

| Field | Value |
|-------|-------|
| **Added** | 2026-11-26 |
| **Source Bug** | E5 `updateRegistration`: the duplicate-seed check ran after the transaction committed, so a refused PATCH (409) had already changed the registration |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```ts
await tx.commit();
if (seedTaken(next)) throw errors.conflict('SEED_TAKEN', '...');   // refused, but written
```

**Correct Pattern (✅):**
```ts
if (seedTaken(planned)) throw errors.conflict('SEED_TAKEN', '...'); // inside build(), before the transaction
await tx.commit();
```

**Rule:** Every check that can refuse a command (409/422) runs in the read/plan phase; nothing after `commit()` may throw a client error.

**Detection:**
```bash
rg -n -A3 "await tx.commit\(\);" services/api/src | rg "throw errors\.(conflict|unprocessable|badRequest)" && echo "Violation: refusal after commit"
```

---

### CP-120: Invisible Characters in Regexes Are Written as `\u` Escapes

| Field | Value |
|-------|-------|
| **Added** | 2026-11-26 |
| **Source Bug** | E5 text cleaning and CSV import: regexes held literal zero-width, bidi-control and BOM characters, which `no-irregular-whitespace` rejects and reviewers cannot see |
| **Severity** | Low |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```ts
text.replace(/^<literal U+FEFF>/, '');
```

**Correct Pattern (✅):**
```ts
text.replace(/^\uFEFF/, '');
value.replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g, '');
```

**Rule:** Zero-width, bidi-control and BOM characters appear in source only as `\u` escapes.

**Detection:**
```bash
rg -n "[\x{200B}-\x{200F}\x{202A}-\x{202E}\x{2066}-\x{2069}\x{FEFF}]" services/api/src && echo "Violation: literal invisible character"
```

---

### CP-121: Optimistic Versions Must Stay Monotonic (Clear, Don't Delete)

| Field | Value |
|-------|-------|
| **Added** | 2026-11-26 |
| **Source Bug** | E5 `undoCheckIn` deleted the `CHECKIN#<day>#r` item, so the day version fell back to 0. A desk holding the ETag of an earlier check-in could then undo a newer check-in by another desk (ABA lost update, COR-07) |
| **Severity** | High |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```ts
assertVersion(ctx.ifMatch, current?.ver ?? 0);
tx.delete(keys.checkIn(t, day, r), { condition: '#ver = :ver', ... }); // the next write starts again at ver 1
```

**Correct Pattern (✅):**
```ts
const cleared = { ...current, presence: allFalse, allPresent: false, ver: current.ver + 1 };
tx.update(keys.checkIn(t, day, r), 'SET #presence = :presence, allPresent = :all, #ver = :next', { condition: '#ver = :ver', ... });
return json(200, view, { etag: etag(cleared.ver) });
```

**Rule:** An item whose `ver` backs If-Match/ETag is never deleted to "undo" it while clients may hold its ETag; clear it and bump `ver`, so a version value is never reused.

**Detection:**
```bash
rg -n "\.delete\(keys\.[a-zA-Z]+\([^)]*\), \{ condition: '#ver = :ver'" services/api/src && echo "Review: deleting a versioned item resets its ETag"
```

---

### CP-122: Every Schema-Valid Input Must Map to a Valid Key (No KeyPartError 500s)

| Field | Value |
|-------|-------|
| **Added** | 2026-11-26 |
| **Source Bug** | E5 `EMAIL#` claim keys rejected `#` and local parts over 64 characters, but `format: email` accepts both, so `POST /players` (and roster create, update, self-registration) with `a#b@example.test` answered 500 |
| **Severity** | Medium |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```ts
const EMAIL_KEY_PATTERN = /^[^\s#@]{1,64}@[^\s#@]{1,190}$/; // stricter than the schema: valid input -> KeyPartError -> 500
emailClaim: (e) => ({ PK: `EMAIL#${email(e)}`, SK: 'CLAIM' }),
```

**Correct Pattern (✅):**
```ts
const email = (v: string) => check('email', EMAIL_KEY_PATTERN, v).replace(/%/g, '%25').replace(/#/g, '%23'); // injective encoding
const normalized = claimableEmail(input.email); // 422 INVALID_EMAIL at the boundary when it cannot be a key
```

**Rule:** A key builder that is stricter than the request schema needs a boundary check that answers 4xx; text that may legally contain `#` is encoded injectively, never rejected with a 500.

**Detection:**
```bash
rg -n "keys\.emailClaim\(" services/api/src | rg -v "workspace/global-players.ts" && echo "Violation: EMAIL# key built outside the claimableEmail boundary"
```

---

### CP-123: Never `allOf` a Closed Schema With Extra Properties

| Field | Value |
|-------|-------|
| **Added** | 2026-11-26 |
| **Source Bug** | E7 projector: `PublicMatch` was `allOf: [MatchSnapshot, {categoryId, games, version, ...}]` with `MatchSnapshot` closed (`additionalProperties: false`), so no public match carrying the extra fields could validate; `CategoryStanding` and `PoolStandingRow` had the same shape over the closed `PlayerStanding` |
| **Severity** | High (every projected public file would fail its schema; a validator would either be skipped or reject all output) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```yaml
PublicMatch:
  allOf:
  - $ref: '#/components/schemas/MatchSnapshot'   # additionalProperties: false
  - type: object
    properties: { categoryId: ..., games: ... }   # each allOf member is checked alone: categoryId is "additional" to MatchSnapshot
```

**Correct Pattern (✅):**
```yaml
PublicMatch:
  type: object
  required: [id, player1, player2, status]
  properties: { id: ..., player1: ..., categoryId: ..., games: ... }   # one flat, closed object
  additionalProperties: false
```

**Rule:** Extending a closed schema means copying its properties into a new flat closed schema. `npm run api:gen` (`checkClosedAllOf` in `scripts/api/generate.mjs`) fails on any `allOf` whose closed member is extended by another member.

**Detection:**
```bash
npm run api:gen 2>&1 | grep -A5 "Unsatisfiable allOf" && echo "Violation: allOf extends a closed schema"
```

---

### CP-124: Assign an Async Loop's Promise Before Its Body Can Finish

| Field | Value |
|-------|-------|
| **Added** | 2026-11-26 |
| **Source Bug** | E7 dev stream pump: `pump()` did `this.running = (async () => { try { ... break ... } finally { this.running = null } })()`. With an empty feed the body never awaited, so `finally` cleared `running` *before* the assignment ran, leaving a settled promise in `running` for good. `drain()`'s `while (this.running) await this.running` then spun forever on microtasks (timers, including vitest's test timeout, never fired) and the pump stopped waking up |
| **Severity** | High (hangs the dev runner's realtime path and the test process with no timeout or error) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
this.running = (async () => {
  try {
    for (;;) { const batch = read(); if (batch.length === 0) break; await handle(batch); }
  } finally {
    this.running = null; // runs synchronously when the first read is empty: before the assignment above
  }
})();
```

**Correct Pattern (✅):**
```typescript
this.running = (async () => {
  await Promise.resolve(); // yield first: the assignment always lands before `finally`
  try { /* ... */ } finally { this.running = null; }
})();
```

**Rule:** An async IIFE that clears its own "in flight" field in `finally` must yield before any path can reach `finally`; otherwise a synchronous fast path leaves the field holding a settled promise. Any `while (x) await x` loop over such a field becomes a microtask spin.

**Detection:**
```bash
rg -n -U 'this\.\w+ = \(async \(\) => \{\n\s*try' services packages --glob '!**/node_modules/**' && echo "Check: does the body yield before finally can clear the field?"
```

---

### CP-125: A Nullable Enum Must List `null`

| Field | Value |
|-------|-------|
| **Added** | 2026-11-26 |
| **Source Bug** | E7 broadcaster: `matchUpdated` events validated against `MatchUpdatedEvent` failed for every unscheduled match because `Match.scheduleStatus` was `type: [string, 'null']` with `enum: [draft, published]`; JSON Schema checks `enum` independently, so `null` was rejected. `nextMatchSlot` and `loserNextMatchSlot` had the same shape |
| **Severity** | Medium (any runtime validation of a Match with null in those fields fails; generated clients see a contract the server cannot meet) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```yaml
scheduleStatus:
  type: [string, 'null']
  enum: [draft, published]   # null fails the enum keyword
```

**Correct Pattern (✅):**
```yaml
scheduleStatus:
  type: [string, 'null']
  enum: [draft, published, null]
```

**Rule:** When `type` includes `'null'`, `enum` must include `null`. `npm run api:gen` (`checkNullableEnums` in `scripts/api/generate.mjs`) fails on any nullable enum without it.

**Detection:**
```bash
npm run api:gen 2>&1 | grep -A5 "Nullable enum without null" && echo "Violation: nullable enum without null"
```

---

### CP-126: Push Channels Must Re-Check Credential Expiry at Delivery

| Field | Value |
|-------|-------|
| **Added** | 2026-11-26 |
| **Source Bug** | E7 broadcaster: token expiry (`TOKEN_EXPIRED`, close 4401) was only checked when the client sent a message. A subscriber that stayed silent kept receiving staff `Match`/`Standings` events after its Cognito token (1 h) or volunteer session expired, until the 2 h API Gateway cap |
| **Severity** | High (an expired or ended credential keeps reading tournament data) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
// TOPIC item: { connectionId, kind, expiresAt }  -- no credential expiry
for (const sub of await store.subscribers(channel, nowSeconds)) posts.push({ connectionId: sub.connectionId, data });
```

**Correct Pattern (✅):**
```typescript
// TOPIC item carries credentialExpiresAtMs (copied at subscribe)
if (sub.credentialExpiresAtMs !== null && sub.credentialExpiresAtMs <= now.getTime()) {
  expired.add(sub.connectionId); // gets TOKEN_EXPIRED + close 4401 + removal, never the event
  continue;
}
```

**Rule:** Authorization decided at subscribe time must carry its expiry with the subscription, and every fan-out checks it before delivering.

**Detection:**
```bash
rg -n "credentialExpiresAtMs" services/realtime/src/broadcaster.ts services/realtime/src/connections.ts || echo "Violation: broadcaster does not check credential expiry"
```

---

### CP-127: Gone-Connection Cleanup Must Not Depend on the Parent Item

| Field | Value |
|-------|-------|
| **Added** | 2026-11-26 |
| **Source Bug** | E7 `ConnectionStore.remove` returned early when the `WSCONN#` item was missing, and otherwise deleted only the topics that item listed. A `TOPIC#…/CONN#…` item orphaned by a subscribe racing `$disconnect` was never deleted: every broadcast posted to it, got 410 and "removed" nothing, until TTL (up to 2 h 10 m) |
| **Severity** | Medium (wasted PostToConnection calls on every event; grows with churn) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
async remove(connectionId: string): Promise<void> {
  const connection = await this.get(connectionId);
  if (!connection) return; // orphaned TOPIC items survive
  for (const channel of connection.topics) await this.table.delete({ Key: keys.wsTopic(channel, connectionId) });
}
```

**Correct Pattern (✅):**
```typescript
async remove(connectionId: string, seenOn: readonly string[] = []): Promise<void> {
  const connection = await this.get(connectionId);
  for (const channel of new Set([...(connection?.topics ?? []), ...seenOn])) await this.table.delete({ Key: keys.wsTopic(channel, connectionId) });
  if (!connection) return;
  // ...
}
// broadcaster: store.remove(connectionId, channelsItWasFoundOn)
```

**Rule:** When a child item (subscription) is found to point at something gone, delete that child directly; do not route the cleanup only through the parent's list.

**Detection:**
```bash
rg -n "store\.remove\(connectionId\)" services/realtime/src/broadcaster.ts && echo "Violation: gone cleanup does not pass the channels it saw"
```

---

### CP-128: Stream Consumers Isolate Poison Records and Report Batch Item Failures

| Field | Value |
|-------|-------|
| **Added** | 2026-11-26 |
| **Source Bug** | E7 broadcaster and projector Lambda handlers returned `void` and let any error escape. One unreadable item (or one tournament whose rebuild failed) failed the whole batch, so every other tournament on the shard stopped getting live updates and read-model rebuilds until retries ran out; there was no `batchItemFailures` response for ADR-001 4.5's `ReportBatchItemFailures` + bisect + SQS DLQ path |
| **Severity** | High (one bad record stalls realtime for every tournament on the shard) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
export const handler = async (event: DynamoStreamEvent): Promise<void> => {
  await projector.handleBatch(changesOf(event)); // first throw fails every record
};
```

**Correct Pattern (✅):**
```typescript
export const handler = async (event: DynamoStreamEvent): Promise<StreamBatchResponse> => {
  const { failed } = await projector.handleBatchIsolated(changesOf(event)); // per-tournament try/catch
  return batchItemFailures(failed); // lowest failed SequenceNumber; Lambda retries from it, then the DLQ
};
```

**Rule:** A stream consumer catches per unit of work (item, tournament), finishes the rest, and returns the lowest failed sequence number. The event source mapping must enable `ReportBatchItemFailures` (otherwise the response is ignored), bisect-on-error, a retry cap and an on-failure destination.

**Detection:**
```bash
rg -n "DynamoStreamEvent\): Promise<void>" services --glob '!**/node_modules/**' && echo "Violation: stream handler without batch item failures"
```

---

### CP-129: Browse Players by Org Scope, Never an Unfiltered `GET /players`

| Field | Value |
|-------|-------|
| **Added** | 2026-11-26 |
| **Source Bug** | E8 part 1: `PlayerMergeView` still called `playersStore.fetchPlayers()` with no term. On the API, `GET /players` needs a name prefix or email (400 QUERY_REQUIRED), so the store returns an empty list and the merge page offered no players. `PlayersListView` had been fixed the same way; the unit-test auth mock also lacked `orgMemberships`, which threw an unhandled rejection that failed the vitest run |
| **Severity** | Medium (screen silently empty) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
await playersStore.fetchPlayers(); // no search term: nothing to list on the API
```

**Correct Pattern (✅):**
```typescript
const orgId = orgStore.currentOrg?.id ?? authStore.currentUser?.activeOrgId ?? authStore.orgMemberships[0]?.orgId;
if (orgId) await playersStore.fetchOrgPlayers(orgId);
else await playersStore.fetchPlayers();
```

**Rule:** A screen that browses players (not a search box) lists the org in scope with `fetchOrgPlayers`. `fetchPlayers(q)` is for search only. Test mocks of `useAuthStore` must include every field the view reads (`orgMemberships`).

**Detection:**
```bash
rg -n "fetchPlayers\(\)" src --glob '*.vue' && echo "Check: unfiltered player browse (needs fetchOrgPlayers or a search term)"
```

---

### CP-130: Every Tournament Staff Route Declares a Membership Guard

| Field | Value |
|-------|-------|
| **Added** | 2026-11-26 |
| **Source Bug** | E8 part 1: `/tournaments/:tournamentId` (the staff tournament dashboard) only had `requiresAuth`. With roles now coming from `GET /me`, an org organizer who is not a member of another org's tournament could open its dashboard: the API answered 403, but the page still rendered the "Draft — Configure your tournament" shell and its actions |
| **Severity** | Medium (UI exposes staff actions to non-members; the API still refuses them) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
{ path: '/tournaments/:tournamentId', component: TournamentDashboard, meta: { requiresAuth: true } }
```

**Correct Pattern (✅):**
```typescript
{ path: '/tournaments/:tournamentId', component: TournamentDashboard, meta: { requiresAuth: true, requiresTournamentStaff: true } }
// guard: hasTournamentAccess(id, 'score') || hasTournamentAccess(id, 'checkin'), else redirect to dashboard
```

**Rule:** A staff route under `/tournaments/:tournamentId` carries `requiresAdmin`, `requiresScorekeeper`, `requiresCheckin` or `requiresTournamentStaff`, so the router checks the `/me` membership for that tournament. Public pages set `requiresAuth: false` explicitly.

**Detection:**
```bash
awk '/path: .\/tournaments\/:tournamentId/{p=$0} /meta:/{if(p){print p" | "$0; p=""}}' src/router/index.ts | grep "requiresAuth: true }"
```

---

### CP-131: A Volunteer Session Searches; It Never Lists Registrations

| Field | Value |
|-------|-------|
| **Added** | 2026-11-26 |
| **Source Bug** | E8 part 3: the volunteer front desk (`/checkin-kiosk`, check-in PIN session) called `subscribeRegistrations`. A `volunteer:checkin` principal may not list registrations (SEC-08), so the store returned an empty list and the desk had nothing to check in. The bib auto-assignment also PATCHed registrations, which a volunteer may not do |
| **Severity** | High (the volunteer desk could not check anyone in) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
registrationStore.subscribeRegistrations(tournamentId); // volunteer: always empty
await options.assignBibNumber(registrationId, nextBib);  // volunteer: 403
```

**Correct Pattern (✅):**
```typescript
// RapidCheckInPanel emits queryChange; the volunteer desk searches the kiosk projection (2+ characters).
if (!authStore.isAuthenticated) await registrationStore.searchCheckInCandidates(tournamentId, query, categories);
useFrontDeskCheckInWorkflow({ ..., canAssignBib: () => authStore.isAuthenticated });
```

**Rule:** Screens that run under a volunteer session call only the routes whose `x-courtmastr-authz` lists `volunteer:<role>`. For check-in that is `GET /kiosk/check-in-candidates` and `PUT/DELETE /registrations/{id}/check-in`. Rows built from the kiosk projection keep their shape after a check-in (`rememberCheckIn`), because the server answer names players the volunteer cannot read.

**Detection:**
```bash
python3 -c "import yaml;d=yaml.safe_load(open('api/openapi.yaml'));[print(m.upper(),p) for p,o in d['paths'].items() for m,x in o.items() if isinstance(x,dict) and 'volunteer:checkin' in str(x.get('x-courtmastr-authz'))]"
```

---

### CP-132: A Read Model Built From Another Aggregate Must Map That Aggregate's Changes

| Field | Value |
|-------|-------|
| **Added** | 2026-11-26 |
| **Source Bug** | E8 part 3: the public org files are written by a tournament rebuild, and `projectionRequestOf` returned null for `Org` changes. A new org name, about text, logo, banner or sponsor never reached `/public/orgs/{slug}` until one of the org's tournaments changed |
| **Severity** | Medium (public page stale after a branding edit) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
if (!PROJECTED_TYPES.has(type) || type === 'Org') return null; // the org change is dropped
```

**Correct Pattern (✅):**
```typescript
const orgId = orgIdOf(change);                 // ORG#<id> / PROFILE
const [first] = await tournaments.listByOrg(orgId);
if (first) requests.push({ tournamentId: first.id, snapshot: false }); // that rebuild writes the org files
```

**Rule:** For every item type in `PROJECTED_TYPES`, some change path must end in a rebuild that writes the files built from it, on both the Lambda path (`handleBatch*`) and the local path (`notify` and `flush`).

**Detection:**
```bash
rg -n "PROJECTED_TYPES|=== 'Org'" services/projector/src
```

---

### CP-133: Count Walkovers as Finished Matches

| Field | Value |
|-------|-------|
| **Added** | 2026-11-26 |
| **Source Bug** | E8 part 3: level-bracket byes are stored as `walkover` matches. The tournament dashboard counted only `completed`, so a finished 28-team tournament showed 85% complete, while the reports page (which counts `completed` and `walkover`) showed 79/79 |
| **Severity** | Low (wrong progress figure) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
const completedMatches = matches.value.filter((m) => m.status === 'completed').length;
```

**Correct Pattern (✅):**
```typescript
const completedMatches = matches.value.filter((m) => m.status === 'completed' || m.status === 'walkover').length;
```

**Rule:** A progress or completion figure treats `completed` and `walkover` as finished, the same on every screen.

**Detection:**
```bash
rg -n "status === 'completed'\)\.length" src --glob '*.vue'
```

---

### CP-134: Never Compare a Winner Registration ID With a Display Name

| Field | Value |
|-------|-------|
| **Added** | 2026-11-26 |
| **Source Bug** | E8 part 3 verification: the public snapshot page (`/t/:slug`) highlighted winners with `match.winnerId === match.player1`. `winnerId` is a registration id and `player1` is a display name, so no winner was ever highlighted (0 of 42 completed matches) and pool W/L fell back to the score line |
| **Severity** | Medium (wrong public results display) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```vue
<div :class="{ 'player--winner': match.winnerId === match.player1 }">
```

**Correct Pattern (✅):**
```typescript
// Resolve the registration id through the public participant list (participants.json), then compare names.
const withWinner = (m: MatchSnapshot): MatchSnapshot => withWinnerSide(m, publicStore.participantName);
// template: :class="{ 'player--winner': match.winnerSide === 1 }"
```

**Rule:** `winnerId`, `participant1Id` and `participant2Id` are registration ids (AGENTS.md section 6). Compare them only with other registration ids; to match a display name, resolve the id first.

**Detection:**
```bash
rg -n "winnerId === [a-zA-Z.]*(player[12]|Name)" src
```

---

### CP-135: Small Text on a Tinted Dark Chip Uses the Light Tint, Not the Accent

| Field | Value |
|-------|-------|
| **Added** | 2026-11-26 |
| **Source Bug** | E8 part 3 verification: on `/t/:slug` the pool, round and DONE chips (9-10px) used the 500-weight accent (`#3b82f6`, `#a78bfa`, `#4caf50`) on an 18% tint of itself over `#1e293b`: 3.09, 4.19 and 4.16 to 1, below WCAG AA 4.5. The pool leader rank (`var(--accent)`) and loss count (`#f87171`) failed the same way |
| **Severity** | Medium (WCAG AA failure on the public page) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```css
.badge--pool { background: rgba(56,139,253,0.18); color: #3b82f6; }
```

**Correct Pattern (✅):**
```css
.badge--pool { background: rgba(56,139,253,0.18); color: #93c5fd; } /* 6.3:1 */
```

**Rule:** Text under 18.66px bold / 24px regular needs 4.5:1. On the dark public cards use the 300-weight tint of a hue for text; keep the 500 accent for dots, borders and fills.

**Detection:**
```bash
rg -n "color: #(3b82f6|8b5cf6|a78bfa|4caf50|f87171|ef4444)" src/features/public --glob '*.vue'
```

---

### CP-140: A Background List Load Lets the Server Decide and Stays Quiet on 401/403

| Field | Value |
|-------|-------|
| **Added** | 2026-11-27 |
| **Source Bug** | #246: the scorer screen, check-in and register pages loaded `/players` and `/registrations` for every role. Scorekeepers, players and kiosk visitors got "Failed to load players" toasts on screens that worked. A client-side role gate was tried first and hid rosters from organizers whose `/me` did not yet list a new tournament |
| **Severity** | Medium (false error toasts on core volunteer screens) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
// Toasts and logs a refusal the spec says is expected for this role.
call(api.GET('/tournaments/{tournamentId}/players', opts), { toast: 'Failed to load players' });

// Or guesses authz on the client from a /me snapshot that can be stale.
if (authStore.tournamentRole(id) !== 'organizer') return;
```

**Correct Pattern (✅):**
```typescript
const QUIET_REFUSALS = [401, 403] as const;
try {
  await call(request, { toast: 'Failed to load players', quietStatuses: QUIET_REFUSALS });
} catch (err) {
  if (isQuietRefusal(err)) { players.value = []; return; } // expected for this role
  logger.error('Error fetching players:', err);
}
```

**Rule:** For a list that some roles may not read (see `x-courtmastr-authz` in `api/openapi.yaml`), call it and treat 401/403 as "empty, no toast". Keep the toast for every other failure. Do not copy the authz table into the client.

**Detection:**
```bash
# Both list calls must show quietStatuses in their options; review any that do not.
rg -n "api.GET\('/tournaments/\{tournamentId\}/(players|registrations)'" src --glob '*.ts' --glob '*.vue' -A4
```

---

## Adding New Patterns

Use `TEMPLATE.md` in this directory. Every pattern needs:
1. **ID** (CP-NNN, sequential)
2. **Category** (UI, Data Integrity, Code Quality, Firestore, Performance, Code Reuse)
3. **Source Bug** (what went wrong)
4. **Anti-Pattern** (bad code)
5. **Correct Pattern** (good code)
6. **Detection** (grep/script to find violations)

### CP-136: An Email Is an Identity Key Only When It Is Verified

**Anti-pattern:** a lookup or update that trusts any email attribute or input.
```typescript
const matches = (await identity.findByEmail(email)).filter((u) => u.enabled);
```

**Correct pattern:** match only verified directory emails. For a self-service change, the new address must equal the caller's verified token email. Platform admin is the only bypass. The user pool sets `attributes_require_verification_before_update = ["email"]`.
```typescript
const matches = (await identity.findByEmail(email)).filter((u) => u.enabled && u.emailVerified);
```

**Detection:** `grep -rn "findByEmail(" services/*/src | grep -v emailVerified`

### CP-137: Bracket Record Ids Keep Their Stored Type

**Anti-pattern:** `manager.update.match({ id: Number(ms.bracketMatchId) })`, `Number(stageId) === category.eliminationStageId`. Migrated brackets carry Firestore string ids, so these become NaN: "Match not found", or a silently ignored setting.

**Correct pattern:** pass the record's own id (`session.bracketMatchRecordId(id)`), and compare ids as strings.

**Detection:** `grep -rnE "Number\([^)]*[iI]d\)|num\(stageId\)" services/api/src/matches packages/domain/src`

### CP-138: A Token Refresh Must Not Sign Out on a Transient Error

**Anti-pattern:** `try { session = await refresh(rt) } catch { await signOut(); }`. Poor venue Wi-Fi then wipes the scorer's session.

**Correct pattern:** sign out only on a definitive auth failure (`isDefinitiveAuthFailure(err)`). Otherwise keep the session and refresh token and retry on the next call.

**Detection:** `grep -rnE "catch" -A2 src/services/auth | grep signOut`

### CP-139: Precache Only What Gets Uploaded

**Anti-pattern:** removing files from `dist/` after `vite build` while `sw.js` still precaches them. Workbox then fails the whole install.

**Correct pattern:** exclude the files in `workbox.globIgnores` (`vite.config.ts`) and run `node scripts/aws/check-precache.mjs dist` after any post-build change to `dist/`.

**Detection:** `grep -n "rm -f dist/" .github/workflows/*.yml`, then confirm each removed file is in `globIgnores`.

### CP-149: A Multi-Step Non-Transactional Write Needs an Undo Journal

**Anti-pattern:** take a lease, run unconditioned `BatchWrite`s, then finalize, with no way back. A crash part way leaves the resource locked for good (`BRACKET_BUSY`).

**Correct pattern:** before the first destructive batch, persist an undo journal (each original item or "absent", plus a fingerprint of each new item) and arm a marker on the lease. Clear the marker in the same atomic step that releases the lease. Recover only after the lease has expired: claim it, restore with conditioned writes, and refuse to guess when a key has moved. Write sites use `BracketSession.loadForWrite(..., now)`; reads keep `load`.

**Detection:** `grep -rn "batchWrite(" services/*/src | grep -v "bracket-session.ts\|data/table.ts"`

### CP-141: Reserve a Limited Attempt Before the Expensive Check

**Anti-pattern:** read the counter, compare it with the limit, run the slow check (scrypt), then `ADD #n :one` on failure. A parallel burst all read the same count and gets far more guesses than the limit.

**Correct pattern:** `UpdateItem ADD #n :one` with `ConditionExpression: 'attribute_not_exists(#n) OR #n < :limit'` before the check. Reject on a failed condition. Give the reservation back when the attempt did not fail.

**Detection:** `grep -rn "ADD #n :one" services/api/src | grep -v ConditionExpression`

### CP-142: A Uniqueness Claim Must Not Outlive What It Guards

**Anti-pattern:** write a guard item (`SELFREG#…`, `attribute_not_exists(PK)`) on create and never release it. A withdrawn, rejected or deleted record then blocks re-creation forever.

**Correct pattern:** when the claim exists, load what it points to. If that is gone or terminal, take the claim over in the same transaction, conditioned on the claim still pointing at the old record and the old record being unchanged.

**Detection:** `grep -rn "attribute_not_exists(PK)" services/api/src/handlers`, then confirm each guard item has a release or takeover path.

### CP-143: A Dedup Window Must Cover the Largest Batch the Contract Allows

**Anti-pattern:** remember the last 8 event ids while a batch can hold 50. A retried batch then reports the device's own applied events as `stale`.

**Correct pattern:** size the window to the batch `maxItems` (`RECENT_EVENTS = 50`). An unknown id at a used sequence stays `stale`, never `duplicate`.

**Detection:** compare `grep -rn "RECENT_EVENTS\s*=" services/api/src` with `grep -n "ScoreEventBatch:" -A15 api/openapi.yaml | grep maxItems`.

### CP-144: A Scoring Guard Uses the Same Config as the Scoring View

**Anti-pattern:** `resolveMatchScoringConfig(match.scoringConfig ?? null)` in a store. Match reads and realtime pushes carry no config, so the guard falls back to 21 points and ignores taps in a 30-point game.

**Correct pattern:** resolve from tournament settings, category and stage, as the view does (CP-106), and toast when a tap is refused.

**Detection:** `grep -rnE "resolveMatchScoringConfig\([a-z.]*scoringConfig \?\? null\)" src`

### CP-145: Drop Queued Work Only After the Command That Supersedes It Succeeds

**Anti-pattern:** `await outbox.discard(id); await sendCommand();`. A failed command has already destroyed the scorer's offline points.

**Correct pattern:** `await sendCommand(); await outbox.discard(id);`

**Detection:** `grep -rn -B2 "outbox\.discard(" src/stores`

### CP-146: Pause an Auth-Refused Outbox per Tournament, Not Globally

**Anti-pattern:** one `paused` flag set on any 401. One tournament's refused queue stops every queue, and every resume prompts for the PIN again.

**Correct pattern:** keep a set of paused tournament ids, report once per pause, and do not prompt for a tournament the current credential cannot cover.

**Detection:** `grep -rn "paused = true\|private paused = false" packages/api-client/src`

### CP-147: Sign-Out Must Clear All In-Memory User Data

**Anti-pattern:** `clearSession(); router.push('/')`. Every other store keeps the previous user's data on a shared device.

**Correct pattern:** after `clearSession()`, do a full load with `window.location.assign('/')`.

**Detection:** `grep -n -A6 "signOut = async\|async function signOut" src/stores/auth.ts`

### CP-148: No Cache-First Service-Worker Rule for Data the Page Polls

**Anti-pattern:** `handler: 'StaleWhileRevalidate'` on `/v1/...` read models. The page polls with ETags and still shows the cached copy.

**Correct pattern:** `NetworkFirst` with `networkTimeoutSeconds`. Keep cache-first strategies for immutable assets only.

**Detection:** `grep -n "StaleWhileRevalidate" vite.config.ts`

### CP-150: A Read Behind a Timed-Out NetworkFirst Rule Must Say It Came From the Cache

**Anti-pattern:** `handler: 'NetworkFirst', options: { networkTimeoutSeconds: 3 }` on a read whose `version` or `lastSeq` feeds If-Match or seq numbering. On slow Wi-Fi the page gets the cached copy as if it were fresh, and the refetch after a 412 gets the same stale copy.

**Correct pattern:** a `cachedResponseWillBeUsed` plugin marks cached answers (`x-cm-from-cache: 1`) and returns `null` for `request.cache === 'no-store'`. The store records the flag. Before the first command, and always after a 412, it re-reads with `fetchMatch(..., { fresh: true })`. If that fails it keeps the held copy and queues offline as before.

**Detection:** `grep -rn "isStaleVersion(err)" -A2 src/stores | grep "fetchMatch(" | grep -v "fresh: true"`

### CP-151: Every State-Changing Staff or Kiosk Action Writes an Audit Row With a Human Label

**Source bug:** #196. Staff check-in, check-in undo and kiosk self check-in wrote no audit row, and the no-show rows read `Marked no-show for 01J...` (the raw registration id).

**Anti-pattern:** a state change committed without an audit put, or a description built from an id.
```typescript
const checkIn = await writePresence(ctx, { tournament, registration, day, playerIds, present: true, source: sourceOf(ctx) });
// ...
describe: (r) => `Marked no-show for ${r.id}`,
```

**Correct pattern:** put the audit row in the same transaction as the state change (`decorate` on `writePresence`, `tx.put(...)` before `commit()`, or `transitionRegistration`'s audit). Name the subject with `registrationLabel(ctx, tournamentId, reg)` (team name, else player names, the id only when nothing resolves). The actor comes from `actorOf(ctx)` (a kiosk is its volunteer session, `vol:<sessionId>`), never from the body.
```typescript
const label = await registrationLabel(ctx, tournamentId, registration);
await writePresence(ctx, {
  tournament, registration, day, playerIds, present: true, source,
  decorate: (tx) => tx.put(tournamentAudit(ctx, tournamentId, { action: 'check_in', entityType: 'registration', entityId: registration.id, description: `Checked in ${label}`, metadata: { dateKey: day, playerIds, source } })),
});
```

**Detection:**
```bash
# Handlers that write state but never reference an audit helper (review each hit; reads are false positives).
grep -rLE "tournamentAudit|commandAudit|orgAudit|platformAudit|transitionRegistration" services/api/src/handlers --include=*.ts | xargs grep -lE "tx\.(put|update|delete)\(|writePresence\(|\.commit\(\)"
# Audit descriptions built from a raw id.
grep -rnE "describe: \(r\) => .*\\\$\{r\.id\}|description: .*\\\$\{[a-zA-Z.]*\.id\}" services/api/src
```

### CP-152: Serializers Sort Explicitly, Never by Storage or Insertion Order

**Source bug:** #122. `toPublicBracket` grouped rounds into a `Map` in the order of a match sort keyed on round number only, so a double-elimination bracket came out as `Round 1, Grand final, Losers round 1, Round 2, ...`.

**Anti-pattern:** emitting `[...map.entries()]` (or query results) as-is, relying on whatever order the items arrived in.
```typescript
bracket: { rounds: [...rounds.entries()].map(([label, list]) => ({ label, matches: list })) },
```

**Correct pattern:** carry the sort keys with each group and sort on fields that exist on the data (here `bracket` winners, losers, finals, then `round`, then label as a tiebreak). Test with the input fed in a scrambled order.
```typescript
const BRACKET_ORDER: Record<MatchStateRecord['bracket'], number> = { winners: 0, losers: 1, finals: 2 };
[...rounds.entries()].sort(([la, a], [lb, b]) => BRACKET_ORDER[a.bracket] - BRACKET_ORDER[b.bracket] || a.round - b.round || la.localeCompare(lb));
```

**Detection:**
```bash
# Map/Set contents emitted without a sort in the public serializers (review each hit).
grep -rnE "\[\.\.\.[a-zA-Z]+\.(entries|values|keys)\(\)\]\.map" services/projector/src services/api/src/views
```

### CP-153: Reset a Bracket Subtree Leaves First, With the Game Counts Dropped

**Source bug:** #121. A cascading correction of a semi whose final was completed returned 409 `BRACKET_LOCKED` ("The match is locked.") in every scope. brackets-manager's `reset.matchResults` keeps `opponent.score`, so the reset final still reads as Running and the semi's reset is refused. In double elimination, reversing the breadth-first downstream walk also reset a losers-bracket match before the grand final it feeds.

**Anti-pattern:**
```typescript
for (const id of [...collectDownstreamMatchIds(id, nextOf)].reverse()) await manager.reset.matchResults(recordId(id));
```

**Correct pattern:** walk the downstream links into a topological order (post-order DFS, reversed) so the reversed list really is leaves first, and drop `opponent1/2.score` from the stored record before `reset.matchResults`, so the reset match reads as Ready and its previous matches are un-archived.
```typescript
session.store.update('match', record.id, { ...record, opponent1: unscored(record.opponent1), opponent2: unscored(record.opponent2) });
await session.manager().reset.matchResults(record.id);
```

**Detection:**
```bash
# Every reset.matchResults call must be preceded by dropping the scores (review each hit).
grep -rn -B10 "reset\.matchResults(" services/api/src | grep -E "reset\.matchResults|unscored"
# Breadth-first downstream lists reversed as a reset order.
grep -rn "collectDownstreamMatchIds" services/api/src
```

---

### CP-154: Do Not Show Counts Over a List the Current Session Cannot Load

| Field | Value |
|-------|-------|
| **Added** | 2026-11-27 |
| **Source Bug** | Staging test run: the check-in desk in volunteer PIN mode showed "0/0 checked in · 0%" and "0 no-show" on a live tournament. A volunteer session may not list registrations (SEC-08, CP-131), so the roster store stays empty and every count computed from it reads zero |
| **Severity** | Medium (a live desk looked like nobody had registered) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```vue
<v-chip>{{ stats.checkedIn }}/{{ stats.approvedTotal }} checked in · {{ stats.ratePercent }}%</v-chip>
<!-- stats come from registrationStore.registrations, which is empty for a volunteer session -->
```

**Correct Pattern (✅):**
```vue
<template v-if="!isVolunteerDesk">
  <v-chip data-testid="checkin-rate">{{ stats.checkedIn }}/{{ stats.approvedTotal }} checked in · {{ stats.ratePercent }}%</v-chip>
</template>
```

**Rule:** A total, rate or count is shown only when the session can load the list it is computed from. When it cannot, hide the figure instead of showing zeros (an empty list is not "none").

**Detection:**
```bash
# Views that run under a volunteer session: review each count/rate they render.
grep -rln "isVolunteerDesk\|!authStore.isAuthenticated" src/features --include=*.vue | xargs grep -n "stats\.\|\.length }}"
```

---

### CP-155: Never Show a Raw Id as a Display Name Fallback

| Field | Value |
|-------|-------|
| **Added** | 2026-11-27 |
| **Source Bug** | Staging test run: the volunteer PIN page's top bar showed "Tournament 01M8F0…" before sign-in, because `VolunteerLayout` fell back to `` `Tournament ${routeTournamentId}` `` when no tournament was loaded |
| **Severity** | Low (cosmetic, but the first thing a volunteer sees) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
return routeTournamentId ? `Tournament ${routeTournamentId}` : 'Tournament';
```

**Correct Pattern (✅):**
```typescript
// Use a name the page may read without a token (the public read model), else a neutral title.
if (publicName.value?.tournamentId === routeTournamentId) return publicName.value.name;
return route.meta.volunteerAccessPage ? 'Volunteer sign-in' : 'Tournament';
```

**Rule:** Ids are for URLs and logs. A label shown to people uses the entity's name from a source the current session may read, or a neutral word, never the id.

**Detection:**
```bash
grep -rnE '`(Tournament|Match|Player|Court|Category) \$\{[A-Za-z.]*[Ii]d\}`' src --include=*.vue --include=*.ts
```

---

### CP-156: Pool Tables Come From Pool-Stage Groups Only, and Totals Count Every Finished Match

| Field | Value |
|-------|-------|
| **Added** | 2026-11-28 |
| **Source Bug** | Migration parity run on production data: `GET .../categories/{id}/standings` without `phase` on three `pool_to_elimination` categories lost 17 to 20 wins and losses each against the legacy app. `computeStandings` took every `groupId` of the scope as a pool, so the knockout groups became extra "pools", and `groupOf.set(p, ms.groupId)` let the last match seen move a knockout player into a knockout group with only its knockout results |
| **Severity** | High (published standings silently drop results) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
// Without a phase, `matches` holds the pool stage AND the elimination stage.
const groups = [...new Set(matches.map((ms) => ms.groupId).filter(Boolean))];
for (const ms of matches) for (const p of [ms.participant1Id, ms.participant2Id]) if (p && ms.groupId) groupOf.set(p, ms.groupId);
// each table counts only its own group's matches: cross-group knockout results vanish
buildPoolStandingsEntries(members, finished.filter((ms) => ms.groupId === group));
```

**Correct Pattern (✅):**
```typescript
const isPoolStage = (ms) => category.format === 'round_robin' || ms.stageId === category.poolStageId;
const poolMatches = pooled ? matches.filter((ms) => ms.groupId && isPoolStage(ms)) : [];
const groups = [...new Set(poolMatches.map((ms) => ms.groupId))];          // pools only
for (const ms of poolMatches) /* groupOf.set(...) */;                       // membership from the pool stage
const overall = new Map(buildPoolStandingsEntries(participants, finished).map((e) => [e.registrationId, e]));
// rank a pool table by its pool matches, emit each member's overall entry in that order
buildPoolStandingsEntries(members, finishedPool.filter((ms) => ms.groupId === group)).sort(compare)
  .forEach((e, i) => rows.push(toRow(overall.get(e.registrationId) ?? e, i + 1, poolLabel(index))));
```

**Rule:** A `groupId` is not a pool unless its match belongs to the pool stage (`stageId === category.poolStageId`, or any match of a `round_robin`); elimination stages have groups too (winners, losers, final, third place). Derive pool membership and pool tables from pool-stage matches only, rank a pool by pool results, and build the row totals over every finished match of the scope with all participants present (`buildPoolStandingsEntries` counts a match only when both sides are in the participant list). `phase=pool` stays pool-only. Also filter by `categoryId` inside the standings function: some callers pass a whole tournament of matches.

**Public pool tables (R-02, 2026-11-28):** the no-phase totals are the staff record (migration parity). A spectator's pool table must show pool games only ("P 5" in a pool of four is wrong), so the projector publishes a `pool_to_elimination` category with `phase: 'pool'` (`toPlayerStandings`); the knockout is published as the bracket.

**Detection:**
```bash
grep -rnE "\.map\(\(?\w+\)? => \w+\.groupId\)|groupOf\.set\(" services/api/src services/projector/src services/realtime/src packages/domain/src src --include=*.ts --include=*.vue
# every hit must iterate pool-stage matches (poolMatches), never the whole scope
grep -n "phase:" services/projector/src/serializers.ts   # toPlayerStandings must pass 'pool' for pool_to_elimination
```

---

### CP-157: Public Pages Format ISO Times at Render Time and Never Re-rank the Snapshot

| Field | Value |
|-------|-------|
| **Added** | 2026-11-28 |
| **Source Bug** | UI round 2 (#283, #285): `/t/<slug>` printed raw ISO strings because `ScheduleTab` split the snapshot time on "," (it expected "Apr 15, 10:00 AM"); `PoolsTab` re-sorted pool rows by wins then point difference and disagreed with the Standings tab |
| **Severity** | High (spectator-facing, wrong order shown as fact) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
const extractTime = (time?: string) => time?.split(',')[1]?.trim() ?? time; // ISO in, ISO out
return [...map.values()].sort((a, b) => b.w - a.w || b.pd - a.pd);          // a second ranking rule
```

**Correct Pattern (✅):**
```typescript
import { formatMatchDay, formatMatchTime } from '@/utils/dateTime'; // rule R1, viewer's time zone
const rows = rankRows(poolRows(snapshot.standings, pool.label));   // server order, "=" for true ties
```

**Rule:** Read models carry ISO times; format them only when rendering, with `src/utils/dateTime.ts`, inside `<time datetime>`. Public tabs show the ranked rows the server computed (`computeStandings`) and never sort them again.

**Detection:**
```bash
grep -rnE "time\??\.split\(','\)|\{\{ *[a-z.]*\.(time|startTime|endTime) *\}\}" src/features/public --include=*.vue
grep -rnE "\.sort\(\(a, b\) => b\.(w|wins)" src/features/public --include=*.vue
```

---

### CP-158: A Loading State That Waits on Store Data Must Also Request It

| Field | Value |
|-------|-------|
| **Added** | 2026-11-28 |
| **Source Bug** | PR #306 E2E (`p0-seeding-management`): Manage Seeds opened from a directly loaded Categories page showed its "Loading..." skeleton forever, because the dialog waited for `registrationStore.players` and nothing on that page fetched them |
| **Severity** | High (seeding unusable from the Categories page) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
// Waits for data some other page may (or may not) have loaded.
const namesLoading = computed(() => isOpen.value && registrationStore.players.length === 0 && hasSinglesEntries.value);
```

**Correct Pattern (✅):**
```typescript
const fetchingNames = ref(false);
const needsPlayerNames = computed(() => isOpen.value && registrationStore.players.length === 0 && hasSinglesEntries.value);
const namesLoading = computed(() => needsPlayerNames.value && fetchingNames.value);
watch(needsPlayerNames, async (needed) => {
  if (!needed || fetchingNames.value) return;
  fetchingNames.value = true;
  try { await registrationStore.fetchPlayers(props.tournamentId); } finally { fetchingNames.value = false; }
}, { immediate: true });
```

**Rule:** A skeleton shown "until the store has X" ends when the component's own request for X settles (success, empty or refused), never only when X happens to arrive from elsewhere.

**Detection:**
```bash
grep -rnE "Loading = computed\(\(\) =>[^;]*\.length === 0" src --include=*.vue
```

---

### CP-159: A Public Bracket Keeps Its BYE Slots and Names Empty Slots From the Feeder Rule

| Field | Value |
|-------|-------|
| **Added** | 2026-11-28 |
| **Source Bug** | UI round 2 (#284, design review item 8 point 3): the public Bracket tab drew a connected tree, but `toPublicBracket` built the rounds from `visibleMatches` (no BYEs), so a 6-draw published a "Round 1" of two matches (titled "Semi-finals"), the pairs no longer lined up with the next round, and every empty side read "To be decided" with no "Winner of QF2" |
| **Severity** | Medium (spectator-facing, wrong round names and missing slot labels) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
// Projector: the bracket rounds drop the BYEs, so round sizes and slot order are lost.
for (const ms of visibleMatches(index.source).filter(inScope)) rounds.get(roundLabel(ms))?.push(toMatchSnapshot(...));
// Client: an empty side only ever says "To be decided"; a second, home-made feeder rule would drift from the scheduler's.
const name = isPlaceholderName(raw) ? 'To be decided' : raw;
```

**Correct Pattern (✅):**
```typescript
// Projector: knockout rounds keep the BYEs that moved a player on, marked, with each box's number in its round.
const knockout = index.source.matches.filter((ms) => inScope(scope)(ms) && (ms.bye ? isAdvancingBye(ms) : ms.status !== 'cancelled'));
// { ...snapshot, matchNumber: ms.matchNumber, bye: true }   (no walkover score line on a BYE)
// Client: labels from the shared structural rule (packages/domain computeFeeders), read by the box and its aria-label.
const slotLabels = computed(() => bracketSlotLabels(rounds.value)); // "Bye", "Winner of QF2", "Loser of SF1"
```

**Rule:** The schedule hides BYEs; the bracket does not. Publish every knockout slot (BYEs marked `bye: true`, every box with `matchNumber`) and derive empty-slot text on the client from `computeFeeders`, never from a second rule. Name a slot only when the feeder is certain (main draw, single-elimination third place); otherwise "To be decided". The box `aria-label` reads the same text.

**Detection:**
```bash
grep -n "visibleMatches\|isAdvancingBye" services/projector/src/serializers.ts   # toPublicBracket rounds must not use visibleMatches
grep -rn "'To be decided'\|sideName(" src/features/public/components --include=*.vue   # bracket boxes go through slotLabels
```

---

### CP-160: Order a Pool Table With Head-to-Head as a Group Sort, Never a Pairwise Comparator

| Field | Value |
|-------|-------|
| **Added** | 2026-11-28 |
| **Source Bug** | UI round 2 (#285, design review item 9 point 1): pool tables ranked by match points, wins, game difference, point difference with no head-to-head, so a player who beat a rival level on wins could sit below them; the public "=" label compared columns only, so rows that head-to-head separates would read "=1" |
| **Severity** | High (published ranking and the pool-to-knockout cut disagree with the stated rule) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
// No head-to-head; and a pairwise head-to-head step is not transitive for a 3-way circle (A>B, B>C, C>A).
rows.sort(comparePoolStandingsEntries);
const levelKey = (r) => [r.mp, r.wins, r.setWins - r.setLosses, r.pointsDiff].join('|'); // "=" from columns only
```

**Correct Pattern (✅):**
```typescript
// Wins, then the mini-league of the tied entries' matches among themselves, then game and point difference;
// every split restarts the procedure for the smaller group. Groups that nothing separates are the true ties.
const groups = rankPoolStandingsGroups(entries, matches);             // packages/domain
const ordered = groups.flat();                                         // = rankPoolStandingsEntries / buildPoolStandingsEntries
// server rows: sharedRank on rows of a group of 2+; client "=" reads row.sharedRank; PD-3 tie = same group
```

**Rule:** Every pool table (API standings, projector snapshot, organizer views, pool cut and tie detection) orders with `rankPoolStandingsGroups` / `rankPoolStandingsEntries` (also what `buildPoolStandingsEntries` returns). `comparePoolStandingsEntries` is statistics-only and must not order a pool table on its own. Pass the table's matches finished or not: head-to-head only ranks a group whose entries all have a match against each other (one pool), so teams of different pools are never ordered by a mini-league they could not play. "Level on every tie-break" means "in the same group": the server marks it (`sharedRank`), the client never recomputes it from columns, and `findUnbreakableQualifierTies` / `findQualifierCutTies` ask the organizer only for such groups.

**Detection:**
```bash
git grep -n "sort(comparePoolStandingsEntries\|comparePoolStandingsEntries(" -- packages/domain/src services src   # only a tie-breaker after poolRank is allowed
git grep -n "levelKey\|setWins - r.setLosses" -- src/features/public   # "=" must come from sharedRank
```

---

### CP-161: A Server-Enforced Tournament Setting Needs an Organizer Switch, Read With Its Documented Default

| Field | Value |
|-------|-------|
| **Added** | 2026-11-28 |
| **Source Bug** | UI round 2 (#291, PD-4): the API honoured `settings.allowSelfCheckIn` (absent = on) and refused self check-in when it was off, but Tournament Settings had no switch and `SETTINGS_FIELDS` in `src/stores/tournaments.ts` dropped the field, so an organizer could never turn self check-in off |
| **Severity** | Medium (organizer cannot make check-in desk-only) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
// The setting exists in TournamentSettingsUpdate, but the store's whitelist never sends it and no form shows it.
const SETTINGS_FIELDS = ['allowSelfRegistration', 'requireApproval', /* allowSelfCheckIn missing */] as const;
// And where it is read, "unset" is treated as off although the spec says absent means on.
const selfCheckIn = tournament.settings.allowSelfCheckIn ?? false;
```

**Correct Pattern (✅):**
```typescript
const SETTINGS_FIELDS = ['allowSelfRegistration', 'requireApproval', 'allowSelfCheckIn', /* ... */] as const;
// Form state: same default as the server (absent = on), saved through updateTournament(... settings ...) with a toast.
allowSelfCheckIn: tournament.value.settings.allowSelfCheckIn !== false,
```
```vue
<v-switch v-model="settings.allowSelfCheckIn" label="Players can check themselves in" persistent-hint hint="..." />
```

**Rule:** Every property of `TournamentSettingsUpdate` that changes behaviour is in `SETTINGS_FIELDS` and has a control on the organizer's settings screen. A boolean whose spec says "absent means on" is read with `!== false` everywhere (server, web, app), so the screen and the server agree on an unset value.

**Detection:**
```bash
# Settings the API accepts but the web store never sends (prints nothing when all are wired):
for f in $(awk '/^    TournamentSettingsUpdate:/{f=1;next} f&&/^        [a-zA-Z]+:$/{gsub(/[ :]/,"");print} f&&/^      additionalProperties: false/{exit}' api/openapi.yaml); do grep -q "'$f'" src/stores/tournaments.ts || echo "missing in SETTINGS_FIELDS: $f"; done
```

---

### CP-162: A PIN Session That Cannot Read the Roster Gets Counts From a Kiosk-Scoped Response, Not a Hidden Counter

| Field | Value |
|-------|-------|
| **Added** | 2026-11-28 |
| **Source Bug** | UI round 2 (#302, item 26 point 6): the check-in desk opened with the check-in PIN (`/checkin-kiosk`, no staff sign-in) hid the "9 of 17 players checked in · 53%" header counter, because a volunteer session may not list registrations (SEC-08) and a client-side count would have read 0 of 0 |
| **Severity** | Medium (volunteers run the desk without knowing how many players are still missing) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```vue
<!-- Hides the counter, or counts only the rows the volunteer happened to search for. -->
<template v-if="!isVolunteerDesk">
  <v-chip>{{ stats.checkedIn }} of {{ stats.approvedTotal }} players checked in · {{ stats.ratePercent }}%</v-chip>
</template>
```

**Correct Pattern (✅):**
```typescript
// Server: an additive counts-only field on the kiosk-scoped response the session already reaches
// (GET /kiosk/check-in-candidates; without `q` it returns only the counter). No names, no new permission.
return json(200, { items, checkInSummary: { checkedInPlayers, totalPlayers } });

// Web: the same maths as the staff desk (computeFrontDeskStats), refreshed after each check-in or undo.
const headerStats = computed(() => {
  if (!isVolunteerDesk.value) return stats.value;
  const s = registrationStore.checkInSummary;
  return s ? computeFrontDeskStats({ approved: s.totalPlayers - s.checkedInPlayers, checkedIn: s.checkedInPlayers, noShow: 0 }) : null;
});
```

**Rule:** When a restricted session (volunteer or kiosk PIN) needs a figure over data it may not list, add counts only to a response that session can already read, and run them through the same function the full view uses. Do not widen the session's permissions, and do not show a figure computed from partial client data. Show nothing until the counts arrive, never "0 of 0".

**Detection:**
```bash
# Percent maths outside computeFrontDeskStats (each hit is a second copy of the counter):
grep -rnE "Math\.round\(\([a-zA-Z.]*[cC]heckedIn[a-zA-Z.]* / " src/features/checkin --include=*.vue --include=*.ts
# Counters hidden for PIN sessions instead of fed by server counts (prints nothing when none):
grep -rn -A4 'v-if="!isVolunteerDesk"' src/features/checkin --include=*.vue | grep "checked in"
```

### CP-163: Colour Text Judged on Its Real Background, Including Tonal Tints and Gradients

| Field | Value |
|-------|-------|
| **Added** | 2026-11-28 |
| **Source Bug** | Issue #303 (UI round 2, Item 27): the 700 status shades pass 4.5:1 on white but tonal chips put them on a 12% tint of themselves (4.0-4.4:1). Grey helper text at 0.4-0.5 opacity or `#94A3B8` measured 2.4-3.3:1, and active nav text on its gradient tint 2.6-4.3:1. Report: `docs/testing/ui-round2/04-contrast-scan.md` |
| **Severity** | Medium (WCAG 1.4.3 failures on staff pages) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```scss
// Checked against white only; on a tint, a grey box or a gradient it fails.
.stat-label { color: #94a3b8; }                          // 2.6:1 on white
.helper { color: rgba(var(--v-theme-on-surface), 0.5); } // 3.3:1 on #F1F5F9
.box { background: rgba(var(--v-theme-surface-variant), 0.26); } // surface-variant is #424242: a mid-grey box
// theme: success '#15803D' as text on its own tonal tint: 4.1-4.3:1
```

**Correct Pattern (✅):**
```scss
.stat-label { color: #475569; }                          // slate 600 on white and on light tints
.helper { color: rgba(var(--v-theme-on-surface), 0.7); }
.box { background: rgba(var(--v-theme-on-surface), 0.05); }
// theme: success '#166534', warning '#9A3412', secondary '#92400E', error '#B91C1C' (5:1+ on their own tint)
```

**Rule:** Measure text against the background it actually sits on: tonal underlays, translucent boxes and every stop of a gradient. Secondary text uses slate 500 `#64748B` on white and slate 600 `#475569` on tints, or on-surface at 0.7 or more. Never use `#94A3B8`, or 0.5 opacity or less, on a light surface. Run `node scripts/testing/contrast-scan.mjs` against the local stack after colour changes.

**Detection:**
```bash
git grep -nE "color: *#94a3b8|color: *rgba\(var\(--v-theme-on-surface\), *0\.[0-5]\)|rgba\(var\(--v-theme-surface-variant\)" -- 'src/*.vue' 'src/*.scss'
```

### CP-164: Every Control Has an Accessible Name at Every Breakpoint, Including Vuetify Defaults

| Field | Value |
|-------|-------|
| **Added** | 2026-11-28 |
| **Source Bug** | Issue #303 (UI round 2, Item 27): at 390px the Registrations select-all checkbox had no name. Below `mobile-breakpoint`, `v-data-table` renders its own mobile header with an unnamed checkbox and ignores the `header.data-table-select` slot. Row expand chevrons (`show-expand`), an unlabelled `v-slider` and icon-only toggle buttons whose text is hidden on phones (`hidden-sm-and-down`) were unnamed too. Categories had no `h1`. |
| **Severity** | Medium (screen-reader users cannot tell what the control does) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```vue
<!-- Named on desktop only: the mobile header has no slot and draws its own select-all box. -->
<v-data-table show-select show-expand mobile-breakpoint="sm">
  <template #[`header.data-table-select`]="{ allSelected, selectAll }">
    <v-checkbox-btn :model-value="allSelected" aria-label="Select all" @update:model-value="selectAll" />
  </template>
</v-data-table>
<v-btn value="command" prepend-icon="mdi-view-dashboard-variant"><span class="hidden-sm-and-down">Command Center</span></v-btn>
<v-slider v-model="minimumMatches" hide-details />
```

**Correct Pattern (✅):**
```vue
<v-data-table show-select show-expand mobile-breakpoint="sm" :hide-default-header="xs">
  <template #[`header.data-table-select`]="{ allSelected, someSelected, selectAll }">
    <v-checkbox-btn :model-value="allSelected" :indeterminate="someSelected && !allSelected" aria-label="Select all registrations" @update:model-value="selectAll" />
  </template>
  <template v-if="xs" #thead="{ allSelected, someSelected, selectAll }">
    <thead><tr><th colspan="6">
      <v-checkbox-btn :model-value="allSelected" :indeterminate="someSelected && !allSelected" aria-label="Select all registrations" @update:model-value="selectAll" />
    </th></tr></thead>
  </template>
  <template #[`item.data-table-expand`]="{ item, internalItem, isExpanded, props: expandProps }">
    <v-btn v-bind="expandProps" :aria-label="`Details for ${item.name}`" :aria-expanded="isExpanded(internalItem)" />
  </template>
</v-data-table>
<v-btn value="command" prepend-icon="mdi-view-dashboard-variant" aria-label="Command Center view" :aria-pressed="viewMode === 'command'">
  <span class="hidden-sm-and-down">Command Center</span>
</v-btn>
<v-slider v-model="minimumMatches" aria-label="Minimum matches" hide-details />
```

**Rule:** Check names at phone and desktop widths, because Vuetify swaps in different markup below `mobile-breakpoint`. Give every `show-expand` table an `item.data-table-expand` slot with a name. A control whose text is hidden at some breakpoint gets an `aria-label` that contains the visible text. Each page has exactly one `h1`. `node scripts/testing/contrast-scan.mjs` reports unnamed controls (from Chromium's accessibility tree) and pages without exactly one `h1`.

**Detection:**
```bash
# Tables that show expand chevrons without naming them
for f in $(git grep -l "show-expand" -- 'src/*.vue'); do grep -q "item.data-table-expand" "$f" || echo "unnamed expand: $f"; done
# Toggle/icon buttons whose only text is hidden on phones (check each has an aria-label)
git grep -n -B4 'class="hidden-sm-and-down"' -- 'src/*.vue' | grep "<v-btn"
```

---

### CP-165: A Migration Re-Proves Every Ownership Link It Copies From a System Whose Writes Were Not Trusted

| Field | Value |
|-------|-------|
| **Added** | 2026-11-28 |
| **Source Bug** | Security re-check M1 (issues #111, #134): legacy Firestore rules let any signed-in user create `players/{id}` with any `email`, their own `userId` and `isVerified: true`. The ETL copied `userId`, `isVerified` and the `UserPlayerLink` as they were, and the duplicate-email merge preferred the doc that had a `userId`. A forged doc would have carried a victim's email claim and player link into AWS. |
| **Severity** | High (account takeover of a player identity through migrated data) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
// Trusts a field that any legacy client could write.
const userId = isValidId(data.userId) ? data.userId : undefined;
const record = { userId: userId ?? null, isVerified: data.isVerified === true };
group.sort((a, b) => Number(Boolean(b.userId)) - Number(Boolean(a.userId)));
```

**Correct Pattern (✅):**
```typescript
// Keep the link only when the identity provider proves the user owns the player's email.
const link = trustedLink(legacyUserId, normalizedEmail, accounts); // verified account email, or a Google identity
if (legacyUserId && link.reason) untrustedLinks(state).push({ playerId: id, userId: legacyUserId, reason: link.reason });
const record = { userId: link.userId ?? null, isVerified: data.isVerified === true && link.userId !== undefined };
```

**Rule:** In `services/migrate`, a field that grants access (a user link, a role, a membership, a verified flag) is copied only when a source the legacy client could not write confirms it: Firebase Auth, the owner-approved list, or server-only data. Otherwise import the record without the grant and list it in the report. Tie-breaks between duplicates must not prefer an unproven grant. Each such rule has a test with a forged document.

**Detection:**
```bash
# Access-granting legacy fields read straight from document data in the ETL (review each hit)
git grep -nE "data\.(userId|isVerified|role|organizerIds|adminIds)\b" -- services/migrate/src/transform
```

---

### CP-166: Compare Cognito federated username prefixes without case; do not bake one sign-in redirect origin

| Field | Value |
|-------|-------|
| **Added** | 2026-11-28 |
| **Source Bug** | Prod cutover: the first Google sign-in made a duplicate empty account and returned to the wrong site. The user pool has case-insensitive usernames, so Cognito sent `google_<id>` and the Pre Sign-up trigger compared the prefix to `Google` exactly. The SPA build also carried `VITE_COGNITO_REDIRECT_URI` for the apex domain while the app was still served from the CloudFront name. |
| **Severity** | High (migrated users lose their account link; sign-in cannot complete) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
if (providerName !== 'Google') return 'not_external';
```
```hcl
VITE_COGNITO_REDIRECT_URI = "${local.app_url}/login" # one origin for every host the SPA is served from
```

**Correct Pattern (✅):**
```typescript
if (providerName.toLowerCase() !== GOOGLE_PROVIDER.toLowerCase()) return 'not_external';
await identity.linkProvider({ destinationUsername, providerName: GOOGLE_PROVIDER, providerUserId });
```
The SPA leaves the redirect URI unset, so it returns to `<current origin>/login`. Every served origin is listed in the app client's callback URLs.

**Rule:** Treat the `<Provider>_<id>` username of a federated Cognito user as case-insensitive, and pass the provider's configured name to the link call. The OAuth redirect returns to the origin that started the sign-in, because the PKCE verifier lives in that origin's session storage.

**Detection:**
```bash
git grep -nE "providerName (!==|===) |startsWith\(.Google_" -- services
git grep -n "VITE_COGNITO_REDIRECT_URI" -- infra .github
```

---

### CP-167: A CORS Preflight Is Answered Per Requested Method, Never With `Allow-Headers: *`

| Field | Value |
|-------|-------|
| **Added** | 2026-11-29 |
| **Source Bug** | Security review of #231 before merge: the CloudFront function answered every `OPTIONS /v1/public/*` with `Access-Control-Allow-Methods: GET, HEAD, OPTIONS` and `Access-Control-Allow-Headers: *`. POST is a CORS-safelisted method, so a browser does not check it against `Allow-Methods`; with `Content-Type` allowed, any site could make a visitor's browser send JSON to the public write routes from the visitor's address |
| **Severity** | High (cross-site blind writes; per-IP limits and PIN failure counters sidestepped) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```javascript
if (request.method === 'OPTIONS' && request.uri.indexOf('/v1/public/') === 0) {
  return { statusCode: 204, headers: {
    'access-control-allow-methods': { value: 'GET, HEAD, OPTIONS' },   // not enforced for POST
    'access-control-allow-headers': { value: '*' } } };                // lets Content-Type: application/json through
}
```

**Correct Pattern (✅):**
```javascript
var asked = request.headers['access-control-request-method'];
var read = asked && (asked.value === 'GET' || asked.value === 'HEAD');
if (request.method === 'OPTIONS' && read && request.uri.indexOf('/v1/public/') === 0) {
  return { statusCode: 204, headers: {
    'access-control-allow-methods': { value: 'GET, HEAD, OPTIONS' },
    'access-control-allow-headers': { value: 'accept, accept-language, cache-control, if-none-match' } } };
}
// every other OPTIONS goes to the API, which has no OPTIONS route: the preflight fails
```

**Rule:** `Access-Control-Allow-Methods` does not stop GET, HEAD or POST. What stops a cross-site JSON POST is a failed preflight, so answer a preflight only when `Access-Control-Request-Method` is a read, and list allowed request headers explicitly without `Content-Type`. Keep the API rejecting non-JSON bodies, so a write can never be a "simple" request.

**Detection:**
```bash
git grep -nE "access-control-allow-headers'?: \{ value: '\*'" -- infra scripts services
# a hit is acceptable only on a behavior whose allowed methods are GET, HEAD, OPTIONS (the S3 read models)
```

---

### CP-168: A Schedule Run Plans Around Every Planned Match of the Tournament, Not Only Its Own Scope

| Field | Value |
|-------|-------|
| **Added** | 2026-11-29 |
| **Source Bug** | Slice 0 review: `generateSchedule` loaded only the requested categories, so a second category was planned onto courts the first one's published matches already held (12 matches at once on 6 courts). Regeneration also rewrote locked and published slots, and a match pushed past a locked one kept its virtual court busy while it waited |
| **Severity** | High (double-booked courts and players on a published schedule) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
const candidates = await loadCandidates(ctx, tournamentId, categoryId, levelIds); // only this scope
const plan = scheduleTimes(computeEpochs(candidates.map(toSchedulable)), { concurrency: courts.length });
```

**Correct Pattern (✅):**
```typescript
const obstacles = (await listMatchStates(ctx, tournamentId, {})).filter(
  (ms) => !replanned.has(ms.apiMatchId) && typeof ms.plannedStartAt === 'string' && !ms.bye && !isFinal(ms.status),
);
schedulable.push(...obstacles.map((ms) => ({ id: ms.apiMatchId, playerIds: playersOf(ms), lockedTime: true, plannedStartAt: new Date(ms.plannedStartAt) })));
```
Published matches stay fixed unless the request sets `includePublished`; locked ones stay fixed while `respectLockedTimes` is true.

**Rule:** Courts and people are tournament-wide. Every planned match outside the set being re-planned is a fixed obstacle for capacity and rest, with registrations resolved to players (`playerIds`). The client never chains scopes by end time to avoid overlaps: the server owns that.

**Detection:**
```bash
git grep -n "scheduleTimes(" -- services packages/domain/src   # each caller must pass the tournament's other planned matches as lockedTime entries
git grep -n "nextStart" -- src/scheduling                       # client-side chaining is gone
```

---

### CP-169: Every Path That Puts a Match on a Court or a Time Runs the Server's Checks

| Field | Value |
|-------|-------|
| **Added** | 2026-11-29 |
| **Source Bug** | Slice 0: `startMatch` with a court skipped the assignment blockers that `assignMatchCourt` ran, and `PATCH /matches/{m}/schedule` accepted any time (a player in two matches, no rest, more matches than courts). The move check also measured capacity over the whole slot instead of at each instant |
| **Severity** | High (bypass of the court and player guards through a second route) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
if (request.courtId && !ms.courtId) claimCourt(tx, tournamentId, request.courtId, ms, now); // no blockers
if (overlapping.length >= usableCourts) conflict('COURT_CAPACITY');                          // back-to-back counts as overlap
```

**Correct Pattern (✅):**
```typescript
await assertCourtAllowed(ctx, tournamentId, ms, court, false);   // same gate as assignment; force only via assign
const peak = Math.max(...instants.map((t) => 1 + spans.filter((o) => o.start <= t && t < o.end).length));
if (peak > usable) conflict('COURT_CAPACITY');
```
`force` on a schedule move lifts REST_TIME only (PLAYER_REST on the venue-day ledger since spec 03), never PLAYER_OVERLAP or a court clash, for organizer-level callers, and the audit records the overridden codes.

**Rule:** One shared gate per invariant, called from every route that can break it. Capacity is the most matches live at one instant (an end equal to a start does not overlap), and a moved match keeps its own planned length.

**Detection:**
```bash
git grep -n "claimCourt(" -- services/api/src | grep -v "courts.ts"   # every caller must sit after assertCourtAllowed
git grep -n "overlapping.length >=" -- services/api/src
```

---

### CP-170: Public Read Models Decide From What the Store Holds; Generations Come From a Counter

| Field | Value |
|-------|-------|
| **Added** | 2026-11-29 |
| **Source Bug** | Slice 0 review: two projector consumers could write the same S3 object out of order, and an instance skipped a key whose content matched its own last write, so another instance's (or a stale build's) object stayed. A wall-clock generation then forced every file to be rewritten on every rebuild (write volume). Without `s3:ListBucket`, `HeadObject` on a new key answers 403, not 404, so the first write of every new file failed |
| **Severity** | High (public schedule shows stale or wrong data; new files never written) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
if (this.lastWritten.get(key) === hash) continue;                       // per-instance memo, not what S3 holds
const head = await s3.send(new HeadObjectCommand(...)).catch(() => null); // any error treated as absent
```

**Correct Pattern (✅):**
```typescript
// Per tournament: ADD 1 on PROJGEN#<t> (ReturnValues UPDATED_NEW) before the consistent source reads.
const generation = await this.nextGeneration(tournamentId);
await store.put({ key, body, generation, hash });        // one HEAD: 404 only is absent; 'stale' if stored generation is
                                                         // newer, 'unchanged' if stored hash matches; else PutObject with
                                                         // IfMatch / IfNoneMatch '*', retry on 412/409
// After writing: counter moved past this pass and something was written -> run again (max 3 passes).
```
```hcl
{ sid = "PublicReadModelsList", actions = ["s3:ListBucket"], resources = [module.public_bucket.arn] }
```

**Rule:** Decide from what the store holds, never from what this instance remembers. Generations come from a counter, not a clock, and order only within a scope: tournament files use `T#<t>` and its counter, org files (`public/o/*`, written by every tournament of the org) use `ORG#<o>` and `PROJGEN#ORG#<o>`; a different or missing stored scope is overwritten. Every object carries generation, scope and content hash in metadata, unchanged content costs one HEAD and no PUT, and only a 404 means absent.

**Detection:**
```bash
git grep -n "lastWritten\|getTime()" -- services/projector/src/projector.ts   # no memo, no clock generation
git grep -n "HeadObjectCommand" -- services/projector/src   # its catch must rethrow everything but 404
```

---

### CP-171: Tests That Depend on Same-Millisecond Ordering Step the Clock

| Field | Value |
|-------|-------|
| **Added** | 2026-11-29 |
| **Source Bug** | `bulk-journal-recovery.test.ts` failed at random: pool standings break ties by `registeredAt`, then id, and ids are ULIDs. Registrations made in the same millisecond took a random order, so the expected roster order was not stable |
| **Severity** | Low (flaky CI) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
for (const name of roster) await register(h, owner, t, categoryId, await createPlayer(h, owner, t, name));
```

**Correct Pattern (✅):**
```typescript
for (const name of roster) {
  h.clock.advance(0.002);
  const playerId = await createPlayer(h, owner, t, name);
  h.clock.advance(0.002);
  await register(h, owner, t, categoryId, playerId);
}
```

**Rule:** When the code under test orders by a timestamp or a ULID, the fixture gives each record its own instant instead of relying on the random part of the id.

**Detection:**
```bash
git grep -n "registeredAt" -- services/api/src/matches/standings.ts   # tie-break sources
git grep -L "clock.advance" -- services/api/test/*recovery*.test.ts
```

---

### CP-172: datetime-local Inputs Show and Save Local Time Through One Helper

| Field | Value |
|-------|-------|
| **Added** | 2026-11-30 |
| **Source Bug** | The Edit Schedule dialog pre-filled its `datetime-local` input with `toISOString().slice(0, 16)` (UTC) and saved `new Date(value)` (read as local), so opening and saving a match without changes moved it by the viewer's UTC offset |
| **Severity** | High (silently moves planned matches) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
scheduledTime.value = new Date(plannedStartAt).toISOString().slice(0, 16); // shows UTC
const plannedStart = new Date(scheduledTime.value);                         // reads back as local
```

**Correct Pattern (✅):**
```typescript
import { toDateTimeLocalValue } from '@/utils/dateTime';
scheduledTime.value = toDateTimeLocalValue(plannedStartAt); // viewer's zone, same as every other date in the app
const plannedStart = new Date(scheduledTime.value);         // the same instant
```

**Rule:** Every `<input type="datetime-local">` value is built with `toDateTimeLocalValue`; never slice an ISO string and never hand-roll the `getTimezoneOffset` shift.

**Detection:**
```bash
git grep -n "toISOString().slice(0, 16)\|getTimezoneOffset" -- src
```

### CP-173: Floor Overlaps Are Never Overridable; Every Court and Person Release Goes Through Floor.release

| Field | Value |
|-------|-------|
| **Added** | 2026-11-30 |
| **Source Bug** | On staging, "Assign Anyway (Admin)" put a player who was already on another court on a second court: `PLAYER_BUSY` was a soft blocker that `force` lifted, and busy players were derived from registrations, so a person in two divisions (or two tournaments of one org) was not seen at all. Courts were also freed by several hand-written `REMOVE currentMatch` updates spread over completion, reset, unassign and bracket rebuilds |
| **Severity** | Critical (double-booked people and courts on the floor) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
if (busyParticipants(...).length > 0) blockers.push({ code: 'PLAYER_BUSY', soft: true }); // force lifts it
tx.update(keys.court(t, courtId), 'REMOVE currentMatch SET #status = :available');       // ad hoc release
```

**Correct Pattern (✅):**
```typescript
const floor = await Floor.load(ctx, tournament, { matches: [ms], courtIds: [courtId], place: [ms.apiMatchId] });
floor.assign(ms.apiMatchId, courtId, override); // domain rules keyed on the person; overlaps are hard
floor.write(tx, new Set([ms.apiMatchId]));       // court, ORG#o/CLAIM#p and attendance conditions
// releasing: floor.release(matchId, { finish, promote }) or releaseHeld(ctx, t, session, matches)
```

**Rule:** Person and court overlap are decided by the domain floor rules on person claims (`ORG#o / CLAIM#p`) and are never overridable, admin `force` included; only rest and attendance take an override, with a reason. No module but `services/api/src/matches/floor.ts` writes a court's `currentMatch`/`onDeck` or a person claim.

**Detection:**
```bash
npx vitest run services/api/test/floor-release-paths.test.ts
git grep -n "REMOVE currentMatch\|REMOVE onDeck\|keys.personClaim(" -- services/api/src ':!services/api/src/matches/floor.ts' ':!services/api/src/data/keys.ts'
```

### CP-174: Every Way Onto the Floor Claims the People; Every Way Off It Releases Them

| Field | Value |
|-------|-------|
| **Added** | 2026-11-30 |
| **Source Bug** | Slice 2a review: starting a match without a court took no person claims, so a player could start two matches at once; a winner-flip correction left the downstream match on its court with the wrong players' claims; the finish stamp replaced the claim instead of merging, so rest was lost; and the stale-claim repair judged claims against the match states read before the claim repair rewrote them, freeing the claims it had just created |
| **Severity** | High (people on two courts, rest skipped, repair that undoes itself) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
if (!courtId) return startWithoutFloor(ms);                          // courtless start: no claims, no blockers
persons[p] = { lastFinishedAt: now };                                 // drops matchId and the rest of the claim
const stale = claims.filter((c) => !(states.get(c.matchId)?.personIds ?? []).includes(c.personId)); // stale snapshot
```

**Correct Pattern (✅):**
```typescript
courtId ? floor.start(id, courtId, override) : floor.startCourtless(id, override); // both claim and run blockers
persons[p] = { ...persons[p], lastFinishedAt: now, lastMatchId: matchId };
const peopleOf = (ms) => participantsOf(ms).flatMap((r) => personsByRegistration.get(r) ?? []); // derive, not cache
```

**Rule:** A command that puts a match on the floor (assign, call, start with or without a court) claims its people through `Floor`; a command that changes who plays a placed match (correction, roster swap) releases it or is refused (`ENTRY_ON_FLOOR`). Updates to a claim merge into the read claim. A repair step that follows another write derives what it needs from inputs the earlier step does not rewrite.

**Detection:**
```bash
npx vitest run services/api/test/floor-2a-edges.test.ts services/api/test/floor-2a.test.ts services/api/test/floor-release-paths.test.ts
```

---

### CP-175: A secondary line must not repeat a line already on the row

| Field | Value |
|-------|-------|
| **Category** | UI |
| **Added** | 2026-12-01 |
| **Source Bug** | #303 phone pass: on Players, a platform admin saw "Summit Smash Badminton Club" twice under a shared name. The tell-apart line fell back to the club when the player had no email, and the club line below it showed the same club. |
| **Severity** | Low (noise, longer rows on phones) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```vue
<div v-if="isSharedName(player)">{{ tellApart(player) }}</div>   <!-- email || club || phone -->
<div v-if="isSuperAdmin && clubOf(player.id)">{{ clubOf(player.id) }}</div>
```

**Correct Pattern (✅):**
```typescript
const tellApartLine = (p) => {
  const line = tellApart(p);
  return authStore.isSuperAdmin && line === clubOf(p.id) ? '' : line; // the club line already says it
};
```

**Rule:** When a row shows a fallback line next to other optional lines, drop the fallback when it would equal a line that is already shown.

**Detection:**
```bash
npx vitest run tests/unit/PlayersListView.test.ts
```

### CP-192: A list screen shows loading, not zero, until its first fetch ends

| Field | Value |
|-------|-------|
| **Category** | UI |
| **Added** | 2026-12-02 |
| **Source Bug** | Registrations: the count chips read 0 and the table was empty for a moment after load. The view awaited the tournament first, and the store's `loading` flag was still false in that window. |
| **Severity** | Low (staff briefly read "0 registrations") |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
onMounted(async () => {
  await tournamentStore.fetchTournament(id);
  registrationStore.subscribeRegistrations(id); // fire and forget; loading is false until this starts
});
// <CountChipStrip :items="statusChips" />  shows 0s
```

**Correct Pattern (✅):**
```typescript
const listLoaded = ref(false);
const listLoading = computed(() => !listLoaded.value || registrationStore.loading);
onMounted(async () => {
  try {
    await tournamentStore.fetchTournament(id);
    await registrationStore.fetchRegistrations(id);
  } finally {
    listLoaded.value = true;
  }
});
// <CountChipStrip :items="statusChips" :loading="listLoading" />  and  <v-data-table :loading="listLoading">
```

**Rule:** Counts and tables render a loading state from mount until the first load of the visit ends. A store flag that only turns on when the fetch starts is not enough.

**Detection:**
```bash
npx vitest run tests/unit/RegistrationManagementView.test.ts tests/unit/sharedPatterns.test.ts
```

### CP-193: A Guard Read Names the Refusal; the Write Holds the Condition

| Field | Value |
|-------|-------|
| **Added** | 2026-12-01 |
| **Source Bug** | Spec 05 5a-2c: `assertFixtureOpen` read the league session before assign, call and start, but the floor write did not condition on it, so a close landing between the read and the write let a fixture start in a closed session; and an unlocked (open) session passed the guard, so a fixture could be called with pairs the re-lock was about to change |
| **Severity** | High (a closed session with a fixture in progress; stale pairs on court) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
await assertFixtureOpen(ctx, t, matchId);    // read: session not closed
const floor = await Floor.load(ctx, tournament, { matches: [ms], place: [id] });
floor.start(id, courtId); floor.write(tx);   // nothing in tx about the session
```

**Correct Pattern (✅):**
```typescript
await assertFixtureOpen(ctx, t, matchId);    // read: names SESSION_CLOSED / LINEUP_NOT_LOCKED
const floor = await Floor.load(ctx, tournament, { matches: [ms], place: [id] }); // league: collects the fixture's session
floor.write(tx, skip);                       // adds ConditionCheck LEAGUE_SESSION #state = locked; a lost race retries and the read refuses
```

**Rule:** A precondition another command can change must be a condition in the same transaction; the read before it only picks the error message. When the same transaction already updates that item (completion's session counter), leave the ConditionCheck out (`guardSession: false`), since DynamoDB refuses two operations on one item.

**Detection:**
```bash
RACE_RUNS=10 npx vitest run services/api/test/league-races.test.ts
```

---

### CP-194: A link to "this org's page" names the org in the URL

| Field | Value |
|-------|-------|
| **Added** | 2026-12-02 |
| **Source Bug** | Staging: Super admin > All Organizations > Profile loaded the clicked org into the store, then pushed `/org/profile`; the view picked `currentUser.activeOrgId` first, so every row opened Lakeside |
| **Severity** | Medium (wrong org's profile shown and editable) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
await orgStore.fetchOrgById(org.id);   // side effect the next view may ignore
router.push('/org/profile');           // view resolves activeOrgId ?? currentOrg
```

**Correct Pattern (✅):**
```typescript
router.push({ path: '/org/profile', query: { orgId: org.id } });
// view: const viewingOrgId = ref(typeof route.query.orgId === 'string' ? route.query.orgId : null);
```

**Rule:** When a screen opens another screen for a chosen entity, the URL carries the entity id. Store state set before `router.push` is not a parameter.

**Detection:**
```bash
grep -rn "fetchOrgById" -A2 src/features | grep "router.push('/org"
```

---

### CP-196: A Global Read Model Rebuilds When Any Source It Reads Changes
### CP-195: A "create or find" step reconciles what changed since the first create

| Field | Value |
|-------|-------|
| **Added** | 2026-12-02 |
| **Source Bug** | Rehearsal B step 3.4: after a re-lock reordered the lineup, publishing again kept the old pairs on the unstarted fixtures, because `ensureRegistration` treated "already there" as done. /hunt: the publish read the session once and no write held that read, so a close or unlock in between still planned the fixtures |
| **Severity** | High (wrong pairs play and count; fixtures planned into a closed session) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
try { await repo.create(record); }
catch (err) { if (!(await repo.get(id))) throw err; } // found: assumed equal to what we wanted
```

**Correct Pattern (✅):**
```typescript
// found but different: rewrite it, conditioned on the match not having changed (and not started), and on the
// session read (state = locked AND lockedAt) — every write of the command holds that read (CP-193)
if (!samePlayers(existing, wanted)) rewriteSides(tx, existing, wanted, match, session);
```

**Rule:** An idempotent create compares what it finds with what it would create now. Where the inputs can change between runs (a re-lock), it updates the found item under a condition, or refuses by name.

**Detection:**
```bash
RACE_RUNS=10 npx vitest run services/api/test/league-publish-races.test.ts services/api/test/league-publish.test.ts
```

---

### CP-197: Counts on a screen come from the same source as the cards they summarize

| Field | Value |
|-------|-------|
| **Added** | 2026-12-02 |
| **Source Bug** | Staging QA-05: Match Control's court cards read the court board while the Free / In Use chips, the assign picker and auto-assign read the court store, which lagged after a score (cards FREE, chips "0 Free / 2 In Use"). QA-10: progress counted cancelled reset finals and bye placeholders as unfinished (30/33) while the completion dialog called all 33 finished |
| **Severity** | High (staff cannot tell which court is free; a finished event looks unfinished) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
const free = courts.value.filter((c) => c.status === 'available'); // the cards use the board
const percent = done / matches.value.length;                        // cancelled matches stay in the total
```

**Correct Pattern (✅):**
```typescript
const { free, inUse } = floorCourts(boardCourts.value); // the board the cards render
const { done, total, percent } = matchProgress(matches.value); // cancelled leaves the total
```

**Rule:** A summary number derives from the exact list or rule its detail view uses. Use the shared helper; never re-filter a second store.

**Detection:**
```bash
grep -rn "status === 'available')" src/features/tournaments/views/MatchControlView.vue
grep -rn "matches.value.length" src/features/tournaments/views/MatchControlView.vue src/features/tournaments/views/TournamentDashboardView.vue
```

---

### CP-198: A people count dedupes by player, not by entry

| Field | Value |
|-------|-------|
| **Added** | 2026-12-02 |
| **Source Bug** | Staging QA-06: front desk counted entries as people, so a player in singles and doubles showed twice in the counters and twice in bulk check-in, and bulk sent their registration twice |
| **Severity** | Medium (the desk misreads how many people are in the building) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
const checkedIn = entries.value.filter((e) => e.status === 'checked_in').length; // one person, two entries
```

**Correct Pattern (✅):**
```typescript
// group entries by playerId first; a person is checked in if any entry is, no-show only if all are
const checkedIn = people.value.filter((p) => p.status === 'checked_in').length;
await bulkCheckIn([...new Set(registrationIds)]);
```

**Rule:** Any count or list labelled people, players or attendees groups entries by player id. Bulk commands dedupe ids before sending.

**Detection:**
```bash
grep -n "entries.value.filter\|new Set(registrationIds)" src/features/checkin/composables/useFrontDeskCheckInWorkflow.ts
```

---

### CP-199: A multi-part create saves its parts once each and a retry resumes

| Field | Value |
|-------|-------|
| **Added** | 2026-12-02 |
| **Source Bug** | Staging QA-01: the create wizard fired category and court writes in parallel, unlocked the button on a 15 s timer, and a retry created a second tournament with duplicate parts |
| **Severity** | High (duplicate tournaments and divisions) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
await Promise.all(categories.map((c) => createCategory(id, c))); // a retry re-creates everything
```

**Correct Pattern (✅):**
```typescript
const id = draftTournamentId.value ?? (draftTournamentId.value = await createTournament(input));
for (const c of categories) await saveOnce(`category:${c.name}`, () => createCategory(id, c));
```

**Rule:** A wizard that writes several resources keeps the parent id and a set of saved part keys, writes parts one at a time, and never re-enables submit while a write is in flight.

**Detection:**
```bash
grep -n "Promise.all\|saveOnce\|draftTournamentId" src/features/tournaments/views/TournamentCreateView.vue
```

---

### CP-200: One person, one live entry per category, checked on every create path

| Field | Value |
|-------|-------|
| **Added** | 2026-12-02 |
| **Source Bug** | Staging QA-03: organizer create had no duplicate check and the import checked only the main player, so a player could hold two live entries in one category, once as a partner |
| **Severity** | High (a player drawn twice in one bracket) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
registrations.some((r) => [r.playerId, r.partnerPlayerId].includes(playerId)); // partner never checked
```

**Correct Pattern (✅):**
```typescript
const people = new Set([playerId, partnerPlayerId].filter(Boolean));
const taken = live.find((r) => [r.playerId, r.partnerPlayerId].some((p) => p && people.has(p)));
if (taken) throw errors.conflict('PLAYER_ALREADY_ENTERED', '...');
```

**Rule:** Every path that creates a registration (organizer create, import, self-registration) checks both the player and the partner against live (not withdrawn or rejected) entries of the category.

**Detection:**
```bash
grep -rn "PLAYER_ALREADY_ENTERED\|includes(playerId)" services/api/src
```

---

### CP-201: A primary button does the step its label names

| Field | Value |
|-------|-------|
| **Added** | 2026-12-02 |
| **Source Bug** | Staging QA-08: "Setup & Generate Pools" only opened Edit Category, so saving returned to the same step; QA-13: the global qualifier count went to one with the draw silently disabled; QA-14: pool completion read "all matches complete" |
| **Severity** | Medium (organizers stall at a step that looks done) |
| **Status** | ✅ Active |

**Rule:** A primary action label names exactly what the click does. When the next step is available, the primary button performs it. A control never offers a value that disables the action without saying why, and stage completion copy names the stage.

**Detection:**
```bash
grep -rn "Setup & Generate\|all matches complete" src
```

---

### CP-202: A doubles entry is named by both players, never by stored surnames

| Field | Value |
|-------|-------|
| **Added** | 2026-12-02 |
| **Source Bug** | Staging QA-07: the client CSV import saved teamName as "Last / PartnerLast" and the resolver named only the first player of a doubles entry, so different pairs read alike in Match Control and court calls |
| **Severity** | Medium (wrong pair called to court) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```typescript
teamName: `${row.lastName} / ${row.partnerLastName}`, // invented name hides the full names
registrationName(reg, nameOf, { fallback });            // doubles without a team name shows one player
```

**Correct Pattern (✅):**
```typescript
registrationName(reg, nameOf, { fallback, pair: true }); // "Asha Rao / Lin Wei", as the server names it
```

**Rule:** Store a team name only when a person typed one. A doubles entry without a team name shows both players' full names.

**Detection:**
```bash
grep -rn 'lastName} / ' src
grep -n "pair: true" src/composables/useParticipantResolver.ts
```

---

### CP-203: Brand SVGs do not follow the device colour scheme while the app is light only

| Field | Value |
|-------|-------|
| **Added** | 2026-12-02 |
| **Source Bug** | Staging walk of Match Control: the logo lockup carried a `prefers-color-scheme: dark` rule, so on a device in dark mode it turned near white on the white sidebar and app bar |
| **Severity** | Low (logo unreadable for dark-mode devices) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```xml
<style>
  .text { fill: #111318; }
  @media (prefers-color-scheme: dark) { .text { fill: #F2F3F5; } }
</style>
```

**Correct Pattern (✅):**
```xml
<style>.text { fill: #111318; }</style>
<!-- dark surfaces use the separate white asset (courtmaster-mark-white.svg) -->
```

**Rule:** An SVG loaded as an image follows the device, not the page. Pick the asset for the surface it sits on; do not let it switch by itself.

**Detection:**
```bash
grep -rln "prefers-color-scheme" src/assets
```

---

### CP-204: The app shell shows the brand once

| Field | Value |
|-------|-------|
| **Added** | 2026-12-02 |
| **Source Bug** | RamC's review of the desktop screenshots: the logo sat in the side navigation and again in the app bar next to it. Phones showed it once because the drawer is closed there |
| **Severity** | Low (visual duplication on every signed-in desktop and tablet screen) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```vue
<AppNavigation v-if="showNavigation" />   <!-- carries the logo -->
<v-app-bar><BrandLogo variant="lockup" /></v-app-bar>   <!-- always on, so two logos side by side -->
```

**Correct Pattern (✅):**
```vue
<AppNavigation v-if="showNavigation" />
<v-app-bar><router-link v-if="showAppBarLogo"><BrandLogo variant="lockup" /></router-link></v-app-bar>
<!-- showAppBarLogo = !showNavigation || isSmallScreen -->
```

**Rule:** One shell region owns the brand at a time. When the side navigation is on screen it owns the logo; the app bar shows it only when there is no side navigation (signed out, scoring pad) or the drawer is closed by default (phone).

**Detection:**
```bash
grep -n "BrandLogo" src/components/layout/AppLayout.vue src/components/navigation/AppNavigation.vue
```

---

### CP-205: An idempotent "already exists" path must not trust a half-visible commit

| Field | Value |
|-------|-------|
| **Added** | 2026-12-02 |
| **Source Bug** | Slice 7d staging dry run r6, Rehearsal B race 3: 1 of 50 concurrent fixture publishes returned 500 FIXTURE_NOT_CREATED. The loser's scope Query saw the winner's stage record but not its match records yet |
| **Severity** | Medium (a 5xx on a normal race between two organizers publishing the same session) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```ts
const existing = session.store.records('stage').find((s) => s.name === input.name);
if (existing) return matchOfStage(String(existing.id)) as string; // undefined on a torn read
```

**Correct Pattern (✅):**
```ts
if (existing) {
  const found = matchOfStage(String(existing.id));
  if (!found) throw new TransactionConflictError(-1, ['fixture stage read before its match']); // withScopeRetry reloads
  return found;
}
```

**Rule:** A DynamoDB Query, even strongly consistent, is isolated per item, not per transaction. When an "already exists" branch reads related records from one Query, a missing companion record means a concurrent commit is half visible: retry the load instead of returning or casting a partial result.

**Detection:**
```bash
grep -rn "as string;" services/api/src/matches/bracket-service.ts
```

---

### CP-206: A live match ends at its estimate, not at a stale planned slot

| Field | Value |
|-------|-------|
| **Added** | 2026-12-05 |
| **Source Bug** | `e6-schedule-queue` T-09 went red at 15:45Z on 2026-12-05. A semi-final that started after its planned end kept its old ledger slot, so a re-run planned the final at the stale slot end plus rest, while the semi was still on court |
| **Severity** | High (players lose their rest and a court can be double-booked when a match runs late) |
| **Status** | ✅ Active |

**Anti-Pattern (❌):**
```ts
// Only a live match without a slot gets an estimate; a slotted one keeps its planned end, even when it started late.
if (ms.status !== 'in_progress' || ledger.slots[ms.apiMatchId]) continue;
```

**Correct Pattern (✅):**
```ts
liveEnds.set(ms.apiMatchId, new Date(Math.max(now, startedAt + duration * 60_000)));
// ...and the planner obstacle of a live match is stretched to that estimate when it is later than the slot end.
```

**Rule:** A match on court ends no earlier than now and no earlier than its start plus the match length. Apply that to its planner obstacle, not only to unslotted feeders, so the court, its players and the rest before the winner's next match all hold. Dated tests that compare a plan with "now" pin `h.clock` and restore it.

**Detection:**
```bash
grep -n "ledger.slots\[ms.apiMatchId\]) continue" services/api/src/schedule/generate.ts
```

---
