## Summary

<!-- What does this PR do? Why? Link the issue if applicable. -->

Closes #

---

## Type of change

- [ ] Bug fix (non-breaking)
- [ ] New feature (non-breaking)
- [ ] Breaking change
- [ ] Refactor / cleanup
- [ ] Documentation only
- [ ] CI / tooling

---

## Small-PR checklist

> **Rule:** keep PRs focused and reviewable.
> - Target **≤ 400 lines changed** (excluding generated files, lock files, and docs).
> - If larger, split into a stacked series and note the chain here.
> - One logical concern per PR — avoid mixing feature + refactor in one diff.

- [ ] This PR is ≤ 400 lines changed, **or** I have explained why it must be larger below.

<details>
<summary>Large PR justification (fill in if applicable)</summary>

<!-- Why can't this be split? What is the minimum reviewable unit? -->

</details>

---

## Merge checklist

Complete **all** items before requesting review.

### Frontend (`src/`)

- [ ] `npm run lint:check` — ESLint passes with no errors
- [ ] `npm run type-check` — `vue-tsc --noEmit` passes
- [ ] `npm run test -- --run` — Vitest unit tests pass
- [ ] `npm run build` — production build succeeds

### Backend (`functions/src/`)

- [ ] `npm run lint:check` (or `cd functions && npm run lint`) — no lint errors
- [ ] TypeScript compiles: `cd functions && npm run build`
- [ ] Relevant unit tests pass

### Python tooling / scripts (if changed)

- [ ] `ruff check .` — no lint errors
- [ ] `mypy .` — no type errors
- [ ] `pytest` — all tests pass

### General

- [ ] No secrets or credentials committed (check `.env*` files)
- [ ] Firestore rules updated and tested if data model changed
- [ ] `docs/` updated if behaviour or API changed
- [ ] Migration / seed scripts provided if schema changed

---

## Testing notes

<!-- How was this tested? Screenshots, emulator steps, or test output snippets. -->

---

## Reviewer focus areas

<!-- Tell reviewers where to look most carefully. -->
