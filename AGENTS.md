Optional: the owner's shared rules at `~/Projects/agent-scripts/AGENTS.MD` (skip if missing). This file is self-contained and wins where the two differ.

# AGENTS.md — Agent Authority Contract

This document is **authoritative** for agents working in this repo.

---

## 1. Project Snapshot

**Brand**
- User-facing product name spelling is **CourtMastr** (never `CourtMaster`).

**Stack**
- Frontend: Vue 3 + TypeScript + Vite
- UI: Vuetify 3 (Material Design only)
- State: Pinia (no Vuex)
- Backend: AWS serverless. API Gateway + Lambda (`services/api`), DynamoDB single table, Cognito, S3 + CloudFront.
- API-first: `api/openapi.yaml` is the contract. Types and clients are generated from it.
- Infra: Terraform in `infra/terraform/aws` (staging and prod).
- Mobile: `apps/mobile` (Capacitor + Vue 3 + Ionic Vue) for players and scorers.
- PWA: Vite PWA Plugin
- Test: Vitest + @vue/test-utils + happy-dom
- Package Manager: npm

**Repository Layout**
- Source: `src/` — Vue components, stores, composables, services
- Types: `src/types/index.ts` — central type definitions
- API contract: `api/openapi.yaml`; generated packages `packages/api-types`, `packages/api-schema`, `packages/api-client`
- Domain logic shared by API and clients: `packages/domain/src/` (brackets, pools, scheduling, scoring, standings, check-in)
- Services: `services/api`, `services/realtime`, `services/projector`, `services/cognito-triggers`, `services/migrate`
- Tests: `tests/**/*.test.ts`, `services/*/test`
- Legacy Firebase: `functions/`, `firebase.json`, `firestore.rules`. The SPA no longer imports Firebase. Do not extend these.
- Debug KB: `docs/debug-kb/` — error documentation

---

## 2. Commands

```bash
# Development
npm run dev              # Start the SPA dev server (port 3000). VITE_BACKEND=local is the dev default.
npm run api:dev          # Start the local API (in-process DynamoDB fake, dev token issuer)
npm run api:seed         # Seed the local API
npm run mobile:dev       # Start the mobile app dev server

# Build & Deploy
npm run hooks:enable      # One-time: enable repo git hooks (includes post-checkout env check)
npm run build            # Type-check + build for production
npm run preview          # Preview production build locally
npm run bundle:lambdas   # Bundle the Lambda sources for Terraform
# Deploys run in GitHub Actions only: staging after CI passes on master, production by manual
# "AWS production" workflow. See docs/process/CI_CD.md and docs/process/AWS_PROD_DEPLOY.md.
# Legacy Firebase scripts (emulators, deploy*, release:deploy, check:firebase-env) are not a deploy path.

# Testing
npm run test             # Run tests in watch mode
npm run test -- tests/unit/scoring.test.ts   # Run single test file
npm run test -- --run    # Run tests once (CI mode)
npm run test:coverage    # Run tests with coverage report
npm run test:integration # API and integration suites (in-process DynamoDB fake)
npm run test:authz       # Authorization matrix

# E2E Testing (Playwright)
npx playwright test                    # Run all E2E tests
npx playwright test --ui               # Run with UI mode
npx playwright test --headed           # Run in headed mode (see browser)
npx playwright show-report             # View test report

# E2E Testing (Agent-Browser)
./scripts/agent-browser.sh setup       # Setup agent-browser
./scripts/agent-browser.sh open        # Open app in agent-browser
./scripts/agent-browser.sh snapshot    # Get page snapshot
./scripts/agent-browser.sh login       # Login as admin
./scripts/agent-browser.sh test full   # Run full test flow
./scripts/agent-browser.sh debug       # Interactive debug mode

# Linting & Types
npm run lint             # ESLint with auto-fix
npm run type-check       # TypeScript check only
npm run api:lint         # Spectral lint of api/openapi.yaml (rules in api/.spectral.yaml)
npm run api:gen          # Regenerate packages/api-* from api/openapi.yaml; commit the output (CI checks drift)

# Logging variants (use these)
npm run dev:log
npm run build:log
npm run test:log
npm run lint:log
```

