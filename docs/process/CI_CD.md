# CI/CD pipeline and Actions-minutes budget

The repository is private on a plan with 2,000 GitHub-hosted Linux minutes a month. Every job is billed in whole
minutes, rounded up per job. This page says what runs when, so the budget holds.

## Stages

| Stage | Trigger | Workflow / job | What it does |
|---|---|---|---|
| PR checks (light) | every push to a PR, master push | `CI-CD` → `ci`, `terraform` | lint, Spectral, codegen drift, oasdiff, unit tests + coverage, build; Terraform fmt/validate/tflint/test when infra changed |
| PR checks (heavy) | PR ready for review (not draft), label `full-ci`, manual run | `CI-CD` → `api-integration`, `e2e-local` | API + SPA-store suites on DynamoDB Local (includes the authz matrix), Playwright feature projects and persona journeys |
| Plan on PR | PR touching infra/services/packages, not draft (or `full-ci`) | `AWS staging` → `plan` | read-only `terraform plan` with the OIDC plan role; summary in the job summary |
| Staging deploy | `CI-CD` passed on master **and** deployable paths changed since the last staging deploy | `AWS staging` → `changes`, `deploy` | apply, build and upload the SPA, apply again with the new release, mark the commit `deploy/staging` |
| PR preview on staging | label `deploy-staging` / `seed-staging-demo` | `AWS staging` → `deploy`, `seed-demo` | deploys a PR head to staging, seeds demo data, runs the multi-club checks |
| Production | manual `workflow_dispatch`, `plan_only` by default | `AWS production` | plan, then apply and publish from master only |

## Rules for contributors and agents

- Open PRs as drafts while iterating. Drafts run the light checks only (about 10 billable minutes, versus about 40
  for a heavy run). Mark the PR ready for review when it is done: that runs the heavy suites once.
- Run `npm run pre-pr` locally before pushing. Batch commits; every push to a ready PR is a heavy run.
- Add the `full-ci` label to a draft PR to get the heavy suites (and the staging plan) early.
- A newer push cancels the running PR checks (`concurrency`). Master runs are never cancelled.
- `CI gate` is the one check to require on `master`. Lint, unit tests and build run in parallel with the heavy
  suites, so a lint or unit failure shows in about 5 minutes and a heavy run takes as long as its slowest job.
- Master pushes run the light checks: the head of every merged PR passed the heavy suites while ready for review
  (GitHub cannot merge a draft). Run `CI-CD` manually on master to get a full run after a risky merge.
- Docs-only merges do not redeploy staging: the `changes` job diffs against the last commit marked `deploy/staging`.

## Measured cost (2026-11-28)

| Run | Billable minutes |
|---|---|
| `CI-CD` heavy (before this change) | ~40: integration 17, e2e 9, lint/test/build 8, terraform 3, authz 2, detect 1 |
| `CI-CD` light | ~10-13 |
| `AWS staging` plan | 2 |
| `AWS staging` deploy | 11 (+4 with demo seeding) |

Full analysis: the project's `courtmastr-ga/cicd-review.md`.
