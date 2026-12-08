---
name: coding-patterns
description: CourtMastr coding patterns. Use before planning or writing code under src/, and after fixing any bug (post-fix protocol, CP-NNN entries, composables, participant resolution, match navigation).
---

# Coding Patterns

**Location:** `docs/coding-patterns/CODING_PATTERNS.md`

This is a **living document** of anti-patterns and correct patterns learned from bug fixes. All agents MUST:

1. **Read BEFORE PLANNING** — Before creating any implementation plan, scan relevant pattern categories. Patterns contain detection commands and known pitfalls that will change your approach.
2. **Apply during coding** — Follow the correct patterns and avoid documented anti-patterns.
3. **Update after fixing bugs** — Run `/capture-pattern` workflow (see `.agent/workflows/capture-pattern.md`).

### Post-Fix Protocol (Mandatory)

After fixing **any** bug, before closing the task:

1. Add or update a pattern in `docs/coding-patterns/CODING_PATTERNS.md`
2. Include: anti-pattern code, correct pattern code, and a detection command
3. Run the detection command and report violations found
4. If a fix guide is needed (like `docs/fix/replace-native-dialogs.md`), create one in `docs/fix/`

### Quick Reference — Active Patterns

| ID | Category | Rule |
|----|----------|------|
| CP-001 | UI | No native `confirm()`/`alert()`/`prompt()` — use `v-dialog` |
| CP-002 | Data | Cross-collection refs need reverse lookup fallbacks |
| CP-003 | Data | Update both sides of relationships atomically (`writeBatch`) |
| CP-004 | Quality | No duplicate function declarations in same scope |
| CP-005 | Quality | Always show user feedback via `notificationStore.showToast` |
| CP-006 | Retired | Firestore-only (`serverTimestamp()`); no longer applies |

Full details and detection commands: `docs/coding-patterns/CODING_PATTERNS.md`

---

## Composable Patterns

**MANDATORY: Use Centralized Composables**

Before implementing any logic in a component, check if a composable already exists:

| Composable | Purpose | Use When |
|------------|---------|----------|
| `useParticipantResolver()` | Resolve participant names from registration IDs | Displaying player/team names anywhere |
| `useMatchScheduler()` | Schedule matches to courts | Match scheduling operations |
| `useMatchDuration()` | Calculate match duration with color coding | Displaying match duration |
| `useNavigationState()` | Role-based navigation items | Building navigation menus |
| `useNotification()` | Toast notifications | User feedback |

**Pattern: Two-Step Participant Resolution**
```typescript
// CORRECT: Use composable
const { getParticipantName } = useParticipantResolver();
const name = getParticipantName(match.participant1Id); // "John Smith"

// WRONG: Inline lookup (duplicated 15+ times across codebase)
const player = players.value.find(p => p.id === id);
const name = player ? `${player.firstName} ${player.lastName}` : 'Unknown';
```

**Why:** `participant1Id`/`participant2Id` are **registration IDs**, not player IDs. The resolution requires:
1. Find registration by ID
2. If team → return `teamName`
3. If singles → find player by `playerId` → return `firstName + lastName`

**Detection:**
```bash
# Find components that should use composables
grep -rn "function getParticipantName" src/features/ --include="*.vue" | grep -v "useParticipantResolver"
```

## Match Navigation Pattern

**MANDATORY: Pass `categoryId` When Navigating to Match Scoring**

Matches are stored at category-scoped paths: `tournaments/{id}/categories/{categoryId}/match/{matchId}`

```typescript
// CORRECT: Pass categoryId as query parameter
function goToScoring(matchId: string, categoryId?: string) {
  router.push({
    path: `/tournaments/${tournamentId}/matches/${matchId}/score`,
    query: categoryId ? { category: categoryId } : undefined
  });
}

// In template:
@click="goToScoring(match.id, match.categoryId)"

// CORRECT: Using router-link with query
:to="{ 
  path: `/tournaments/${tournamentId}/matches/${match.id}/score`, 
  query: match.categoryId ? { category: match.categoryId } : undefined 
}"
```

**Why:** Without `categoryId`, `fetchMatch()` cannot determine the correct match path and returns "Match not found". The `ScoringInterfaceView` reads `route.query.category` to build the correct collection path.

**See:** CP-012 in `docs/coding-patterns/CODING_PATTERNS.md`