### 2.1 Process Guides (Required)

- Branching workflow: `docs/process/BRANCHING_STRATEGY.md`
- Verification workflow: `docs/process/TEST_STRATEGY.md`
- CI/CD stages and the draft-first PR rule: `docs/process/CI_CD.md`
- Production deploy: `docs/process/AWS_PROD_DEPLOY.md`
- Deployment record: `docs/deployment/LAST_DEPLOY.md`

### 2.2 Build Verification Trigger (Required)

Run build verification whenever a change can affect build output.

- Trigger paths: `src/**`, `api/**`, `packages/**`, `services/**`, `functions/**`, `public/**`, `index.html`, `vite.config.*`, `vitest.config.*`, `tsconfig*.json`, `package.json`, `package-lock.json`, `firebase.json`, `.firebaserc`
- Required commands:
  - `npm run build`
  - `npm run build:log`

---

## 3. Code Style Guidelines

**Vue Components**
- Use `<script setup lang="ts">` (Composition API)
- Import order: Vue → Vue Router → Pinia stores → composables → services → types
- Use Vuetify components exclusively (`v-card`, `v-btn`, etc.)
- Scoped styles only when needed: `<style scoped>`

**TypeScript**
- Strict mode enabled — no `any`, no `@ts-ignore`
- Explicit return types on exported functions
- Use `interface` for object shapes, `type` for unions/aliases
- Prefer `const` arrow functions: `const fn = (): void => {}`

**Naming Conventions**
- Components: PascalCase (`TournamentCard.vue`)
- Composables: camelCase starting with `use` (`useMatchScheduler.ts`)
- Stores: camelCase ending with `Store` (`tournaments.ts` exports `useTournamentStore`)
- Types/Interfaces: PascalCase (`Tournament`, `MatchStatus`)
- Constants: UPPER_SNAKE_CASE (`BADMINTON_CONFIG`)

**Imports & Paths**
- Use `@/` alias for all imports from `src/`
- Example: `import { useTournamentStore } from '@/stores/tournaments'`

**Error Handling**
- Try/catch with explicit error messages
- Log errors with context: `console.error('Error fetching tournament:', err)`
- Re-throw after logging for upstream handling
- Never suppress errors silently

**Pinia Stores**
- Use Setup Store pattern (composable-style)
- State: `ref()` — Getters: `computed()` — Actions: functions
- Return all state/getters/actions explicitly at end

---

## 4. Non-Negotiables

**Cost rule (RamC, 2026-12-02): idle cost stays at $0, or very close to it.**
- Pay-per-use cost (requests, reads, writes, storage that grows with use) is fine.
- Any infra or code change that adds standing or idle cost is a **STOP**: always-on compute, provisioned capacity or concurrency, NAT gateways, new paid services, higher fixed fees. Do not build it. Explain it to RamC with an idle-cost and an at-load estimate plus cheaper options, and wait for RamC's OK.
- Every infra PR carries a cost note: what it adds when idle (target $0) and per use.

