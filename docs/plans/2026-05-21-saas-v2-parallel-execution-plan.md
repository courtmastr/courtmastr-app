# SaaS v2 Parallel Execution Plan

**Created:** 2026-05-21  
**Status:** Active  
**Goal:** Convert CourtMastr from a single-academy Firebase app into a multi-tenant SaaS platform.

---

## Guiding Principles

- **Parallel-safe**: Wave 1 and Wave 2 can be developed concurrently; Wave 2 domain code has zero infra imports from Wave 1.
- **Feature-flagged**: `V2_SAAS_MODE=true` env var gates all new behaviour. Old paths untouched when flag is off.
- **DDD layering**: domain ← infra ← api/middleware ← route handlers. No layer imports from a higher layer.
- **MongoDB** for the new v2 data layer; existing Firestore untouched.

---

## Phase 1 — Foundation (Waves 1 + 2 in parallel)

### Wave 1 — COU-13 (VP Eng / Infra Agent)

Owner: VP Eng  
Issue: [COU-13](/COU/issues/COU-13)

Deliverables:
- **ADR-0007** — records the multi-tenant DDD architecture decision
- **`V2_SAAS_MODE` env flag** — `Settings.v2_saas_mode: bool = False`
- **v2-only routing** — FastAPI router prefix `/v2/`, mounted only when flag is on
- **Isolation test harness** — pytest fixtures for v2 routes, mocked app.state

### Wave 2 — COU-14 (CTO)

Owner: CTO  
Issue: [COU-14](/COU/issues/COU-14)

Deliverables:
- **Membership domain layer** — `Academy` aggregate, `IMembershipRepository` ABC, `TenantContext` value object
- **`BootstrapAcademy` use case** — slug validation, uniqueness check, PENDING status creation
- **MongoDB infra layer** — `MongoMembershipRepository`, `ensure_indexes()` with 5 targeted indexes
- **`TenantResolverMiddleware`** — subdomain → custom-domain → approved-header resolution chain
- **`require_tenant`** — FastAPI dependency for tenant-gated routes

Integration point: Wave 1's route handlers import `require_tenant` and `BootstrapAcademy` from Wave 2's packages.

---

## Phase 2 — Academy Lifecycle (planned)

- Academy approval workflow (PENDING → ACTIVE)
- Plan upgrades / billing hooks
- Admin portal routes under `/v2/admin/`

## Phase 3 — Data Migration (planned)

- Migrate existing single-academy Firestore data into MongoDB under an `academy_id` partition key
- Dual-write period with consistency checks

---

## Directory Layout (backend/)

```
backend/
  pyproject.toml           # FastAPI, motor, pydantic-settings
  app/
    settings.py            # Settings (v2_saas_mode, mongo_dsn, base_domain, …)
    main.py                # FastAPI lifespan: Mongo connect, index bootstrap, middleware
    domain/
      shared/tenant.py     # TenantContext (frozen dataclass)
      membership/
        models.py          # Academy, AcademyStatus, AcademyPlan
        repository.py      # IMembershipRepository (ABC)
        use_cases/bootstrap_academy.py
    infra/mongo/
      membership_repository.py
      indexes.py
    api/middleware/
      tenant_resolver.py   # TenantResolverMiddleware + require_tenant()
  tests/unit/
    domain/membership/test_bootstrap_academy.py
    api/middleware/test_tenant_resolver.py
```
