# Introduction

The CourtMastr API runs badminton tournaments end to end: set up events, take entries, check players in, draw brackets, schedule courts, score matches live and publish results. The CourtMastr web app and mobile app use this same API, so anything they do, you can do.

The API is organized around REST. It accepts JSON request bodies, returns JSON responses, and uses standard HTTP methods, status codes and authentication.

## Base URLs

| Environment | Base URL | Use it for |
|---|---|---|
| Production | `https://courtmastr.com/v1` | Real clubs and real tournaments. |
| Staging | `https://d29e0184zifyr7.cloudfront.net/v1` | Building and testing. Test data only, reset without notice. |

Staging and production are separate: a key or token from one never works on the other.

## Conventions

- **IDs** are opaque strings of up to 64 letters, digits, `_` and `-`. Never parse them or assume an order.
- **Timestamps** are RFC 3339 strings in UTC, such as `2027-03-14T09:30:00Z`.
- **Request bodies are strict.** An unknown field is rejected with `400`, so a typo never passes silently.
- **Responses may grow.** New fields and new enum values can appear at any time. Ignore what you don't know.
- **Errors** use one format everywhere, with a stable machine-readable `code`. See [Errors](#description/errors).
- **Writes are safe to retry** with an `Idempotency-Key`. See [Idempotent requests](#description/idempotent-requests).

## Who this reference is for

- **Facility and booking software** (partners) that sync members, create events, import rosters and read results with a partner API key.
- **Integrators and testers** who drive tournaments on behalf of an organizer with a user token.

Every operation lists **Who can call** it. A credential that isn't listed gets `403`.

## Downloads

The contract behind this page is OpenAPI 3.1. Download it with the **Download OpenAPI Document** link at the top, and import it into Postman, Insomnia, Bruno or any OpenAPI code generator.