**MUST:**
- **Check `docs/coding-patterns/CODING_PATTERNS.md` BEFORE writing code.**
- Follow `docs/process/BRANCHING_STRATEGY.md` for branch naming, merge flow, and hotfix handling.
- Follow `docs/process/TEST_STRATEGY.md` for test scope and release gates.
- Make smallest possible change (No "Fluff" Changes).
- Reuse existing patterns, components, stores.
- Search codebase before creating files.
- Run build verification for any build-affecting change (see §2.2): `npm run build` then `npm run build:log`.
- Run relevant `:log` commands after changes.
- Change the API contract first: edit `api/openapi.yaml`, run `npm run api:lint` and `npm run api:gen`, commit the generated output.
- Open PRs as drafts while iterating and mark them ready once (`docs/process/CI_CD.md`).
- **Run `npm run pre-pr` before creating any PR.** This mirrors CI exactly: lint → tests → build. Fix all failures before pushing. CI gate will block the merge otherwise.
- Merge production-bound changes through a PR into `master`; do not treat direct local deploy as the default path.
- Treat `master` CI/CD as the primary production release path after merge.
- Treat Terraform IaC as the source of truth for production infrastructure; do not bypass it with ad hoc manual infra changes.
- Use `npm run release:plan` only to inspect the upcoming release or debug CI release behavior.
- Do not deploy from a local machine. Production goes through the manual "AWS production" workflow only. The legacy `npm run deploy` and `npm run release:deploy` scripts are not a deploy path.
- Enable repo hooks once per clone/worktree set: `npm run hooks:enable`.
- Update `docs/deployment/LAST_DEPLOY.md` only through the CI-owned release flow or by documented post-incident follow-up on already completed deploys.
- Follow Debug KB Protocol on failures.
- Bug fix: add a regression test when one fits.
- Fix or refactor: delete the old path. Keep a shim or fallback only for a named contract (public API, stored data, security boundary, observed prod state); tests alone are not one.
- Commits use Conventional Commits (`feat|fix|refactor|build|ci|chore|docs|style|perf|test`).
- UI PRs include before/after screenshots, with no secrets or customer data in them.

**MUST NOT:**
- Add dependencies unless instructed
- Refactor unrelated code
- Change linting/formatting rules
- Switch package manager
- Change Firestore rules unless instructed
- Let a client read or write DynamoDB directly. Every data access goes through an API route with an `x-courtmastr-authz` rule.
- Weaken security to "make it work"
- Use `any` or suppress TypeScript errors
- Force-push, or amend or rebase pushed commits, unless asked
- Run `reset --hard`, `clean`, `restore` or bare `stash` without an explicit ask
- Add AI attribution to git: no AI `Co-Authored-By` trailers, no "Generated with" footers, no AI tool names in commit subjects or PR titles

---

## 5. Debug KB Protocol

When a `:log` command fails it prints a fingerprint. Load the `debug-kb` skill and follow it.

---

## 6. Data Model Rules

**Source of truth:** `docs/architecture/aws/DYNAMODB_DESIGN.md` and `api/openapi.yaml`.

- One DynamoDB table per environment. Clients never talk to it; only Lambda handlers do.
- All IDs are strings and are validated before they become keys.
- Existing IDs are preserved exactly, including registration IDs and bracket `id` values.
- Public pages read precomputed JSON from S3 through CloudFront, not the table.
- PII never shares a key prefix with public-safe data.

**Participant ID Pattern (CRITICAL):**
```typescript
// ✅ ALWAYS use participant.name for registration ID:
const registrationId = participant.name;

// ❌ NEVER use participant.id for registration lookups:
const registrationId = participant.id;    // Numeric brackets-manager ID only
```

**Legacy Firestore (`functions/` only):** `/match` is bracket structure (read only), `/match_scores` is operational data, `/matches` is removed. Rules: `docs/migration/DATA_MODEL_MIGRATION_RULES.md`.

---

## 7. Where to Look

| Task | Location | Notes |
|------|----------|-------|
| Add new feature | `src/features/<feature>/` | Create views/ and components/ |
| Add shared component | `src/components/` | For layout, common UI |
| Add store | `src/stores/<name>.ts` | Use Setup Store pattern |
| Add composable | `src/composables/use<Name>.ts` | Must start with `use` |
| Add types | `src/types/index.ts` | Central type definitions |
| Add service | `src/services/<name>.ts` | External integrations |
| Add test | `tests/unit/<name>.test.ts` | Follow existing patterns |
| Add or change an API route | `api/openapi.yaml`, then `services/api/src/handlers/` | Run `npm run api:lint` and `npm run api:gen` |
| Add domain logic | `packages/domain/src/<area>/` | Shared by API, web and mobile |
| Change infrastructure | `infra/terraform/aws/` | Terraform only |
| Mobile app | `apps/mobile/` | Players and scorers |

