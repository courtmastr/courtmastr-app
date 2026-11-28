# AWS production deploy

How the AWS production stack (`infra/terraform/aws/envs/prod`) is planned and applied. Issue #240.

Status: this path exists but has not been run. Until the cutover, production is still the Firebase deploy job in
`.github/workflows/ci-cd.yml`, which is unchanged.

## The path

Workflow: `.github/workflows/aws-prod.yml` ("AWS production").

- It starts only by hand: Actions > AWS production > Run workflow (`workflow_dispatch`). No push, pull request or other
  workflow starts it.
- The job is bound to the GitHub Environment `prod`. With a required reviewer on that Environment, every run (also a
  plan) waits for approval before any step runs.
- Input `plan_only` (default: ticked). Ticked: `terraform plan` only, nothing changes. Unticked: apply the stack, build
  the SPA with the production values, upload it as a new release, apply again to serve it. These are the same steps
  as the staging deploy in `.github/workflows/aws-staging.yml`.
- An apply (`plan_only` unticked) is refused on any ref other than `master`.

## One-time setup (owner)

From `infra/terraform/aws/README.md`, steps 2 to 4, for the prod account:

1. Apply `infra/terraform/aws/bootstrap` in the prod account and commit the real state bucket name in
   `infra/terraform/aws/envs/prod/backend.s3.tfbackend`. The workflow stops while the placeholder is there.
2. GitHub > Settings > Environments > `prod`: add a required reviewer and restrict deployments to `master`. The
   workflow cannot check this setting itself; without it a run is not gated.
3. In the `prod` Environment: variables `AWS_ACCOUNT_ID` and `AWS_DEPLOY_ROLE_ARN`, secret
   `TF_VAR_google_client_secret`.

The Environment is named `prod`, not `production`: the prod deploy role trusts only
`repo:<owner>/<repo>:environment:prod` (bootstrap `github_environment`). Renaming it needs a bootstrap change first.

## Deploying

1. Merge to `master` and wait for CI-CD and the staging deploy to pass.
2. Run the workflow on `master` with `plan_only` ticked. Approve it, then read the plan in the job log and summary.
3. If the plan is what you expect, run it again with `plan_only` unticked and approve.
4. Check the app URL printed in the summary.

Rollback of the SPA: apply with the previous `spa_release` (old releases stay in the bucket).

## Open items

- First green plan-only run against prod (acceptance for issue #240) is still to do; it needs the setup above.
- Release metadata, the version bump and the GitHub Release still happen in the Firebase deploy job. Move them here
  when that job is removed at cutover.
- Issue #239 (client IP behind CloudFront): a viewer-request CloudFront Function (`modules/cdn/viewer-ip.js`) sends
  the visitor address as `x-viewer-ip`, and the API trusts it only with the CloudFront origin secret. Still to do on
  staging after the first apply: 5 wrong PINs from network A, then a correct PIN from network B must succeed.
