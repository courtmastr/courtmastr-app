# src/stores/ — Pinia Stores

**Pattern**: Setup Store (composable-style)

## Conventions

**File Structure:**
```typescript
import { defineStore } from 'pinia';
import { ref, computed } from 'vue';

export const useStoreName = defineStore('storeId', () => {
  // State
  const state = ref<Type>();
  
  // Getters
  const getter = computed(() => state.value);
  
  // Actions
  async function action(): Promise<void> {}
  
  // Return everything explicitly
  return { state, getter, action };
});
```

**State Management:**
- State: `ref<T>()` — reactive state
- Getters: `computed()` — derived state
- Actions: regular functions — async operations
- ALWAYS return all state/getters/actions at end

**API Integration:**
- Call the API through `@/services/api` (`api`, `call`, `collectPages`, `toDate`)
- Follow live changes through the `RealtimeClient` (`/ws`) or a polled refetch; stop them in cleanup functions
- Public (anonymous) views read the static read models through `usePublicTournamentStore`
- Firebase and `@aws-sdk/*` imports are banned in `src/` (ESLint `no-restricted-imports`)

**Error Handling:**
- Set `loading` and `error` refs
- Try/catch with context: `console.error('Action failed:', err)`
- Re-throw after logging for upstream handling

## Stores

| Store | Purpose | Key Exports |
|-------|---------|-------------|
| `auth.ts` | Auth state (`AuthProvider`, `GET /me`) | `useAuthStore`, `isAdmin`, `currentUser` |
| `tournaments.ts` | Tournament CRUD | `useTournamentStore`, bracket/scheduling |
| `matches.ts` | Match operations | `useMatchStore`, scoring, court assignment |
| `registrations.ts` | Player registration | `useRegistrationStore`, approval workflow |
| `activities.ts` | Activity feed | `useActivityStore` |
| `notifications.ts` | Toast/snackbar, `/me/notifications` | `useNotificationStore` |
| `publicTournament.ts` | Public read models (ETag polling) | `usePublicTournamentStore` |

## Anti-Patterns

❌ Never use Options API style stores
❌ Never forget to return state from store
❌ Never leave realtime subscriptions or poll timers running
❌ Never suppress errors silently

## See Also

- Root `AGENTS.md` for project-wide rules
- `src/services/api.ts` for the typed API client
- `docs/migration/DATA_MODEL_MIGRATION_RULES.md` for data rules