---

## 8. Agent Output Requirements

After completing a task, report:
- Files changed (full paths)
- Commands executed (exact)
- Fingerprints handled
- KB files created or updated
- Coding patterns added/updated (CP-NNN), if bug fix
- Verification evidence

---

## 9. Uncertainty Rule

If unsure about data shape, auth flow, authorization rules, deployment behavior, or existing conventions: **STOP and ask one clarifying question.** Do NOT guess or invent behavior.

---

## 10. Subdirectory Guides

| Directory | Guide |
|-----------|-------|
| `src/stores/` | Setup Store pattern, typed API client calls |
| `src/features/` | Feature-based organization |
| `src/composables/` | Reusable logic with `use` prefix |

Participant IDs on matches are **registration IDs**, not player IDs: resolve names with `useParticipantResolver()`. Pass `categoryId` when navigating to match scoring (CP-012). Details: `coding-patterns` skill.

---

## 11. Testing with Agent-Browser

Load the `agent-browser-testing` skill. Playwright remains the tool for CI.

---

## 12. Coding Pattern Guide

**Location:** `docs/coding-patterns/CODING_PATTERNS.md`

- Read the relevant categories before planning.
- After fixing any bug, add or update a pattern (CP-NNN) and run its detection command.
- Load the `coding-patterns` skill for the protocol and quick reference.

---

## 13. Skills

Skills load by their own descriptions. Do not preload a set. In this repo these routes replace any global skill routing.

- New or unclear work: `brainstorming`, then `writing-plans`, then `executing-plans`.
- Bug or regression: `systematic-debugging` first.
- Any UI task: `ui-ux-pro-max` first. Add one domain skill for the code area (Vue, Pinia).
- External SDK, library or version-specific docs: `context7`.
- Polish skills only on explicit ask. Motion: `emil-design-eng`. Layout, spacing, type: `impeccable`. "Looks AI-made": `taste`, then `impeccable`.
- End meaningful work with `verification-before-completion`. For a build-affecting change (§2.2) that includes `npm run build` and `npm run build:log`.

---

## Secrets Management
- Never pass API keys or tokens as raw CLI arguments. Read them from environment variables or a local secrets file.
- This keeps them out of shell history and process lists.

---

## 14. Public Tournament Page (`/t/:slug`)

Any work under `src/features/public/` loads the `public-page-polish` skill first. Its hard rules are mandatory there.

---

## 15. Delegation Policy (single loop by default)

Default: do the work in the main loop and load a skill for procedure. Do not spawn a subagent because a task has a role name (planner, coder, reviewer, tester).

Spawn a subagent only when one of these is true:

1. **Fan-out:** three or more independent units with no shared state, each returning a compact result (per-directory audit, per-persona Playwright run, per-format test sweep).
2. **Verification:** a fresh-context check of finished work by an agent that did not write it.
3. **Bulk reading:** the answer needs many files but only the conclusion is kept.
4. **Isolation:** the step needs different permissions or a throwaway worktree.

Never split across a shared invariant. Draw, schedule, score and standings logic in the competition core stay in one loop.

Brief every subagent with the goal, what is already ruled out, the files to read and the exact output shape. Require `file:line` evidence in the result.

**Review.** One general reviewer covers correctness, SPA and tests, and integration in a single pass. Add one security reviewer when the change touches auth, identity, migration, stats or infra. Then one fresh-context verifier tries to refute each finding; only confirmed findings are reported. Basis: `docs/process/REVIEW_REPLAY_2026-11-29.md`.
