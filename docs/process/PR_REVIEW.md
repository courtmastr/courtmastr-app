# PR Review Process

This document defines the pull request workflow, size rules, required reviewers,
and merge checklist for the CourtMastr v2 repository.

---

## Small-PR rule

| Metric | Limit | Notes |
|--------|-------|-------|
| Lines changed | ≤ 400 | Excludes lock files, generated files, and pure-docs PRs |
| Files touched | ≤ 15 | Aim for one logical concern per PR |
| Logical concerns | 1 | Never mix a feature and a refactor in the same PR |

**Why:** reviewers catch more bugs in small, focused diffs. Large PRs get rubber-stamped.

If a PR must exceed the limit, the author explains in the PR description why it
cannot be split. The reviewer can request a split before approval.

### Stacked PRs

For large features, open a base branch from `master` and stack feature branches
on top. Merge in order: base → feature-a → feature-b. Each PR in the stack is
individually reviewable against its parent.

---

## Required reviewers

| Path | Minimum approvals | Notes |
|------|-------------------|-------|
| `functions/src/` (backend) | 1 × `@Ramc4685` | Firebase Cloud Functions |
| `src/` (frontend) | 1 × `@Ramc4685` | Vue 3 / Vite |
| `docs/agent/` | 1 × `@Ramc4685` | Agent tooling docs |
| `*.rules`, `firebase.json` | 1 × `@Ramc4685` | Security-sensitive |
| `.github/` | 1 × `@Ramc4685` | CI/CD changes |
| Everything else | 1 × `@Ramc4685` | Fallback from CODEOWNERS |

Reviewers are automatically requested by GitHub based on [CODEOWNERS](/CODEOWNERS).

### Reviewer responsibilities

- Read the diff, not just the summary.
- Run the relevant checks locally for non-trivial changes.
- Approve only when **all** merge checklist items are satisfied.
- Request changes (not just comments) if something must be fixed before merge.

---

## Merge checklist

The PR template (`.github/pull_request_template.md`) surfaces these checks
inline. The author marks each item before requesting review.

### Frontend (`src/`)

```bash
npm run lint:check     # ESLint — must pass clean
npm run type-check     # vue-tsc --noEmit — zero errors
npm run test -- --run  # Vitest unit tests — all green
npm run build          # production build — must succeed
```

### Backend (`functions/src/`)

```bash
cd functions
npm run lint           # ESLint — must pass clean
npm run build          # tsc — zero errors
```

### Python tooling / scripts

```bash
ruff check .           # linting — zero errors
mypy .                 # type checking — zero errors
pytest                 # all tests pass
```

### General gates

- No secrets or credentials in the diff.
- Firestore rules updated if data model changed.
- `docs/` updated if public behaviour changed.
- Migration / seed scripts provided if schema changed.

### One-liner pre-PR check (frontend + backend)

```bash
npm run pre-pr   # lint:check + test --run + build (root)
```

---

## Merge strategy

| Scenario | Strategy |
|----------|----------|
| Feature / bug PR | **Squash and merge** — keeps `master` history linear |
| Stacked PR (base) | **Merge commit** — preserves stack structure |
| Release metadata | **Squash and merge** via CI bot |

Delete the source branch after merge.

---

## Draft PRs

Open a draft PR early when you want CI feedback or async design input before the
diff is ready for review. Convert to "Ready for review" only when the merge
checklist is complete.

---

## See also

- [BRANCHING_STRATEGY.md](BRANCHING_STRATEGY.md)
- [TEST_STRATEGY.md](TEST_STRATEGY.md)
- [CODEOWNERS](/CODEOWNERS)
- [CONTRIBUTING.md](/CONTRIBUTING.md)
