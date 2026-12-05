# CourtMastr on AWS: Terraform (ADR-001 E1)

This directory is the AWS infrastructure of the serverless backend described in
[ADR-001](../../../docs/architecture/aws/ADR-001-aws-serverless-migration.md) and
[DYNAMODB_DESIGN.md](../../../docs/architecture/aws/DYNAMODB_DESIGN.md). The GCP/Firebase roots next to it
(`infra/terraform/{bootstrap,platform,deploy}`) are unchanged and are removed at cutover (E12).

Owner decisions applied here (ADR-001 section 9): separate **staging** and **prod** AWS accounts in **us-east-1** (O2),
current DNS kept with CNAMEs (O3), CloudFront polling for public live scores (O4), **no WAF** (O5), and pay-per-use
only: no VPC, NAT, VPC endpoints, KMS keys, provisioned capacity or Secrets Manager.

Nothing here has been planned or applied against AWS yet: there are no accounts. CI checks formatting, validation,
lint and an offline plan with mocked providers (see [Checks](#checks)).

## Layout

```
bootstrap/                once per account, by the owner: state bucket, artifacts bucket, GitHub OIDC + CI roles
envs/staging, envs/prod   one root per account; both call modules/courtmastr with their own settings
modules/
  courtmastr/             one whole environment (composes the modules below); tests/plan.tftest.hcl
  dynamodb-table/         single table, 3 GSIs, TTL, PITR, streams, on-demand max throughput; schema.json
  lambda-function/        function (Node 22, arm64) + role + log group + "live" alias
  stream-consumer/        DynamoDB Streams mapping: filters, ReportBatchItemFailures, bisect, 3 retries, SQS DLQ
  http-api/               HTTP API /v1, JWT + Lambda REQUEST authorizers, throttles; routes.gen.json (generated)
  websocket-api/          WebSocket API ($connect, $disconnect, $default)
  cognito/                user pool (Essentials), Google IdP, SPA client, admin group, 4 triggers
  s3-bucket/              private bucket baseline (public access blocked, SSE-S3, lifecycle, CORS)
  cdn/                    CloudFront + OAC, SPA fallback and read-model rewrite functions, cache and header policies
  ssm-secrets/            SecureString parameters whose values are set outside Terraform
  github-oidc/            GitHub OIDC provider, deploy role (per GitHub Environment), plan role, app permissions boundary
  observability/          alarms, alerts SNS topic (email), dashboard, monthly budget, Cost Anomaly Detection (E10)
```

### What an environment contains

| Area | Resources |
|---|---|
| Data | `courtmastr-<env>` DynamoDB table: on-demand, GSI1/GSI2 (ALL), GSI3 (INCLUDE, no contact fields), TTL on `expiresAt`, PITR, streams `NEW_AND_OLD_IMAGES`, max throughput 500/200 (staging) and 2,000/500 RRU/WRU per second (prod), deletion protection in prod |
| API | One Lambda per OpenAPI tag (29), `courtmastr-<env>-api-<tag>`, behind the HTTP API stage `v1`. Routes come from `modules/http-api/routes.gen.json`. JWT-only routes use the built-in Cognito JWT authorizer; routes that accept a volunteer or kiosk session use the `courtmastr-<env>-authorizer` REQUEST authorizer, cached 300 s by `Authorization` + `$context.routeKey` + `$context.path` (per route and per concrete path, SEC-06). Stage throttles plus 20 req/s (burst 40) on unauthenticated writes |
| Realtime | WebSocket API stage `v1` -> `courtmastr-<env>-realtime-ws`; `courtmastr-<env>-broadcaster` consumes the stream (filter `MatchState`, `Court`; window 1 s) |
| Read models | `courtmastr-<env>-projector` consumes the stream (filter = `PROJECTED_TYPES`; window 5 s) and is the only principal that writes `public/*` (SEC-11) |
| Identity | Cognito user pool, Essentials tier, email as the sign-in name, immutable `custom:uid`, `admin` group, Google IdP when a client id is set, triggers: Pre Sign-up, Post Confirmation, Migrate User, Pre Token Generation V2 (adds `custom:uid`, and `email` only when `email_verified`) |
| Storage | `courtmastr-<env>-spa-<account>` (releases), `-public-<account>` (read models), `-uploads-<account>` (branding, imports expire after 30 days, bug screenshots after 180): all private, SSE-S3, read by CloudFront through OAC only |
| Edge | One CloudFront distribution: `/v1/public/{tournaments,orgs,tid}/*` -> public bucket through the generated rewrite function; `/v1/*` -> HTTP API (not cached); `/branding/*` -> uploads; `/assets/*` and the SPA -> SPA bucket with an index.html fallback function. Security headers (HSTS, CSP, nosniff, frame and referrer policy) on every response; only `/tournaments/*/bracket` (the iframe embed) may be framed |
| Secrets | SSM SecureString `/courtmastr/<env>/volunteer-pin-pepper`, `/volunteer-session-secret`, `/github-bug-report-token` (placeholders; values set by the owner) |
| Failure handling | One SQS DLQ per stream consumer (`courtmastr-<env>-projector-dlq`, `-broadcaster-dlq`), 14 days |
| Logs | Every function and API has its own log group: 14 days (staging), 30 days (prod). Functions log JSON lines (Powertools) with `requestId` (= the `correlationId` of a problem response), `awsRequestId`, `operationId`, `principalKind`, `tournamentId`, `matchId`, `status`, `outcome`, `latencyMs`; a redaction list in `services/api/src/logging.ts` masks emails, tokens, PINs, names and raw IPs |
| Metrics | EMF lines (no `PutMetricData`), namespace `CourtMastr`, dimensions `Environment` + `OperationId`: `ScoringCommand`, `ScoringCommandError`, `Conflict409`, `PreconditionFailed412`, `PreconditionRequired428`, `IdempotentReplay`, `RateLimited`; `ClientError` (dimension `Environment`) from `POST /v1/public/client-errors` |
| Alarms | SNS topic `courtmastr-<env>-alerts` (email per `alert_emails`). Lambda errors on the critical set (match-commands, public, authorizer, realtime-ws, broadcaster, projector, 4 Cognito triggers), throttles on `public`, p95 duration on match-commands, public, authorizer, realtime-ws, user-migration and pre-token-generation (`alarm_profile = "all"`: errors, throttles and p95 on every function); account-wide Lambda errors and throttles (the account is the environment, O2); HTTP API 5xx > 1% (at least 20 requests in 5 min) and p95 latency; WebSocket `ExecutionError`; DynamoDB `ThrottledRequests` and `SystemErrors` (Metrics Insights over every operation); stream `IteratorAge` > 30 s; DLQ depth > 0; CloudFront 5xx rate > 5%. 29 alarms with `alarm_profile = "critical"`. Prod defaults to `alarm_profile = "minimal"` and staging to `alarm_profile = "off"` (no alarms; budget and cost anomaly alerts stay), so the two accounts together stay inside the 10 free alarms and idle cost is zero. `minimal`: 10 single-metric alarms inside the CloudWatch free tier (account-wide Lambda errors and throttles, API 5xx count and p95, WebSocket errors, DynamoDB read and write throttle events, stream iterator age per consumer, projector DLQ). The free tier is shared by every account of the AWS Organization |
| Dashboard | `courtmastr-<env>`: alarm status, API, WebSocket, Lambda per function, DynamoDB, streams and DLQs, CloudFront, and the custom metrics |
| Cost guardrails | AWS Budgets `courtmastr-<env>-monthly`: $10, alerts at 80% and 100% actual and at a $5 forecast. Cost Anomaly Detection: an AWS-services monitor with an immediate SNS alert at $3 impact (`cost_anomaly_detection = "existing"` reuses a monitor the account already has: an account allows one). Table max throughput and `public_reserved_concurrency` as hard ceilings |
| Tracing | X-Ray off; `tracing_functions = ["api-match-commands", ...]` (or `tracing = true`) turns on active tracing, which Lambda samples at 1 request/s plus 5% |

Every function role grants only what that code calls: for example only `uploads` may put objects, only `users` may
change Cognito groups, only `bug-reports` reads the GitHub token, and the authorizer reads the table without write access. The projector reads the table and may update only its own
`PROJGEN#` generation counters; on the public bucket it may list, read and write the `public/` read models.

### Generated files and drift checks

| File | Source | Guard |
|---|---|---|
| `modules/http-api/routes.gen.json` | `npm run api:gen` from `api/openapi.yaml` | CI codegen drift check; `tests/unit/infra-aws-gateway.test.ts` |
| `modules/cdn/readmodel-rewrite.gen.js` | `npm run api:gen` (read-model routes) | same; the test holds it to the projector's `objectKeyFor()` |
| `modules/dynamodb-table/schema.json` | DYNAMODB_DESIGN sections 0 and 2 | `tests/unit/infra-aws-schema.test.ts` = `services/api/src/data/table-schema.ts` |
| `modules/courtmastr/stream-filters.json` | `PROJECTED_TYPES`, `BROADCAST_TYPES` | `tests/unit/infra-aws-schema.test.ts` |

### Lambda code

`npm run bundle:lambdas` builds `build/lambda/{api,authorizer,realtime,projector,cognito-triggers}.zip` (esbuild,
deterministic zips, plus `manifest.json`). The env roots read them from there by default (`lambda_artifacts_dir`), or
from the artifacts bucket at `<artifact_version>/<artifact>.zip` when `artifact_bucket` is set, which is what the CI
release path will use (ADR-001 4.8).

## Checks

CI job `terraform` (on changes to `infra/terraform/aws/**`, `services/**`, `packages/**`, `api/**`, `scripts/{aws,api}/**` or the workflow) runs exactly
this; nothing in it needs an AWS account:

```bash
npm run bundle:lambdas
terraform -chdir=infra/terraform/aws fmt -check -recursive
for root in bootstrap envs/staging envs/prod; do
  terraform -chdir=infra/terraform/aws/$root init -backend=false -lockfile=readonly
  terraform -chdir=infra/terraform/aws/$root validate
done
tflint --chdir=infra/terraform/aws --init --config="$PWD/infra/terraform/aws/.tflint.hcl"
tflint --chdir=infra/terraform/aws --recursive --config="$PWD/infra/terraform/aws/.tflint.hcl"
terraform -chdir=infra/terraform/aws/modules/courtmastr init -backend=false -lockfile=readonly
terraform -chdir=infra/terraform/aws/modules/courtmastr test     # offline plan with mocked providers
```

Versions: Terraform 1.10.5, AWS provider 6.72.0, random 3.9.1 (pinned in the committed `.terraform.lock.hcl` files),
tflint 0.59.1 with the AWS ruleset 0.50.0. There is no `terraform plan` job yet: it needs the accounts and the plan
role (step 4).

## Owner runbook: from no accounts to a first deploy

Do staging end to end first, then repeat for prod. Commands assume the AWS CLI v2, Terraform 1.10.5, Node 22 and a
shell at the repository root.

### 1. Create the accounts ($0)

1. In the AWS account you will use as the **management** account, enable **AWS Organizations**. Turn on MFA for its root
   user and do not use root afterwards.
2. Create two member accounts, for example `courtmastr-staging` and `courtmastr-prod` (Organizations > Add an AWS
   account). Note both 12-digit account ids.
3. Enable **IAM Identity Center** in the management account, create a user for yourself and give it
   `AdministratorAccess` in both member accounts. Configure CLI profiles:
   `aws configure sso` -> profiles `courtmastr-staging-admin` and `courtmastr-prod-admin`.
4. In each member account (Service Quotas, us-east-1):
   - check **Lambda concurrent executions**. New accounts can start at 10; request **1,000**, or the stack cannot run
     29 API functions under load (and `public_reserved_concurrency` cannot be set at all).
   - Billing: nothing to create by hand. The env stack creates the monthly budget and the anomaly alerts (E10). If
     Billing > Cost Anomaly Detection already shows a monitor of type **AWS services** (AWS creates one in some new
     accounts, and an account may have only one), put its ARN in `cost_anomaly_monitor_arn` with
     `cost_anomaly_detection = "existing"`.

### 2. Bootstrap each account (state bucket, artifacts bucket, OIDC, CI roles)

```bash
export AWS_PROFILE=courtmastr-staging-admin
cd infra/terraform/aws/bootstrap
cp local_override.tf.example local_override.tf          # first apply on local state (git-ignored)
cp staging.tfvars.example staging.tfvars                # set aws_account_id (git-ignored)
terraform init
terraform apply -var-file=staging.tfvars
terraform output                                        # state_bucket, artifacts_bucket, deploy_role_arn, plan_role_arn
```

### 3. Move the bootstrap state into its bucket and record the backend config

```bash
# put the state_bucket output into bootstrap/staging.s3.tfbackend and envs/staging/backend.s3.tfbackend
rm local_override.tf
terraform init -migrate-state -backend-config=staging.s3.tfbackend   # answer yes
rm terraform.tfstate terraform.tfstate.backup                        # local copies, now in S3
```

Commit the two edited `*.s3.tfbackend` files (bucket names are not secrets).

### 4. GitHub settings

1. Settings > Environments: create **staging** and **prod**. Give **prod** a required reviewer (yourself) and restrict
   it to the `master` branch.
2. In each Environment, add variables `AWS_ACCOUNT_ID` and `AWS_DEPLOY_ROLE_ARN` (the bootstrap output), and the
   secret `TF_VAR_google_client_secret` once step 6 is done.
3. Repository variables `AWS_PLAN_ROLE_ARN_STAGING` and `AWS_PLAN_ROLE_ARN_PROD` (bootstrap `plan_role_arn`).
   `AWS_PLAN_ROLE_ARN_STAGING` switches on `.github/workflows/aws-staging.yml`: a `terraform plan` on pull requests
   that touch the stack, and, after CI-CD passes on a master push, steps 7 and 8 (apply, SPA build and upload, apply
   with the new `spa_release`) in the `staging` Environment. Adding the `deploy-staging` label to a pull request deploys
   its head to staging before any merge. Until the variable is set, both jobs are skipped.

### 5. Secrets (outside Terraform)

The first env apply (step 7) creates the parameters with a placeholder that the services reject. Set the real values
right after it, before any user traffic:

```bash
for p in volunteer-pin-pepper volunteer-session-secret; do
  aws ssm put-parameter --overwrite --type SecureString \
    --name "/courtmastr/staging/$p" --value "$(openssl rand -base64 48)"
done
aws ssm put-parameter --overwrite --type SecureString \
  --name /courtmastr/staging/github-bug-report-token --value '<fine-grained token: Issues read/write on the repo>'
```

For prod, follow DYNAMODB_DESIGN section 10.2 for the pepper and session secret during the migration rehearsal. Do
not paste values into tfvars, commit messages or chat.

### 6. Google sign-in (optional per environment)

In Google Cloud Console > APIs & Services > Credentials, create an OAuth client (Web application) per environment:
- Authorized redirect URI: `https://<cognito_domain_prefix>.auth.us-east-1.amazoncognito.com/oauth2/idpresponse`
  (default prefix `courtmastr-staging` / `courtmastr-prod`; pick another if it is taken).
- Put the client id in `terraform.tfvars` (`google_client_id`) and the secret in `TF_VAR_google_client_secret`.

### 7. First environment apply

With step 4 done, merging to master runs this and step 8 in CI. The commands below are the manual path.

```bash
npm ci && npm run bundle:lambdas                       # build/lambda/*.zip
cd infra/terraform/aws/envs/staging
cp terraform.tfvars.example terraform.tfvars           # aws_account_id, optional google/firebase/bug-report values
export AWS_PROFILE=courtmastr-staging-admin TF_VAR_google_client_secret='...'
terraform init -backend-config=backend.s3.tfbackend
terraform plan -out=staging.tfplan
terraform apply staging.tfplan
terraform output spa_build_env                          # VITE_* values for the SPA build
```

Then do step 5 (secrets), and confirm the "AWS Notification - Subscription Confirmation" email that each
`alert_emails` address receives (alarms reach nobody until then). Budgets and Cost Explorer data take up to a day to
appear.

### 8. Publish the SPA

```bash
# .env.staging.local (git-ignored) with the spa_build_env values, then:
npx vue-tsc -b && npx vite build --mode staging
RELEASE=$(git rev-parse --short HEAD)
BUCKET=$(terraform -chdir=infra/terraform/aws/envs/staging output -raw spa_bucket)
aws s3 sync dist "s3://$BUCKET/releases/$RELEASE/" --delete --cache-control 'public, max-age=31536000, immutable' --exclude index.html --exclude sw.js --exclude 'manifest.webmanifest'
aws s3 cp dist/index.html "s3://$BUCKET/releases/$RELEASE/index.html" --cache-control no-cache
aws s3 cp dist/sw.js "s3://$BUCKET/releases/$RELEASE/sw.js" --cache-control no-cache
aws s3 cp dist/manifest.webmanifest "s3://$BUCKET/releases/$RELEASE/manifest.webmanifest" --cache-control no-cache
terraform -chdir=infra/terraform/aws/envs/staging apply -var spa_release="$RELEASE"
```

Moving `spa_release` back is the SPA rollback. Debug pages in `public/` (TO-15) should be excluded from the upload.

### 9. Custom domain (DNS stays where it is, O3)

1. Set `domain_names = ["staging.courtmastr.com"]` (prod: `["courtmastr.com", "www.courtmastr.com"]`) and apply.
2. Create the `certificate_validation_records` output as CNAMEs at the DNS provider; wait until ACM shows **Issued**.
3. Set `certificate_validated = true` and apply: the aliases attach to the distribution and the app URL, Cognito
   callback URLs, CORS origins and `APP_ORIGINS` switch to the custom domain.
4. Point the host at `cloudfront_domain_name` (CNAME; the apex needs ALIAS/ANAME/CNAME flattening at the DNS provider,
   otherwise Route 53 for $0.50/month, O3).

### 10. First platform admin

Sign up in the SPA with the owner-approved admin email, confirm it, then:

```bash
aws cognito-idp admin-add-user-to-group --user-pool-id "$(terraform -chdir=infra/terraform/aws/envs/staging output -raw user_pool_id)" \
  --username '<email>' --group-name admin
```

Further admins go through `PUT /users/{userId}/platform-role` (audited).

### 11. Before a real event

- Cognito sends email through its default sender (about 50 messages a day). Switch the user pool to **SES** before
  inviting many users (step 12).
- Repeat steps 2 to 10 for **prod** with the prod profile, tfvars and backend files.

### 12. Sign-up email through SES (prod)

Cost: $0 when idle. SES bills $0.10 per 1,000 emails; the identity and the DNS records are free. Do the steps in
order: while the SES account is in the sandbox it delivers to verified addresses only, so switching early would stop
sign-up codes.

1. Re-apply `bootstrap` for prod (step 2). It gives the deploy role the SES identity actions and lets Cognito create
   its email service-linked role.
2. Set `email_domain` (default in `envs/prod/variables.tf`, e.g. `courtmastr.com`), merge and deploy. Create the
   three CNAME records from the `email_dkim_records` output at the DNS provider. SES verifies the domain within
   minutes to a few hours. If the domain has no DMARC record, add a TXT record `_dmarc` with `v=DMARC1; p=none` so
   mailboxes trust the sender; SPF and a custom MAIL FROM are optional.
3. In the SES console (us-east-1), **Request production access**: transactional mail, sign-up codes and password
   resets. AWS answers in about a day. Keep the plan on pay-as-you-go (no monthly fee).
4. Check the identity shows **Verified** in the SES console. Set `email_ses_enabled = true`, merge and deploy. The user pool then sends from `CourtMastr <no-reply@email_domain>`.
   Sign up with a new address to confirm the code arrives.

To go back, set `email_ses_enabled = false`: the pool returns to the default sender.

## Known gaps (later epics)

- No `terraform plan` / `apply` jobs in CI yet; they need the accounts and the roles above (ADR-001 4.8 release path).
- Alarm cost: the default 29 alarms are about $2 to $3 a month per account after the 10 free ones (ADR-001 4.9
  estimated $1 for 8 to 10). `alarm_profile = "all"` adds about $11 a month. The bootstrap deploy role needs its
  E10 permissions (CloudWatch alarms and dashboards, SNS, Budgets, Cost Explorer): re-apply bootstrap first.
- Runbooks for the alarms (`docs/runbooks/aws/`, ADR-001 4.9) are not written yet.
- `publishPublicSnapshot` still answers 503: the API has no projector trigger wired yet (E7 follow-up), so no grant
  to invoke the projector is defined.
- Refresh token rotation is off until the SPA refreshes with `GetTokensFromRefreshToken`.
- The password minimum is 6 to match Firebase during the lazy migration window; raise it afterwards.
