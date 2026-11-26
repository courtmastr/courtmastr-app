# ADR-001: Migrate CourtMastr from Firebase to AWS serverless (DynamoDB, Lambda, API Gateway, Cognito)

- **Status:** Proposed
- **Date:** 2026-11-26
- **Deciders:** Product owner (final say), engineering
- **Supersedes:** `docs/architecture/ARCHITECTURE_DECISION_COST_EFFECTIVE.md` (2026-01-30, "Fix for Now" on Firebase Spark), but only for backend platform choice
- **Inputs:**
  - The GA audit: `/mnt/project-files/courtmastr-ga/01-audit-report.md`. It has 75 findings: 6 P0, 29 P1, 32 P2 and 8 P3.
  - The API contract: `api/openapi.yaml`. It is OpenAPI 3.1 with 147 paths, 199 operations and 29 tags.
  - The data design: `docs/architecture/aws/DYNAMODB_DESIGN.md`, referred to below as **DDB**.
  - The earlier API audit: `docs/api/API_AUDIT_AND_REFERENCE_2026-03-04.md`.
  - The domain types: `src/types/index.ts`.
- **Related owner decision (2026-11-26):** the 3 security P0s (SEC-01, SEC-02, SEC-03) are **not** hotfixed on the current Firebase stack. They are fixed inside this migration. See [Consequences](#7-consequences) for what that means for exposure.

---

## 1. Context

CourtMastr runs tournaments for badminton and other racquet sports. Today it is a Vue 3 + Pinia PWA on Firebase: Firestore, Auth, Cloud Functions v2, Hosting and Storage. The GA audit found that the main problem is the lack of a server boundary, not a single bug:

- **There is no API boundary (ARCH-01, ARCH-09).** `src/services/firebase.ts` re-exports the raw SDK, and components query Firestore directly. All authorization is in `firestore.rules` plus client role checks (ARCH-10). Those rules are where the three P0s live:
  - Users can grant themselves admin (SEC-01).
  - Any organizer can take over any tournament (SEC-02).
  - The `advanceWinner` callable is unauthenticated (SEC-03).
- **Core domain logic runs in the browser.**
  - Winner advancement uses brackets-manager on the client (ARCH-02).
  - Score writes and the game-completion rule are client-side (ARCH-03).
  - Scheduling is client-side (ARCH-05).
  - Six P1 correctness bugs come from multi-document writes with no transaction, version check or idempotency (COR-01 to COR-06).
- **Realtime fan-out is expensive and leaky.** There are about 30 `onSnapshot` listeners, plus 2 listeners per category and level (ARCH-07). Public pages use admin-grade listeners (ARCH-08), and player PII is publicly readable (SEC-09).
- **The test and ops gates are thin.**
  - CI runs no e2e, emulator or rules tests (TO-02, TO-04, TO-05).
  - Rules and index changes never deploy (TO-03).
  - Terraform has no remote state (TO-09), and there is no monitoring (TO-10).

The owner has decided on a **full move to AWS** under a strict **pay-per-use** rule:

- No always-on compute, no VPC and no NAT.
- DynamoDB on-demand, Lambda on Node 22 with TypeScript, the API Gateway HTTP API and WebSocket API, Cognito, and S3 + CloudFront.
- EventBridge and SQS only where they are pay-per-use.

The work is **API-first**: the OpenAPI spec is the contract.

**Load profile** (DDB section 6, section 11):
- Long idle periods.
- Tournament weekends of about 2 days × 10 h, with 300 matches, about 250 entries, 20 courts, 5 to 10 staff scorers and organizers, and about 500 public viewers.
- About 24k point writes per weekend.

**Constraints from `AGENTS.md`** that this ADR must respect:
- Terraform is the source of truth for production infrastructure.
- Production releases go through the CI-owned path on `master` (`release:plan` and `release:deploy` in CI only).
- npm stays the package manager.
- No new dependencies without the owner's approval.
- Firestore rules do not change unless instructed.
- `participant.name` stays the registration ID.
- Timestamps are server-set.

---

## 2. Decision

**Adopt Option C: full AWS serverless with a single-table DynamoDB.** Specifically:

1. **Contract.** `api/openapi.yaml` (OpenAPI 3.1) is the single source of truth. Every operation declares `security` and `x-courtmastr-authz`, and CI enforces both. From the spec we generate the request and response validators, the route table, the authz table, the handler type signatures, the API Gateway route config and the SPA's TypeScript client. Nothing in that list is written by hand.
2. **Compute.**
   - One Lambda per OpenAPI tag: Node 22, arm64, bundled with esbuild, behind one API Gateway **HTTP API**.
   - Separate Lambdas for the volunteer and kiosk authorizer, the WebSocket routes, the stream broadcaster, the public projector, the stats job and the Cognito triggers.
3. **Data.**
   - One DynamoDB table per environment, on-demand with 3 GSIs, exactly as specified in DDB. Only Lambdas touch it.
   - Bracket logic (brackets-manager) runs **only** server-side, through a DynamoDB unit-of-work `CrudInterface` (DDB section 4).
4. **Identity.**
   - A Cognito user pool, with Google federation to keep today's Google sign-in.
   - Cognito groups grant **platform** authority only.
   - All org and tournament authority comes from server-owned membership items, checked per route by middleware driven by `x-courtmastr-authz`.
   - Volunteers and kiosks use short-lived HMAC session tokens, checked by a cached Lambda authorizer before any handler runs.
5. **Realtime.**
   - Staff consoles and scorers use the API Gateway **WebSocket API**.
   - Fan-out goes DynamoDB Streams → broadcaster Lambda → `PostToConnection`.
   - The public page reads **CloudFront-cached JSON read models in S3**, written by a projector Lambda. Public traffic never reads the table.
6. **Hosting.** The SPA lives on S3 + CloudFront with Origin Access Control. Public read models use the same distribution.
7. **Delivery.** Terraform owns every AWS resource and every Lambda version. GitHub Actions deploys through OIDC (no long-lived keys), and the semantic-release path stays CI-owned.
8. **Migration.** The cutover is **single and frozen**, with no dual-write (DDB section 10.2).
   - Before it, several rehearsals run against prod snapshots, with an automated **shadow dual-run** that compares the AWS read models against Firebase.
   - After it, a 30-day read-only Firebase fallback serves as the rollback source.

---

## 3. Options considered

### Option A: Stay on Firebase and fix it in place

Fix the rules (SEC-01 to SEC-12), move score, bracket and schedule commands into callables, add rules tests, and add App Check.

| Pros | Cons |
|---|---|
| Least effort, about 6 to 8 engineer-weeks for the P0/P1 set | Authorization stays split between `firestore.rules` and functions. This is the structural cause of ARCH-10, and the audit's main finding |
| Firestore realtime and offline persistence already work, so scorer offline needs no rebuild | The client can still write directly to Firestore. Every new collection is another rules surface (see the three default-denied collections in the audit) |
| No data migration, no auth migration, no DNS move | Public viewers on live listeners pay per document read per change, so cost grows with audience × updates (ARCH-08) |
| Owner already knows the platform | It does not meet the owner's stated direction: an API-first contract and AWS |
| | Functions v2 still has per-instance minimums for some triggers, and no native per-route rate limiting |

**Rejected.** The owner has chosen AWS. Even ignoring that, Option A leaves the rules-as-authz model that produced every P0.

### Option B: Hybrid (keep Firestore for data and realtime; put an AWS API in front)

Run the API on Lambda but keep Firestore as the store, called from Lambda with the Admin SDK. Lock the client out of Firestore except for realtime reads.

| Pros | Cons |
|---|---|
| Keeps Firestore realtime listeners and offline cache for scorers | Two clouds, two IAM models, two bills, two sets of IaC, and cross-cloud latency (about 30 to 80 ms) on every write |
| Smaller data migration up front | Lambda needs a GCP service-account key, which is a long-lived secret and the opposite of OIDC everywhere |
| | Realtime reads still need client-readable rules, so the PII and read-model problems (SEC-09, ARCH-08) need a second fix |
| | Firestore transactions from Lambda are slower and still limited per document. The data migration is only postponed |
| | Local dev would need both DynamoDB Local and the Firestore emulator |

**Rejected.** It doubles the operational surface and only defers the migration.

### Option C: Full AWS serverless with DynamoDB (single table, on-demand)

The design in DDB.

| Pros | Cons |
|---|---|
| Strictly pay-per-use. An idle month is about $0.80 to $1.30, and a tournament weekend is about $4.50 list or about $1.50 after always-free tiers (DDB section 11) | Single-table design is less flexible for ad-hoc queries. Each new cross-tournament access pattern needs a GSI decision (DDB section 2) |
| No VPC and no NAT. Lambdas reach DynamoDB, S3, SSM and Cognito over public AWS endpoints with IAM | brackets-manager needs a custom `CrudInterface`. DDB section 4 solves this with a load, mutate, flush-once unit of work, but it is the riskiest port |
| `TransactWriteItems` with conditions fixes COR-01 to COR-06 at the data layer. For example, completion, advancement, court release and audit commit together (DDB section 5.1) | The transaction limit is 100 items. Large bracket generation or deletion and player merge need chunking or leases (DDB section 4.3) |
| Streams give free, ordered per-item change feeds for WebSocket fan-out and read-model projection | We must build what Firestore gave for free: an offline outbox, WebSocket reconnect and resync, and server timestamps |
| Every authorization decision runs in one middleware driven by the contract | There is no realtime or emulator suite equivalent to the Firebase emulators, so a local runner has to be built (section 4.7) |
| Hot-partition headroom is about 250× for writes and about 300× for reads at peak (DDB section 6) | Data migration and Cognito user migration are needed |

**Chosen.**

### Option D: Full AWS with Aurora Serverless v2 (PostgreSQL) and the RDS Data API

Prices are approximate us-east-1 list prices; verify before relying on them.

| Pros | Cons |
|---|---|
| Relational modelling fits brackets-manager's tables, and `JOIN`/`WHERE` covers ad-hoc admin and report queries without GSI planning | The cluster lives in a VPC. The Data API avoids putting Lambdas in the VPC, but every request costs per call and adds about 10 to 50 ms |
| Real multi-row transactions with no 100-item cap | **Pay-per-use is only partial.** Scale to 0 ACU with auto-pause exists, but resuming takes about 15 s or more. The first scorer tap after a pause would time out, so the cluster has to be kept warm during events. A minimum of 0.5 ACU is about $43/month if left on |
| Mature tooling: migrations, SQL reports | Weekend compute is about 1 to 2 ACU × 20 h ≈ $2.40 to $4.80, plus storage, backups and Data API calls. That is about the same as Option C during events and worse at idle if kept warm |
| | There is no native change stream to Lambda, so WebSocket fan-out has to publish from the application (dual-write risk) or poll |
| | Connection limits and pooling add operational weight. RDS Proxy has a fixed cost |

**Rejected.** It breaks the strict pay-per-use and no-VPC rules during idle periods. The cold-resume latency is unacceptable for live scoring, and the realtime path is weaker.

### Summary

| Criterion | A: Firebase | B: Hybrid | C: AWS + DynamoDB | D: AWS + Aurora v2 |
|---|---|---|---|---|
| Pay-per-use, idle ≈ $0 | yes | partly (two bills) | **yes (≈ $1/month)** | no unless paused (and pausing has a 15 s+ resume) |
| Designs out SEC P0/P1 structurally | partly (rules) | partly | **yes (no client data access)** | yes |
| Fixes COR-* at the data layer | needs functions rewrite | partly | **yes (conditional transactions)** | yes |
| Realtime cost at 500 viewers | grows with audience | grows with audience | **≈ flat (CDN-cached read models)** | flat, but fan-out is harder |
| Migration effort | low | medium | high | high |
| Local dev parity | high (emulators) | low | medium (DynamoDB Local + shim) | medium (Postgres in Docker) |

---

## 4. Target architecture

### 4.1 Component diagram

```mermaid
flowchart LR
  subgraph Clients
    STAFF["Staff SPA / PWA<br/>(admin, org, organizer, check-in)"]
    SCORER["Scorer PWA<br/>(staff or volunteer PIN)<br/>IndexedDB outbox"]
    KIOSK["Self check-in kiosk"]
    PUBLIC["Public viewer /t/:slug"]
  end

  subgraph Edge["CloudFront (one distribution, OAC)"]
    CFSPA["/* SPA (immutable /assets)"]
    CFPUB["/v1/public/* GET -> S3 read models<br/>(CloudFront Function path rewrite)"]
  end

  subgraph Identity
    COG["Cognito user pool<br/>groups: admin<br/>Google IdP"]
    TRIG["Cognito triggers<br/>pre-signup link, post-confirmation,<br/>migrate-user (lazy Firebase)"]
  end

  subgraph API["API Gateway HTTP API (api.courtmastr.app/v1)"]
    JWTA["JWT authorizer<br/>(Cognito issuer/audience)"]
    LAUTH["Lambda REQUEST authorizer<br/>volunteer / kiosk / JWT<br/>cache 300 s"]
    ROUTES["Routes generated from openapi.yaml"]
  end

  subgraph Handlers["Lambda (Node 22, arm64) - one per OpenAPI tag"]
    MW["middleware: principal -> x-courtmastr-authz -><br/>Ajv validate -> rate limit -> idempotency -><br/>handler -> problem+json"]
    TAGS["me, users, organizations, tournaments, staff,<br/>volunteer, categories, registrations, levels, courts,<br/>matches, match-commands, brackets, scheduling,<br/>check-in, players, merge, standings, reports,<br/>feeds, announcements, reviews, bug-reports,<br/>uploads, platform-admin, public-commands"]
    DOMAIN["packages/domain<br/>(scoring rules, brackets-manager UoW,<br/>scheduling, standings)"]
  end

  subgraph WS["API Gateway WebSocket API (ws.courtmastr.app/v1)"]
    WSCONN["$connect (Lambda authorizer)<br/>subscribe / unsubscribe / ping / $disconnect"]
  end

  DDB[("DynamoDB courtmastr-env<br/>on-demand, 3 GSIs, TTL, PITR")]
  STREAM[["DynamoDB Streams<br/>NEW_AND_OLD_IMAGES"]]
  BCAST["broadcaster Lambda<br/>filter: MatchState, Court, B_match<br/>batch 1 s, coalesce"]
  PROJ["projector Lambda<br/>batch 5 s, allow-list serializers"]
  STATS["stats job Lambda<br/>(tournament completed)"]
  S3PUB[("S3 public read models<br/>public/t/slug/...")]
  S3SPA[("S3 SPA bucket<br/>versioned prefixes")]
  S3UP[("S3 uploads<br/>branding, private bug screenshots")]
  SSM[("SSM SecureString<br/>PIN secret, session key, pepper,<br/>GitHub token")]
  DLQ[("SQS on-failure DLQs")]
  OBS["CloudWatch Logs / EMF metrics / alarms<br/>X-Ray (sampled, optional)<br/>AWS Budgets + Cost Anomaly -> SNS email"]
  GH["GitHub Issues API"]

  STAFF -->|HTTPS| CFSPA
  PUBLIC -->|poll manifest + live.json| CFPUB
  CFSPA --> S3SPA
  CFPUB --> S3PUB
  STAFF -->|sign-in, PKCE| COG
  COG --- TRIG
  STAFF -->|Bearer JWT| JWTA
  SCORER -->|Bearer JWT or volunteer token| LAUTH
  KIOSK -->|kiosk token| LAUTH
  PUBLIC -->|"POST live-tickets, volunteer-sessions, reviews"| ROUTES
  JWTA --> ROUTES
  LAUTH --> ROUTES
  ROUTES --> MW --> TAGS --> DOMAIN
  TAGS --> DDB
  TAGS --> SSM
  TAGS -->|presigned PUT| S3UP
  TAGS --> GH
  STAFF <-->|wss| WSCONN
  SCORER <-->|wss| WSCONN
  WSCONN --> DDB
  DDB --> STREAM
  STREAM --> BCAST
  STREAM --> PROJ
  BCAST -->|PostToConnection| WSCONN
  PROJ --> S3PUB
  PROJ -.->|async invoke on completed| STATS
  STATS --> DDB
  BCAST -.-> DLQ
  PROJ -.-> DLQ
  Handlers -.-> OBS
  BCAST -.-> OBS
  PROJ -.-> OBS
```

Notes on the diagram:
- **Two stream consumers only.** DynamoDB Streams throttles when more than 2 readers poll a shard. So the stats job is not a third consumer. The projector invokes it asynchronously when it sees `Tournament.status` change to `completed`, guarded by a conditional `statsProcessed` update (COR-12).
- **No scheduled reset job.** Check-in items are keyed by date (`CHECKIN#<yyyy-mm-dd>#r`, DDB section 1), so a new day is a new key. The daily-reset job that never ran (COR-15) is deleted rather than ported. EventBridge Scheduler (pay-per-use) is kept only for future needs.
- **No WAF by default.** HTTP APIs cannot attach WAF, and WAF has a fixed monthly cost. Abuse control comes from stage and route throttles, DynamoDB counters (DDB section 5.6) and CloudFront caching. Adding CloudFront + WAF in front of the API is an owner decision (DDB Q9).

### 4.2 API-first workflow

```
api/openapi.yaml  ──spectral lint──►  oasdiff (breaking-change gate vs master)
        │
        ├─► packages/api-types   (openapi-typescript: paths/components types)
        ├─► packages/api-schema  (Ajv 2020-12 *standalone* validators, one module per operation:
        │                         request params/headers/body + response bodies; compiled at build,
        │                         no runtime schema compile → small cold starts)
        ├─► packages/api-schema/authz.gen.ts  (operationId → {method, path, tag, security[],
        │                         x-courtmastr-authz, x-courtmastr-rate-limit, idempotency, ifMatch})
        ├─► services/api/src/routes.gen.ts  (operationId → handler module; build fails if a
        │                         spec operation has no handler or a handler has no operation)
        ├─► infra/.../gateway.openapi.json  (OpenAPI 3.0 subset for API Gateway import:
        │                         paths + x-amazon-apigateway-integration per tag Lambda +
        │                         authorizer per security scheme; schemas stripped)
        └─► packages/api-client  (typed fetch client for the SPA + RealtimeClient + outbox)
```

**Rules:**

1. **Spec first.** A change to the API starts with a PR to `api/openapi.yaml`. Codegen runs with `npm run api:gen`, and the output is committed. CI fails on codegen drift (`git diff --exit-code` after regenerating).
2. **Spectral lint** (`api/.spectral.yaml`) extends `spectral:oas` with these custom rules:
   - Every operation has a non-empty `security`, except under `/public/*`, where it must be `[]`.
   - Every operation has `x-courtmastr-authz` with a known vocabulary term and a `resource` template whose placeholders exist as path or body parameters.
   - Every POST, PATCH or DELETE under `/matches/*`, `/brackets/*` or `/check-ins/*` declares `Idempotency-Key`.
   - Every request body schema is closed (`additionalProperties: false`).
   - Every schema named `Public*` is closed and contains no property named `email`, `phone`, `pin*` or `token*` (SEC-09, SEC-04).
   - IDs use `#/components/schemas/Id`, so `#` can never reach a key (DDB section 0.4).
   - `operationId` is unique and camelCase. Every operation has a `429` and a `default` problem response.
3. **Breaking-change gate.** `oasdiff breaking` runs against `master`'s spec. A breaking change needs a `api-breaking` PR label and a client version bump.
4. **Validation runs in Lambda.** HTTP APIs do not validate request bodies; only REST APIs do. So the per-tag Lambda's middleware runs the generated Ajv validator **before** authz lookups that touch DynamoDB. Exception: path IDs are pattern-checked first, because authz uses them. Invalid input returns `400 application/problem+json`. Unknown fields are rejected.
5. **Responses are validated in non-prod.** In `dev`, `test` and `staging`, the middleware also validates every response against the spec and logs or fails on mismatch. Prod skips this for latency.
6. **Contract tests in CI:**
   - Per-operation tests run every handler through the local HTTP shim against DynamoDB Local (section 4.7). They assert status codes, response schemas, the `x-courtmastr-authz` matrix, idempotent replay and `If-Match` behavior.
   - The **authz matrix test** is generated from `authz.gen.ts`. For every operation it calls with each persona (anonymous, authenticated stranger, player, org organizer of another org, tournament checkin, tournament scorekeeper, tournament organizer, org admin, platform admin, volunteer of another tournament, volunteer of this tournament) and asserts allow or deny. This replaces the missing rules tests (TO-04) and is the regression guard for SEC-01/02/06/07.
   - A property-based fuzz pass (`schemathesis` or a Node equivalent; owner decision) runs nightly against staging.
7. **The client is generated.**
   - The SPA imports only `@courtmastr/api-client`. A lint rule bans `firebase/*` imports and `@aws-sdk/*` in `src/` (ARCH-01, ARCH-09).
   - Stores call client methods and never build URLs.
   - Client and spec versions travel together. The SPA sends `X-CourtMastr-Client: <semver>`, and the API returns 426 for clients below a minimum (needed for long-lived PWAs).

**New dependencies needed.** These all need owner approval under AGENTS.md section 4:
- dev: `@stoplight/spectral-cli`, `oasdiff` (binary in CI), `openapi-typescript`, `ajv` + `ajv-formats`, `esbuild` (already transitive via Vite), `aws-sdk-client-mock` for unit tests.
- runtime: `openapi-fetch` (about 6 KB), `@aws-sdk/client-dynamodb` + `lib-dynamodb`, `@aws-sdk/client-apigatewaymanagementapi`, `@aws-sdk/client-s3` + `s3-request-presigner`, `@aws-sdk/client-ssm`, `@aws-lambda-powertools/{logger,metrics,tracer,idempotency}`, `aws-jwt-verify`, and a Cognito auth client for the SPA (`amazon-cognito-identity-js` or the Amplify v6 Auth category).
- removed after cutover: `firebase`, `firebase-admin`, `firebase-functions`.

### 4.3 Repository layout (proposal)

This uses npm workspaces, so the package manager does not change.

```
api/
  openapi.yaml                 # the contract (exists)
  .spectral.yaml               # lint rules (4.2)
  examples/                    # request/response examples used by contract tests
packages/
  domain/                      # pure TS, no Firebase/AWS imports; runs in browser and Lambda
    src/scoring/               # rally rules, game/match completion, score validation (from src/features/scoring/utils, matches.ts)
    src/brackets/              # brackets-manager wrapper, participant.name<->registrationId mapping, downstream-subtree calc (COR-01)
    src/scheduling/            # slot + court assignment algorithm (from useMatchScheduler / functions/scheduling.ts)
    src/standings/             # pool standings, leaderboard, pool leveling (ARCH-14)
    src/checkin/               # day-key computation (per-tournament timezone, DDB Q12)
    tests/                     # moved from tests/unit/* for these modules
  api-types/                   # generated (openapi-typescript)
  api-schema/                  # generated Ajv standalone validators + authz.gen.ts
  api-client/                  # generated client + RealtimeClient + ScoreOutbox (IndexedDB)
services/
  api/
    src/handlers/<tag>/        # one folder per OpenAPI tag; one file per operationId
    src/middleware/            # principal, authz, validate, rateLimit, idempotency, ifMatch, problem, logging
    src/data/                  # table client, key builders, repositories, DynamoUnitOfWorkStorage (DDB section 4.2)
    src/authorizers/           # volunteer/kiosk/JWT REQUEST authorizer
    src/routes.gen.ts          # generated
    dev/                       # local HTTP + WebSocket shim, auth stub, stream pump (4.7)
    tests/                     # handler + contract + authz-matrix tests
  realtime/                    # ws-connect, ws-subscribe, ws-disconnect, broadcaster
  projector/                   # public read-model builder (DDB section 8)
  jobs/                        # stats aggregation, bracket bulk ops (lease path)
  cognito-triggers/            # pre-signup (link Google to existing), post-confirmation, migrate-user
  migrate/                     # Firestore -> DynamoDB ETL, validators, role report, parity checker (DDB section 10)
infra/terraform/
  bootstrap/ platform/ deploy/ # existing GCP/Firebase roots, kept until decommission (Phase 6)
  aws/
    bootstrap/                 # state bucket (S3 backend, use_lockfile), GitHub OIDC provider + roles, artifacts bucket
    modules/
      dynamodb-table/          # table, GSIs, TTL, PITR, streams, max on-demand throughput
      lambda-service/          # function + alias "live" + log group (retention) + DLQ + least-privilege role
      http-api/                # API from gateway.openapi.json, stage throttles, JWT + Lambda authorizers, custom domain
      websocket-api/           # routes, authorizer, stage, custom domain
      cognito/                 # user pool, Google IdP, app client, groups, triggers
      spa-cdn/                 # S3 + CloudFront + OAC + CloudFront Functions (SPA fallback, /v1/public rewrite) + cache policies
      observability/           # alarms, dashboard, SNS topic, budgets, cost anomaly monitor
    envs/
      staging/ prod/           # compose modules; tfvars hold artifact versions
src/                           # Vue SPA (stays); src/services/api.ts wraps @courtmastr/api-client
functions/                     # Firebase functions: frozen at Phase 1, deleted in Phase 6
```

**Lambda granularity.** We deploy one Lambda per tag, not one per operation and not a single monolith.
- Per tag gives least-privilege IAM per area. For example, `uploads` gets S3 presign and `bug-reports` gets SSM for the GitHub token.
- Cold starts stay isolated, and the hot `match-commands` function never loads report code.
- There are about 30 functions with no fixed cost.
- `match-commands` gets 1024 MB, because brackets-manager UoW work is CPU-bound and arm64 duration is cheap. The rest get 512 MB.

### 4.4 Authentication and authorization model

**Principals:**

| Principal | Credential | Verified by | Carries |
|---|---|---|---|
| Signed-in user | Cognito access token (JWT) | API Gateway **JWT authorizer** (issuer, audience, expiry, signature), at no extra cost | `sub`, `cognito:groups` (only `admin` is meaningful) |
| Volunteer scorer or check-in | Opaque HMAC token from `POST /public/volunteer-sessions` (PIN exchange) | **Lambda REQUEST authorizer**, cached 300 s by token | `tournamentId`, `role`, `sessionId`, `pinRevision`, `exp` |
| Kiosk | A check-in volunteer session issued in `kiosk` mode (staff enters the check-in PIN on the device and picks kiosk mode). The spec term is `volunteer:kiosk` (SEC-08) | Same Lambda authorizer | `tournamentId`, `role=checkin`, `mode=kiosk`, `sessionId`, `pinRevision`, `exp`. Accepted only by the `/kiosk/*` routes |
| Public | none (`security: []`, `/public/*` only) | none | IP-hash for rate limits |

HTTP API attaches **one authorizer per route**. So routes that accept a JWT *or* a volunteer token use the Lambda authorizer, which verifies Cognito JWTs with `aws-jwt-verify` as well as volunteer and kiosk tokens. Routes that accept only a JWT use the built-in JWT authorizer. The generated gateway config picks the authorizer from each operation's `security` list.

**Authority sources** (the server owns all of them; no client-writable field grants anything):

| Authz term (`x-courtmastr-authz`) | Source | Who can change it |
|---|---|---|
| `platform:admin` | Cognito group `admin` | Only `PUT /users/{userId}/platform-role` (platform admin), audited. The first admin is bootstrapped by Terraform/CLI from the owner-approved list (DDB Q3) |
| `org:admin`, `org:organizer` | `ORG#o / MEMBER#u` item | org admins and platform admins |
| `tournament:organizer`, `tournament:scorekeeper`, `tournament:checkin` | `TOURN#t / MEMBER#u` item (DDB section 1) | Organizers manage scorekeeper and checkin members. Only owners (`isOwner`), org admins and platform admins manage organizers (`/tournaments/{id}/members`) |
| `volunteer:scorekeeper`, `volunteer:checkin`, `volunteer:kiosk` | session token (with `mode`) + `VSESS#` item + current `pinRevision` | PIN rotation by organizers revokes all sessions |
| `self` | `sub` → `COGNITO#<sub>` link → internal `u` | n/a |

**Middleware order** (in every tag Lambda):
1. Build the principal from the authorizer context.
2. Pattern-validate path IDs.
3. Run the Ajv request validation.
4. Resolve `resource` from the template, for example `tournament:{tournamentId}` or `org:{body.orgId}`. `tournament-of-match:{matchId}` resolves through the match key.
5. Evaluate `anyOf`. Membership comes from `GetItem MEMBER#u`, cached in the warm container for 30 s; organizer implies scorekeeper and checkin. An org role applies to the org's tournaments.
6. Apply the rate limit (`x-courtmastr-rate-limit`, a DynamoDB counter).
7. Check idempotency and `If-Match`.
8. Run the handler.
9. Map errors to problem+json.
10. Write the audit entry inside the command transaction when the operation has `audit: true`.

The handler receives a typed, already-authorized context and never re-implements role checks. This replaces ARCH-10.

**Default deny.** If an operation has no `x-courtmastr-authz` entry in `authz.gen.ts`, the middleware returns 403. Codegen also fails the build.

**Sign-up and roles (SEC-01):**
- `POST /me` has no `role` field.
- The Post Confirmation trigger records only the `sub` → user link.
- New users have no group and no memberships.
- Creating a tournament requires `org:admin`, `org:organizer` or `platform:admin` on the target org, per the spec's `createTournament`.

**Membership changes (SEC-02):**
- `PATCH /tournaments/{id}` cannot touch members, slug or volunteer data, because those are separate items behind separate routes.
- A user cannot remove the last organizer of a tournament (409).
- Self-elevation is forbidden: a member cannot raise their own role.

**Volunteer PINs (SEC-05):**
- PINs are 6 to 8 digits, stored as a scrypt hash with a salt and an SSM pepper. There is no masked PIN.
- `PIN` and `PINIP` rate-limit buckets apply, with a 15-minute lockout and an organizer alert.
- Tokens last 2 h, are refreshable to 12 h, and are never persisted (SEC-04).

**Cognito specifics:**
- **Tier:** Essentials (about 10k MAU free; DDB section 11). Advanced security features are off, because they are paid.
- **Sign-in:**
  - Email + password through `USER_PASSWORD_AUTH`. The Migrate User trigger needs the plaintext password, so lazy migration rules out SRP until migration ends. After the migration window, switch the client to SRP.
  - Google through managed login with OAuth code + PKCE.
  - The Pre Sign-up trigger links a Google identity to an existing migrated email user (`AdminLinkProviderForUser`), so accounts do not split.
- **Tokens:**
  - Access token 1 h. Refresh token 30 days, rotation on.
  - The SPA keeps tokens in memory, plus a refresh token in IndexedDB. There is no `localStorage` token store. CSP is set on CloudFront.

### 4.5 Realtime design

The spec's `x-websocket` section and DDB section 7 define the protocol. This ADR decides the following:

- **Writes never go over the socket.** All commands use HTTP, where they are validated, authorized, idempotent and audited. The socket only pushes state.
- **Connect:**
  - `$connect` uses the Lambda authorizer. The token comes in the `token` query parameter, because browsers cannot set headers on WebSocket.
  - Accepted tokens are a Cognito JWT, a volunteer token or a public live ticket.
  - The result writes `WSCONN#<id>` with `{principal, kind, expiresAt}`.
  - The 2 h API Gateway connection cap is handled by client reconnect. The server closes with `4401` on token expiry.
- **Subscribe:**
  - `subscribe {channel}` authorizes the channel with the same `x-courtmastr-authz` evaluator, then writes `TOPIC#<channel> / CONN#<id>`.
  - Channels are `tournament/{tournamentId}` and `match/{tournamentId}/{matchId}` (spec names; the match channel carries the tournament so authorization needs no global match lookup). DDB topic keys use the same names.
- **Fan-out:**
  - The broadcaster consumes the stream with an event filter (`type IN [MatchState, Court, B_match]`) and a 1 s batch window.
  - It coalesces to the latest image per item and builds one envelope per tournament: a `Match` projection for staff and a `PublicMatch` projection for public tickets.
  - It queries `TOPIC#…` and posts with concurrency 50. It deletes the connection on `410 Gone`.
  - Failed batches go to an SQS DLQ after 3 retries, with `ReportBatchItemFailures` and bisect-on-error.
- **Ordering and resync:**
  - Envelopes carry the item `ver`, and clients drop events with `ver <= held`.
  - On reconnect or a detected gap, the client calls the REST delta endpoint (`GET .../matches?since=`, spec "Delta sync after a WebSocket reconnect") and then resumes.
  - Nothing depends on exactly-once delivery.
- **Public viewers:** the default is **polling CloudFront** (`manifest.json` every 5 s, `live.json` every 3 to 10 s). That costs about $0 to $3 per weekend, against about $9 more per 500 viewers for WebSocket (DDB section 11, Q1). The spec's `public-ticket` channel stays in the contract, off by a feature flag, for a possible "live court" view.
- **What stays non-realtime:** about 30 `onSnapshot` listeners shrink to 2 channels. Everything else (registrations, players, reviews, notifications, admin lists) becomes REST with refetch on navigation or focus (ARCH-07).

### 4.6 Offline and PWA scorer behavior

This replaces Firestore's IndexedDB persistence and `pending_score_events` (ARCH-03, COR-10, SEC-04, SEC-13).

1. **Service worker** (`vite-plugin-pwa`, already a dependency):
   - Fix the precache so `index.html` is precached and the navigation fallback works (TO-01).
   - Precache the scorer route chunks.
   - API GET responses for the scorer's assigned match use `NetworkFirst` with a 3 s timeout.
   - Public JSON uses `StaleWhileRevalidate`.
   - Never cache `/v1/*` writes or auth endpoints.
2. **ScoreOutbox** (`packages/api-client/outbox`, IndexedDB):
   - Each tap creates an event `{eventId: ULID, matchId, scope, seq, game, side, delta}`. It is written to IndexedDB **before** the UI updates optimistically.
   - The sender replays strictly in `seq` order per match, with one in-flight request per match and exponential backoff with jitter. Requests carry `Idempotency-Key: eventId`.
   - **Server semantics** follow DDB section 5.3. A duplicate returns 200 with current state, and the client drops the event. A conflict returns 409 with `lastSeq` and state; the client rebases by discarding the local optimistic state, reapplying server state, and showing a "score changed on another device" toast. A completed match returns 409 `MATCH_FINAL`; the event is dropped and the UI shows why.
   - **Replay triggers** are `online`, `visibilitychange` (foreground), app start and a 10 s timer while the queue is non-empty. Workbox Background Sync is used where available (Chromium). iOS Safari has no Background Sync, so foreground replay is the guaranteed path.
   - The outbox survives reloads. Events expire from it after 72 h, matching the idempotency TTL.
3. **UI rules:**
   - A visible "N points pending sync" badge.
   - Every failed or rejected event surfaces through `notificationStore.showToast` (UI-01, CP-005).
   - Score buttons have an in-flight guard per tap (UI-02).
   - Undo is disabled while entry is locked (UI-06).
   - "Complete match" needs an empty outbox for that match, and is otherwise disabled with a reason.
4. **Auth while offline:**
   - A volunteer token that expires offline stays in memory. Queued events wait, and on reconnect the scorer re-enters the PIN.
   - The outbox is keyed by tournament and match, not by token, so it survives re-auth.
   - Staff JWTs refresh silently when online.
5. **Server-side rule authority:**
   - `packages/domain/scoring` runs in the client for optimistic display and in Lambda for authority.
   - The server decides game and match completion. `/complete` re-validates the whole result (ARCH-03).

### 4.7 Local development and test story

The goal is that **every Playwright persona runs with no AWS account and no network**.

| Concern | Local implementation | Why |
|---|---|---|
| DynamoDB | **DynamoDB Local** (Docker `amazon/dynamodb-local`, pinned tag), table and GSIs created from the same Terraform-exported schema JSON (`infra/terraform/aws/modules/dynamodb-table/schema.json`) | Real conditional writes, transactions and Streams |
| HTTP API | **`services/api/dev/server.ts`**, a Node `http` shim. It loads `routes.gen.ts` and `authz.gen.ts`, turns each request into an `APIGatewayProxyEventV2`, runs the **same authorizer and handler code** in-process, and returns the result. It listens on `:3010`, and Vite proxies `/v1` to it | Same code path as prod except the gateway itself |
| JWT | **Auth stub** (`services/api/dev/auth-stub.ts`). It has a local RS256 keypair and a JWKS endpoint, and issues Cognito-shaped tokens (`sub`, `cognito:groups`, `token_use`, `iss=http://localhost:3010/dev-idp`) for named personas. The shim verifies them with `aws-jwt-verify` pointed at the local issuer | Cognito is not available in LocalStack Community. Real Cognito is covered by staging smoke tests |
| WebSocket | The shim also serves `ws://localhost:3010/ws`. It runs the real `$connect`, `subscribe` and `$disconnect` handlers and gives them a `PostToConnection` adapter that writes to the local socket | Same handlers |
| Streams | **Stream pump** (`services/api/dev/stream-pump.ts`). It polls DynamoDB Local's stream (`DescribeStream` / `GetRecords`), applies the same event filters as Terraform, and invokes broadcaster and projector in-process | Same consumers, same filters |
| S3 | A filesystem adapter by default. The projector writes `./.local/s3/public/...`, which Vite serves at `/v1/public/*` through the same rewrite rules as the CloudFront Function. **LocalStack (S3 only)** is used only by the presigned-upload contract tests | LocalStack only where needed |
| SSM | Env-var adapter in dev (`COURTMASTR_SSM__VOLUNTEER_PIN_SECRET=...` from `.env.local`, never committed) | |
| Seed | `npm run seed:local` drives **the API**, not the table, as a platform-admin persona. It creates orgs, tournaments, members, categories, registrations, brackets and scores. It replaces `scripts/seed` and the emulator snapshot tooling | Seeding exercises authz and validation |

**Proposed npm scripts** (names only; adding them is part of Epic E2):
- `dev:aws`: starts DynamoDB Local, the shim, the stream pump and `vite`.
- `seed:local`
- `test:contract`
- `test:authz`
- `e2e:local`: Playwright against the shim.
- `api:gen` and `api:lint`

**Playwright personas.** `e2e/auth.setup.ts` gets each persona's token from the auth stub (`POST /dev-idp/token {persona}`) and stores the storage state. The volunteer and kiosk personas go through the real PIN exchange (staff and kiosk mode). The personas are:
1. platform admin
2. org admin
3. org organizer
4. tournament organizer
5. tournament scorekeeper
6. tournament check-in
7. volunteer scorer (PIN)
8. volunteer check-in (PIN)
9. kiosk
10. registered player
11. authenticated stranger
12. anonymous public viewer

The concurrent-scorer spec (`e2e/concurrent-five-scorers.spec.ts`, currently not run; TO-07) runs against the outbox and 409 rebase path.

**Safety rails:**
- The shim and the auth stub refuse to start if `NODE_ENV=production`, if the DynamoDB endpoint is not `localhost`, or if AWS credentials for a non-local account are present.
- Dev-only modules are excluded from Lambda bundles by an esbuild `define` guard, and a CI check greps the built bundles for `dev-idp`.

**Test layers:**
- **Unit:** `packages/domain` and middleware, with Vitest, which already exists.
- **Handler integration:** against DynamoDB Local. This replaces the fully mocked "integration" tests (TO-06).
- **Contract and authz matrix:** see 4.2.
- **E2E:** Playwright on the local stack.
- **Staging smoke:** real Cognito, real API Gateway, and one scripted tournament.

### 4.8 CI/CD changes

**Identity.** GitHub Actions uses **OIDC to AWS** (`aws-actions/configure-aws-credentials`). The roles are created by `infra/terraform/aws/bootstrap`:

| Role | Trust condition | Permissions |
|---|---|---|
| `gha-plan-<env>` | `repo:<owner>/<repo>:pull_request` and `:ref:refs/heads/master` (no forks) | Read-only plus state read. Used for `terraform plan` |
| `gha-deploy-staging` | `repo:<owner>/<repo>:environment:staging` | Apply in staging, write artifacts bucket |
| `gha-deploy-prod` | `repo:<owner>/<repo>:environment:prod` (GitHub Environment with required reviewer) | Apply in prod |

There are no long-lived AWS keys in GitHub secrets.

**Pipeline** (it extends `.github/workflows/ci-cd.yml` and keeps `detect-changes`):

| Job | Trigger | Steps |
|---|---|---|
| `api-contract` | `api/**` or any codegen consumer changed | `api:lint` (Spectral), `oasdiff breaking` vs base, `api:gen` + drift check |
| `ci` (existing) | always | lint, unit tests, type-check, SPA build, Lambda bundles (esbuild) |
| `contract` | `api/**`, `services/**`, `packages/**` | DynamoDB Local service container, `test:contract`, `test:authz` |
| `e2e-local` | `src/**`, `services/**`, `packages/**`, `e2e/**` | `dev:aws` in CI, `seed:local`, Playwright Chromium personas (TO-02) |
| `terraform` | `infra/terraform/aws/**` **or** any Lambda bundle change | `fmt -check`, `validate`, `tflint`, `plan` for staging (and prod on `master`), with the plan posted as a PR comment. This closes TO-03 and TO-09. State lives in an S3 backend with native S3 locking (`use_lockfile`, Terraform ≥ 1.10), so no DynamoDB lock table is needed |
| `release` (CI-owned, `master` only) | merge to `master` | See below |

**Release path.** It stays CI-owned. `release:plan` and `release:deploy` are re-pointed, not replaced:
1. Semantic-release computes the version. This is the existing `release:plan` logic.
2. Lambda zips are built once and uploaded to `s3://courtmastr-artifacts/<sha>/<fn>.zip`. The SPA is uploaded to `s3://courtmastr-spa-<env>/releases/<version>/`.
3. `terraform apply` runs on **staging** with `artifact_version=<sha>` and `spa_release=<version>`. Terraform publishes new Lambda versions, moves the `live` alias, and moves the CloudFront origin path. Infra and code versions are therefore both in IaC (AGENTS.md section 4).
4. A staging smoke test runs: health, sign-in with a real Cognito test user, create a tournament, score points over HTTP and WebSocket, and check that the public `live.json` updates.
5. `terraform apply` runs on **prod**, behind the GitHub Environment approval.
6. A prod post-deploy smoke test runs, read-only plus a synthetic tournament in a hidden test org (TO-11).
7. CI updates `docs/deployment/LAST_DEPLOY.md` and creates the GitHub Release, as today.

**Rollback.** A `workflow_dispatch` "rollback" job re-applies Terraform with the previous release's `artifact_version` and `spa_release`. The release metadata records both. Aliases and the origin path switch in seconds, and no rebuild is needed. DynamoDB changes are additive-only within a minor version, so a code rollback never needs a data rollback. Destructive schema changes need an ADR.

**Firebase jobs.** The Firebase deploy job stays until cutover. After that it is removed, and `firebase-tools` is uninstalled from CI (TO-13).

### 4.9 Observability and cost guardrails

| Area | Choice | Cost note |
|---|---|---|
| Logs | Powertools Logger, JSON. Fields: `requestId`, `operationId`, `principalKind`, `tournamentId`, `matchId`, `latencyMs`, `outcome`. No PII and no tokens (a redaction list lives in the logger config). Retention: 14 days in staging, 30 days in prod | About $0.25 per weekend (DDB section 11) |
| Metrics | Embedded Metric Format, so there are no `PutMetricData` calls. Metrics: per-operation count, errors and latency, `ConditionalCheckFailed` by operation, idempotent replays, outbox 409 rebases, WebSocket posts and gone-connections, projector lag (stream record age to S3 write) | Pay-per-use. Custom metrics are billed per metric-month, so dimensions are kept to `operationId` and `env` |
| Tracing | X-Ray off by default, with a 5% sampling toggle per function through Terraform for incident debugging | Within the free tier at our volume |
| Alarms (SNS email) | HTTP API 5xx > 1% over 5 min. Lambda errors on `match-commands`, broadcaster or projector. DynamoDB `ThrottledRequests` > 0 or `SystemErrors`. Stream `IteratorAge` > 30 s. DLQ depth > 0. Authorizer error rate. Cognito trigger failures | About 8 to 10 alarms ≈ $0.80 to $1.00/month (a bit above DDB's 5-alarm estimate) |
| Budgets | AWS Budgets (2 free): monthly $10 actual and $5 forecast. Cost Anomaly Detection (free) on the account. On-demand **max throughput** on the table and GSIs (DDB section 2: 2,000 RRU/s and 500 WRU/s) as a hard ceiling. Lambda reserved concurrency caps on public-command functions (for example 20), which hard-caps a runaway bill | $0 |
| Dashboards | One CloudWatch dashboard per env | First 3 dashboards free |
| Synthetic checks | A scheduled GitHub Actions job (every 15 min on event weekends, daily otherwise) hits `/public/health` and a canary public page. CloudWatch Synthetics is not used (it is billed per run) | $0 |
| Runbooks | `docs/runbooks/aws/` (proposed): stream backlog, DLQ redrive, PIN lockout, Cognito migration failures, rollback | |

---

## 5. Cost model

All figures come from DDB section 11. They are approximate us-east-1 list prices from late 2026 and must be checked before a budget is committed.

| Scenario | Assumptions | DynamoDB | Lambda | API GW (HTTP + WS) | CloudFront + S3 | Cognito | CloudWatch + alarms | **Total** |
|---|---|---|---|---|---|---|---|---|
| **Idle month** | No live event; about 50 tournaments of history; 0.5 GB table; 5 GB S3 | $0.10 (PITR; storage inside the free 25 GB) | ≈ $0 | ≈ $0 | $0.12 | $0 | $0.55 to $1.00 | **≈ $0.80 to $1.30** (+$0.50 if Route 53 hosts DNS) |
| **Tournament weekend** | 2 × 10 h, 300 matches, 20 courts, about 50 staff WebSocket connections, 500 public viewers polling `live.json` every 10 s | $0.28 (≈150k WRU + 1.5M RRU) | $0.08 (≈ $0 in the free tier) | $0.12 + $0.62 | $3.05 + $0.14 (≈ $0 inside CloudFront's 10M requests / 1 TB free tier) | $0 (< 10k MAU) | $0.25 | **≈ $4.50 list; ≈ $1.50 after free tiers** |
| Weekend, public on WebSocket (DDB Q1) | as above | | | +≈ $9.20 (messages dominate) | | | | **≈ $13.70 list** |
| Optional: CloudFront + WAF in front of the API (DDB Q9) | fixed | | | | | | | **+≈ $8/month** |

**Fixed costs we avoid on purpose** (DDB section 11): NAT (~$33/month), VPC endpoints (~$7/month each), WAF ($5 + $1 per rule), customer-managed KMS ($1/month), Secrets Manager ($0.40/secret; we use SSM SecureString, which is free), OpenSearch Serverless (minimum OCUs), provisioned concurrency, and provisioned DynamoDB capacity.

**One-time migration costs:**
- DynamoDB `ImportTable` at $0.15/GB, so cents.
- Data transfer from GCS to S3, under 10 GB, so cents to about $1.
- Firebase stays read-only for 30 days on its current plan.

---

## 6. Migration and cutover plan

### 6.1 Principles

- There is no dual-write. Firebase and AWS are never both writable for the same data (DDB section 10.2). Dual-write would recreate the consistency bugs we are removing.
- "**Dual-run**" here means a **shadow read-parity run**:
  - Every night during Phase 4, the ETL backfills a fresh prod Firestore snapshot into `courtmastr-staging-shadow`. The ETL is read-only on Firebase.
  - The projector builds the public read models.
  - A parity checker compares them with Firebase's published `public-snapshots/{t}/latest.json` and with direct Firestore reads. It checks match states, winners, standings, court assignments and registrations.
  - Two consecutive clean nights are a go/no-go gate.
- The **backfill is deterministic** (same keys every run) and **rerunnable**. A failed run discards the imported table and never patches it (DDB section 10.2 step 10).
- **Cutover happens in a quiet window**, with no tournament live and none in the next 7 days, so that a rollback cannot lose event-day data.

### 6.2 Steps

| # | When | Step | Exit criteria |
|---|---|---|---|
| 1 | Phase 4 | **Rehearsal 1** in staging, from a prod snapshot. Run the full DDB section 10.2 procedure: freeze simulation, extract, transform, validate, `ImportTable`, enable Streams/TTL/PITR, projector, verify | All blocking validators pass. Every public page renders from S3 |
| 2 | Phase 4 | **Owner reviews the role report.** List every `users.role ∈ {admin, organizer}` and every `organizerIds` entry, and approve or deny each one (DDB Q3). Global `scorekeeper` users get no automatic access (DDB Q2) | Signed-off list committed as ETL input, with no PII in git (store it in the S3 migration bucket) |
| 3 | Phase 4 | **Shadow dual-run**, nightly for at least 2 weeks. Include one real weekend event on Firebase with nightly parity | 2 consecutive clean parity runs, including the post-event snapshot |
| 4 | Phase 4 | **Rehearsal 2**, timed end to end, including Cognito lazy migration with test accounts (password and Google) and the storage copy | Total freeze duration under 2 h. The runbook is updated |
| 5 | T-7 d | Announce the maintenance window. Lower DNS TTLs to 60 s. Build and deploy the AWS release to prod with the SPA pointing at AWS, but do not route DNS to it yet | Prod smoke passes on an internal hostname |
| 6 | T-0 | **Freeze.** With owner approval, deploy read-only Firestore rules and storage rules. This is the one sanctioned rules change, and AGENTS.md section 4 requires instruction for it. Wait until `pending_score_events` is empty | Rules deployed. Queue empty |
| 7 | T+0:10 | **Extract → transform → validate → `ImportTable`** into `courtmastr-prod-<runId>`. Point the Lambdas at it by Terraform variable. Enable Streams, TTL, PITR and deletion protection. Run the projector for all public tournaments. Run the verification script | Counts and sampled deep equality pass |
| 8 | T+1:00 | **Switch DNS** (app, api, ws) to CloudFront and API Gateway custom domains. The SPA build is AWS-only | Prod smoke: login (password and Google), create tournament, score, public page |
| 9 | T+1:30 | **Unfreeze on AWS.** Firebase stays read-only (rules unchanged after the freeze) | Monitoring is green for 1 h |
| 10 | T+30 d | **Decommission**: delete `functions/`, the Firebase SDK, emulator tooling and GCP Terraform roots (`infra/terraform/{bootstrap,platform,deploy}`), after a final Firestore export to cold storage. Cognito lazy migration then switches to forced reset for stragglers (DDB Q10, about 90 days) | Owner sign-off |

### 6.3 Rollback

| Window | Trigger (any one) | Action | Data impact |
|---|---|---|---|
| During the freeze (steps 6 to 8) | A validator fails, the import fails, or prod smoke fails | Abort. Restore the normal Firestore rules. DNS has not moved | None. Firebase was the writer of record and was only frozen |
| T+0 to T+72 h | Sev-1 that cannot be fixed forward: data corruption, auth failure for more than 5% of sign-ins, or scoring unavailable for more than 15 min | Point DNS back to Firebase Hosting. Restore the normal Firestore rules. Run a **reverse delta export** (`services/migrate/reverse-delta.ts`, proposed): AWS items with `updatedAt > cutoverAt` are written back to Firestore for the entities that changed (tournaments, registrations, match states, check-ins). This is a scripted best effort, and the owner reviews it | Writes made on AWS after cutover are replayed. Anything the script does not cover must be re-entered by hand. This is why the quiet window matters |
| T+72 h to T+30 d | Same triggers | Fix forward by default. Rolling back means the reverse delta plus manual reconciliation, and is an owner decision | Possible loss of post-cutover writes outside the delta script's scope |
| Code-only regressions (any time) | A release regression | CI rollback job: previous Lambda versions and SPA prefix (4.8) | None |

### 6.4 Exposure until cutover

The owner chose not to hotfix the security P0s on the current stack. So **SEC-01, SEC-02 and SEC-03 stay exploitable in production until step 8**. The same applies to the P1s on Firebase: SEC-04 to SEC-07 and SEC-09 to SEC-12. This plan contains the risk at cutover in five ways, and none of them need any Firebase code or rules change before the freeze:
1. `users.role` is **not trusted**. Only owner-approved users become admins or organizers in AWS (step 2).
2. `pinRevision` is bumped for every tournament, which kills every existing volunteer token. PINs move to hashes.
3. Email and org-slug indexes are **rebuilt** from source entities, not copied, and collisions are reported (SEC-10).
4. Public snapshots are **regenerated** by the projector, not copied (SEC-11).
5. The shadow parity run (step 3) flags tournaments whose `organizerIds`, bracket results or snapshot JSON differ from what the audit trail supports, as possible tampering. The owner then reviews them.

**Recommended, and the owner's call:** a read-only detection script against prod, run weekly until cutover. It lists `users` whose role is admin or organizer and were created since the audit, `tournaments` whose `organizerIds` changed, and `public-snapshots` written by non-organizers. It changes nothing.

---

## 7. Consequences

**Positive:**
- **Structural:** clients cannot reach the data store, and authorization lives in one place, driven by the contract. Every P0/P1 security finding is designed out rather than patched (section 8 mapping, and DDB section 9).
- Correctness bugs from non-atomic writes go away. Completion, advancement, court release and audit are one conditional transaction, and scoring is an atomic, ordered increment.
- Cost is about $1 for an idle month and about $1.50 to $4.50 for a tournament weekend. The public audience is served from CDN cache, so viewer count barely moves the bill.
- One IaC (Terraform), OIDC-only CI, versioned releases with instant rollback, and real monitoring and budgets.
- A generated, typed client removes the 2000-line god stores' reasons to exist (ARCH-06, ARCH-11).

**Negative / costs:**
- Large effort: about **40 engineer-weeks**, with a critical path of about 20 to 24 weeks (section 8). For all of that time the Firebase P0s stay open (6.4).
- We now own an offline outbox, WebSocket reconnect and resync, a brackets-manager storage adapter, an ETL and a local runner. These are new code with new failure modes, mitigated by contract, authz-matrix and e2e tests in CI.
- Single-table DynamoDB needs discipline. New cross-tournament queries need a GSI decision, and analytics beyond the read models need an export, for example an on-demand DynamoDB export to S3 queried with Athena, which is pay-per-query.
- Cognito migration friction: lazy migration forces `USER_PASSWORD_AUTH` for about 90 days, Google accounts must be linked, and stragglers get a forced reset.
- Several new dependencies (4.2) need owner approval.
- AWS lock-in replaces Google lock-in. This is mitigated by keeping `packages/domain` pure and the contract portable.

**Neutral:**
- The Vue 3 + Vuetify + Pinia SPA stays. Stores are rewritten against the client, not replaced.
- `participant.name` stays the registration ID, and bracket IDs are preserved exactly (DDB section 0.5).

### 7.1 Spec and design reconciliation required before codegen

`api/openapi.yaml` and DDB were drafted in parallel and disagreed in these places. R1 to R8 were applied to both files in the independent review of 2026-11-26, and R9 to R14 were found and applied in the same review. Epic E0 still owns the CI checks that keep them aligned (Spectral rules for `x-courtmastr-authz`, `x-courtmastr-cache.objectKey` and the key names).

| # | Topic | `openapi.yaml` says | DDB says | Proposed resolution |
|---|---|---|---|---|
| R1 | Membership key | `PK TOURNAMENT#id, SK MEMBER#sub` | `TOURN#t / MEMBER#u` (internal `u`, not `sub`) | **DDB wins.** The data layer owns keys. Update the spec description |
| R2 | Membership roles | `tournament:organizer/scorekeeper/checkin` | adds `owner` | Keep the spec's 3 terms. Store `owner` as `organizer` + `isOwner: true`, used only by the last-organizer and transfer rules |
| R3 | Platform groups | only `admin` grants authority | groups `platform-admin`, `organizer` | **Spec wins.** Platform authority is the `admin` group only. Organizer authority comes from org and tournament membership |
| R4 | Idempotency window | 24 h | 72 h | **72 h**, because an offline outbox may last across a weekend. Update the spec |
| R5 | `/points` concurrency | `If-Match` required | `seq`/`lastSeq` + `eventId` conditions | **DDB wins for `/points`**, since an offline outbox cannot know the latest version. Make `If-Match` optional on `scorePoint`, require `seq` + `Idempotency-Key`, and keep `If-Match` for other match commands |
| R6 | WAF | "WAF rate-based rules on /public/*" | no WAF by default (Q9) | Default to no WAF. Edit the spec text to "stage throttles + DynamoDB counters; WAF optional" |
| R7 | Public GETs | `/public/*` GET routes on the API host | public pages make zero API or table calls | `/v1/public/*` **GET** routes are served by CloudFront from S3 read models, with a CloudFront Function rewriting the path to the object key. Only public **commands** (live-tickets, volunteer-sessions, reviews) and `/public/players` search (GSI3, CloudFront-cached for 60 s) reach Lambda. The spec stays the contract for both |
| R8 | WebSocket limits and names | 20 subscriptions per connection, channels `tournament/{id}`, `match/{id}` | 10 topics, `tourn:t`, `court:t:id` | Spec names. A limit of **10**. A court display subscribes to `tournament/{id}` and filters by court. The match channel becomes `match/{tournamentId}/{matchId}` (R9) |
| R9 | Match addressing | opaque `matchId` "globally unique", no scope in any route; WebSocket `tournament-of-match:{matchId}` | MatchState keyed by `<scope>#MS#<bracketId>`; `/complete?scope=` | Add a `MatchRef` item `TOURN#t#BRKT / MREF#<apiMatchId>` → `{scope, bracketMatchId}` (DDB AP28), deterministic ids for migrated matches, and a tournament-scoped match channel. brackets-manager ids repeat per category, so the raw id cannot be the API id |
| R10 | Game completion | `/points` "decides game and match completion" | points never close a game; client calls `/complete` | Keep the app's explicit "Complete game" step: new `completeGame` operation. `/points` only increments and reports `gameCompletable`; `completeGame` runs the DDB 5.1 transaction when it decides the match |
| R11 | Kiosk credential | `volunteer:checkin` session | "kiosk token" | `VolunteerSessionMode` `staff`/`kiosk` and authz term `volunteer:kiosk`, accepted only by `/kiosk/*` routes (SEC-08) |
| R12 | Tournament member management | any `tournament:organizer` can add or remove any member, including other organizers | `owner` role required | `isOwner` on organizer memberships. Organizers manage scorekeeper and checkin members; organizer changes need an owner, org admin or platform admin (SEC-02) |
| R13 | Public read models | `x-courtmastr-cache.origin: lambda`, cache key includes the query string | zero API and table calls | `origin: s3-readmodel` with an `objectKey` per route, query strings dropped from the cache key (except `levelId` and `when`), and the projector writes the stable-name objects (DDB section 8). Slug-less tournaments get a slug, and `public/tid/<id>.json` maps legacy id-based public, overlay and OBS URLs |
| R14 | PIN lockout numbers, session TTL | 5 per IP+tournament+role, 20 per tournament+role; token refreshable to 12 h | 30 per tournament, 10 per IP; `VSESS` TTL 2 h | 5 / 10 / 20 per 15 min (PINIPT, PINIP, PIN); `VSESS` TTL follows `refreshableUntil` (12 h) |

---

## 8. Phased implementation backlog

Sizes assume one senior engineer with agent help: **S** ≤ 1 week, **M** 1 to 2 weeks, **L** 2 to 4 weeks, **XL** 4 to 6 weeks. In engineer-weeks: E0 1.5, E1 3, E2 3, E3 3, E4 2, E5 5, E6 6, E7 3, E8 6, E9 3, E10 1, E11 3, E12 1.5, for a total of about 41.

**Critical path:** E0 → E2 → E6 → E8 → E11 → E12, about 21 weeks plus slack. E1, E3, E4, E5, E7, E9 and E10 run in parallel where staffing allows.

| Phase | Epic | Size | Scope | Depends on |
|---|---|---|---|---|
| **0. Contract** | **E0 Contract tooling and spec reconciliation** | M | npm workspaces. Spectral rules (4.2). `api:gen` (types, Ajv standalone, authz table, routes, gateway JSON, client). oasdiff gate. CI checks that keep R1 to R14 aligned. Dependency approval | Owner approves dependencies |
| **1. Foundations** | **E1 AWS infra baseline (Terraform)** | L | `aws/bootstrap` (state, OIDC roles, artifacts). Modules from 4.3. Staging env. CI `terraform` job with plan comments. Remote state | E0 (gateway JSON) |
| | **E2 API runtime core and local runner** | L | Middleware chain (4.4), data layer, key builders, idempotency, rate-limit counters, problem+json, Powertools. `dev/` shim, auth stub, stream pump, DynamoDB Local, `seed:local` skeleton | E0 |
| | **E4 Domain package extraction** | M | Move scoring rules, completion, validation, standings, scheduling and day-key logic into `packages/domain`, with their tests. The SPA imports them from there. Behavior does not change | none (can start now) |
| **2. Identity** | **E3 Identity and access** | L | Cognito pool, Google IdP, triggers (pre-signup link, post-confirmation, migrate-user). `/me`. Admin group routes. Org and tournament member routes. Volunteer PIN hashing, sessions, Lambda authorizer, lockout. Kiosk tokens | E1, E2 |
| **3. Domain services** | **E5 Tournament workspace APIs** | XL | Tournaments, categories, levels, courts, players (public/PII split), registrations (+RegLink), check-in (CHECKIN items, If-Match), merge requests (leased state machine), reviews, bug reports (SSM token, sanitizing), uploads (presigned S3), orgs (field allow-lists), feeds, announcements, reports | E2, E3 |
| | **E6 Bracket and match command service** | XL | `DynamoUnitOfWorkStorage` for brackets-manager. Generate, regenerate and delete brackets (lease path over 100 items). Pool → elimination, level brackets. `/points`, `/scores`, `/start`, `/complete`, `/walkover`, `/corrections`, `/reset` (DDB section 5.1/5.3). Court assignment and auto-assign (5.2). Server scheduling. Delete the client bracket path | E2, E4 |
| | **E7 Realtime and public read models** | L | WebSocket API and handlers, broadcaster, projector (allow-list serializers from `Public*` schemas), S3 layout, CloudFront Function rewrite, live tickets behind a flag, stats job trigger | E1, E2, E6 (stream shapes) |
| **4. Client** | **E8 SPA migration to the API** | XL | `src/services/api.ts` on the generated client. Split `matches.ts` and `tournaments.ts` into per-resource stores. RealtimeClient. ScoreOutbox + PWA fixes (4.6). Replace every Firestore listener. Remove `firebase` from `src/`. Public views read S3 models. Fix public-page UI P1s while rewiring those views (AGENTS.md section 14 rules) | E5, E6, E7 |
| | **E9 Test gates** | L | Handler integration tests on DynamoDB Local. Contract and authz-matrix suites. Playwright personas on the local stack in CI (fix the 17 failing specs or quarantine them with owner sign-off; wire the 2 orphaned specs). Remove fixed sleeps. Staging and prod smoke. Coverage thresholds incl. `services/` and `packages/` | E2 onward, continuous |
| | **E10 Observability and cost guardrails** | S | Alarms, budgets, anomaly monitor, dashboard, log retention, max-throughput caps, reserved-concurrency caps, runbooks | E1 |
| **5. Migration** | **E11 ETL, rehearsals and shadow dual-run** | L | `services/migrate` (DDB section 10): extract, transform, validators, role report, Cognito migration, storage copy, parity checker, reverse-delta script, rehearsals 1 and 2, nightly shadow | E5, E6, E7 |
| **6. Cutover** | **E12 Cutover and decommission** | M | Steps 5 to 10 of 6.2. Remove `functions/`, Firebase SDK, emulator tooling, GCP Terraform and the Firebase CI job. Update AGENTS.md commands and collection rules (owner-approved) | E8, E9, E11 |

### 8.1 Every P0/P1 audit finding mapped to the epic that fixes it

| ID | Sev | Finding (short) | Fixed in | How |
|---|---|---|---|---|
| SEC-01 | P0 | Self-granted admin through the users doc | **E3** | No `role` in any create body. Platform role is a Cognito group changed only by an admin route. The ETL ignores `users.role` and uses the owner-approved list |
| SEC-02 | P0 | Any organizer can take over any tournament | **E3** (+E5) | `MEMBER#u` items behind member routes. Tournament PATCH is allow-listed and cannot touch members, slug or volunteer data |
| SEC-03 | P0 | `advanceWinner` is unauthenticated | **E6** | There is no advance endpoint. Advancement happens only inside the authorized `/complete` transaction, and the winner must be a participant |
| ARCH-01 | P0 | No API boundary; raw SDK re-exported | **E8** (+E0) | The SPA uses only the generated client. A lint ban on `firebase/*` and `@aws-sdk/*` in `src/` |
| ARCH-02 | P0 | Winner advancement on the client | **E6** | brackets-manager runs only in Lambda through the DynamoDB UoW adapter. The client bracket path is deleted |
| ARCH-03 | P0 | Score writes and the completion rule on the client, plus a separate volunteer queue | **E6** (+E4, E8) | Server-side atomic increments and completion rule (shared `packages/domain`). One HTTP path for staff and volunteers. The outbox replaces `pending_score_events` |
| SEC-04 | P1 | Session tokens publicly readable | **E3** | Tokens are never persisted. They travel only in the `Authorization` header. A `VSESS` item holds the id and revision |
| SEC-05 | P1 | PIN brute force | **E3** | 6 to 8 digits, scrypt + pepper, no mask, RL buckets + lockout + alert |
| SEC-06 | P1 | Global scorekeeper can score anywhere | **E3** + **E2** | Scorekeeper is a per-tournament membership. The authz middleware checks it per route |
| SEC-07 | P1 | Callables check the global role only | **E2** (+E6) | `x-courtmastr-authz` resource-scoped evaluation on every route. The authz-matrix test guards it (E9) |
| SEC-09 | P1 | Public PII; all profiles readable | **E5** (+E7) | `PII#` items behind organizer or owner routes. GSI3 INCLUDE projection. `Public*` allow-list serializers in the projector |
| SEC-10 | P1 | Email and slug index hijack | **E5** | `EMAIL#`, `OSLUG#` and `TSLUG#` claims are server-only conditional puts inside the owning transaction. The ETL rebuilds them |
| SEC-11 | P1 | Anyone can overwrite public snapshot JSON | **E7** | Only the projector's IAM role can write `public/*`. Organizers trigger publishing but never write the files |
| SEC-12 | P1 | Unvalidated creates bypass approval | **E5** | Closed request schemas (Ajv). Server-set `status`. Activities and audit entries are server-written only |
| COR-01 | P1 | Reversal hits every match of the participant | **E6** | Downstream subtree from bracket links only. 409 if downstream is in progress. One transaction |
| COR-02 | P1 | Out-of-order events reopen completed matches | **E6** | `lastSeq` strict ordering. Completed is final in the condition expression |
| COR-03 | P1 | `updateMatch` not idempotent or transactional | **E6** | Idempotency record as item #1 of `TransactWriteItems` |
| COR-04 | P1 | Failed advancement only logged | **E6** | Advancement is in the same transaction as completion. On failure, nothing commits and the client gets 409/5xx |
| COR-05 | P1 | Rally scoring rewrites the scores array from local state | **E6** (+E8) | Server `SET score = score + :delta`. The client sends deltas only |
| COR-06 | P1 | Court double-assignment | **E6** | Conditional transaction on court + match (DDB section 5.2) |
| ARCH-05 | P1 | Client-side scheduling with batch writes | **E6** (+E4) | Scheduling algorithm in `packages/domain`, executed by the Scheduling tag Lambda |
| ARCH-06 | P1 | 2135-line `matches.ts` god store | **E8** | Split into per-resource stores over the generated client. Realtime lives in `RealtimeClient` |
| ARCH-07 | P1 | Listener fan-out plus refetch storms | **E7** (+E8) | 2 WebSocket channels. Coalesced broadcasts. REST refetch elsewhere |
| ARCH-08 | P1 | Public pages on admin-grade listeners | **E7** | Every public page reads CloudFront-cached S3 read models |
| ARCH-09 | P1 | Components query Firestore directly | **E8** | Lint ban. Components call stores only, and stores call the client only |
| ARCH-10 | P1 | Authz in rules plus client checks | **E2** | One middleware driven by `x-courtmastr-authz`. Default deny. Generated authz-matrix tests |
| UI-01 | P1 | Public scorer silently drops failed writes | **E8** | Outbox surfaces every rejection through `showToast`, plus a pending badge |
| UI-02 | P1 | No in-flight guard on scoring | **E8** | Per-tap in-flight guard plus the idempotency key |
| UI-03 | P1 | Purple-blue gradient + glow on category chip | **E8** | Fixed while rewiring public views to S3 models, under AGENTS.md section 14 rules (impeccable `/colorize`) |
| UI-04 | P1 | Dark snapshot text fails WCAG AA | **E8** | Same public-view rewrite (impeccable `/access`) |
| TO-01 | P1 | Service worker fallback breaks install | **E8** | Precache `index.html`. Scorer route precache (4.6) |
| TO-02 | P1 | CI has no e2e or backend tests | **E9** | `contract`, `e2e-local` and authz jobs in CI |
| TO-03 | P1 | Rules or index-only changes never deploy; infra unchecked | **E1** (+E9) | Terraform job runs on `infra/**` and bundle changes. Deploy is a Terraform apply, so nothing is out-of-band |
| TO-04 | P1 | No rules tests | **E9** | Superseded: there are no rules. The generated authz-matrix test is the replacement |
| TO-05 | P1 | Cloud Functions untested | **E9** | Handler integration tests on DynamoDB Local for every command path |

P2/P3 findings also land in these epics:
- **E3:** SEC-08 (kiosk tokens).
- **E2:** SEC-13 (authorizer before compute) and SEC-14 (rate limits).
- **E5:** SEC-14 (sanitizing and SSM), SEC-15, COR-07, COR-12 and COR-13.
- **E6:** COR-08, COR-09, COR-14 and ARCH-04.
- **E4:** ARCH-14 (moves to E7 read models where precomputed).
- **E8:** ARCH-11, ARCH-12, ARCH-13 and the UI-05 to UI-15 items touched during the rewrite.
- **E12:** COR-15 (deleted, since date-keyed check-ins need no reset) and ARCH-15 (dead functions removed).
- **E9:** TO-06, TO-07, TO-08 and TO-14.
- **E1:** TO-09.
- **E10:** TO-10.
- **E1/E8:** TO-11 (release and rollback) and TO-12 (bundle, sourcemaps off public hosting).
- **E12:** TO-13.
- **E8:** TO-15 (debug pages excluded from the SPA bucket).

---

## 9. Decisions needed from the owner

| # | Decision | Default proposed here | Blocks |
|---|---|---|---|
| O1 | Approve the new dependencies listed in 4.2 (AGENTS.md section 4) | Approve the listed set | E0 |
| O2 | AWS account structure and region: one account with staging and prod, or separate accounts (recommended, through AWS Organizations, $0), and which region | Separate staging and prod accounts, `us-east-1` | E1 |
| O3 | DNS: move to Route 53 (+$0.50/month) or keep the current DNS with CNAMEs | Keep current DNS | E1, E12 |
| O4 | Public live scores: CloudFront polling or public WebSocket (DDB Q1) | Polling. Public-ticket WebSocket behind a flag | E7 |
| O5 | Abuse protection: strict pay-per-use, or about $8/month for CloudFront + WAF in front of the API (DDB Q9) | No WAF | E1, E3 |
| O6 | Legitimate admin and organizer list; access for global scorekeepers (DDB Q2, Q3) | Owner-approved list. Scorekeepers re-invited by organizers | E11 |
| O7 | Password migration: lazy Migrate User trigger (Firebase Auth reachable for about 90 days) or forced reset (DDB Q10); and Google account linking | Lazy migration + auto-link by verified email | E3, E11 |
| O8 | Keep `revealVolunteerPin` (store ciphertext), or hash-only (DDB Q4) | Hash-only. Organizers rotate rather than reveal | E3 |
| O9 | Approve the one-time read-only Firestore rules deploy for the cutover freeze (AGENTS.md section 4) | Approve for the freeze window only | E12 |
| O10 | Cutover window and rollback policy: quiet window with no event for 7 days, the 72 h reverse-delta rollback, and fix-forward after that | As proposed | E11, E12 |
| O11 | Interim P0 exposure: accept SEC-01/02/03 staying open until cutover (about 5 to 6 months on the critical path), and whether to run the read-only weekly tamper-detection script (6.4) | Run the script. Revisit the hotfix decision if the timeline slips past an agreed date | now |
| O12 | Spec/design reconciliations R1 to R14 (7.1), already applied to the drafts | Accept as applied | E0 |
| O13 | Retention: log retention, notification, activity and idempotency TTLs, per-point dispute log (DDB Q7) | Logs 30 days in prod. Idempotency 72 h. Notifications 90 days. No per-point log | E2, E5 |
| O14 | Data that may not exist: `audit_logs`, `alerts`, `announcements` in prod (DDB Q5), and legacy tournament-root `match_scores` (DDB Q6) | Migrate if present. Merge legacy roots per DDB section 10.1 | E11 |
| O15 | Contract fuzzing tool: Schemathesis (Python, CI-only) or a Node equivalent | Schemathesis, CI-only, nightly on staging | E9 |
| O16 | The 17 failing e2e specs today: fix them before porting, or quarantine and port | Port and fix in E9 against the new stack | E9 |
| O17 | Check-in day boundary timezone: per tournament instead of hard-coded `America/Chicago` (DDB Q12) | Per-tournament IANA timezone | E4, E5 |
| O18 | Largest supported event size, which sets the bracket lease-path thresholds (DDB Q11) | 200 matches per category on the fast path | E6 |
| O19 | Self-registration identity. Today `/tournaments/:id/register` needs no sign-in and the form can register any name and email, including a partner. The spec's `selfRegister` needs a Cognito sign-in, makes the caller the primary player and takes one category per call (DDB Q13) | Keep sign-in (closes SEC-12). Allow a guardian flag later if junior events need it. The SPA loops over selected categories with one Idempotency-Key each | E5 |
| O20 | Org-less legacy tournaments (`orgId` is optional today; `createTournament` now requires one) (DDB Q14) | Import org-less; attach to an org on request | E11 |
| O21 | Existing volunteer PINs of 4 or 5 digits cannot meet the 6 to 8 digit rule (DDB Q15) | Import those roles disabled and tell organizers to set a new PIN | E11 |
