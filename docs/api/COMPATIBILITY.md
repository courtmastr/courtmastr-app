# CourtMastr API compatibility and deprecation policy

Applies to the HTTP API under `/v1` described by `api/openapi.yaml` (spec version 1.0.0 and later).

## What stays stable in v1

- Paths, methods and `operationId`s of every published operation.
- Request fields that exist today keep their meaning, type and limits. A required field never becomes required
  where it was optional.
- Response fields that exist today keep their name, type and meaning.
- Error shape: RFC 9457 `application/problem+json` with a stable `code`.
- Authentication: Cognito JWT for people, `Authorization: Bearer cmk_...` partner keys for partner systems.

## Changes we make without notice (additive)

- New operations.
- New optional request fields and new query parameters.
- New response fields.
- New enum values in responses (for example a new registration status).
- New error `code` values.
- Higher limits (page sizes, quotas).

**Clients must** ignore response fields they do not know, treat an unknown enum value as "other", and branch on
HTTP status first, `code` second.

## Breaking changes

A breaking change is anything that can make a correct v1 client fail: removing or renaming an operation or
field, narrowing a type or limit, making an optional field required, changing authorization so a granted call is
refused, or changing the meaning of a value.

- Breaking changes ship under a new major path (`/v2`). `/v1` keeps running for at least 12 months after `/v2` is
  generally available.
- Exception: a change needed to fix a security defect may land in v1. We announce it to every partner with an
  active key, and keep the old behaviour for as long as the fix allows.
- A deprecated operation or field is marked `deprecated: true` in the spec. A deprecated operation answers with a
  `Deprecation` header (RFC 9745) and a `Sunset` header (RFC 8594) at least 180 days before removal.

## How this is enforced

- The spec version follows semantic versioning: minor for additive changes, major for breaking ones.
- CI runs oasdiff against the base branch on every pull request that touches `api/openapi.yaml` and fails on a
  breaking change unless the pull request carries the `api-breaking` label (`.github/workflows/ci-cd.yml`).
- The generated types (`packages/api-types`) and the published partner reference (`/developers/`) are built from
  the same file, so they cannot drift from the server's request validation.

## Client library

`@courtmastr/api-client` stays private for now (decision recorded in the integration PR). Partners generate a
client from `/developers/openapi.yaml` with any OpenAPI 3.1 generator. We will publish the package to npm when a
second partner asks for it; it will follow the spec's major version.
