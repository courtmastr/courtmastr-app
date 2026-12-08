## Errors

CourtMastr uses HTTP status codes to say whether a request worked. `2xx` means success, `4xx` means the request has a problem you can fix, and `5xx` means something went wrong on our side.

Every error has the same body: [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457) problem details, with content type `application/problem+json`.

```json
{
  "type": "https://api.courtmastr.app/problems/court-busy",
  "title": "Conflict",
  "status": 409,
  "code": "COURT_BUSY",
  "detail": "Court 3 is playing another match.",
  "correlationId": "Kx2PqH8yIAMEb3Q="
}
```

| Field | Meaning |
|---|---|
| `code` | Stable, machine-readable reason. **Branch on this.** |
| `status` | The HTTP status, repeated. |
| `title` | The status text. |
| `detail` | A human-readable explanation. Show it to people; don't parse it. |
| `type` | A URI that names the problem kind. It is an identifier, not a page. |
| `correlationId` | The request ID. Quote it to support. |
| `errors` | For validation failures: a list of `{ pointer, code, detail }`, one per bad field. |

In `errors[]`, `pointer` is a JSON Pointer into the body (such as `/settings/pointsToWin`) or a parameter or header name, and `code` is the rule that failed: `required`, `type`, `format`, `enum`, `minimum`, `maxLength`, `pattern`, `unknown_field` and so on.

Some errors carry more members. A `412` on a match includes `current`, the match as it is now, so you can retry without another read.

### Status codes

| Status | Meaning |
|---|---|
| `200`, `201`, `204` | Success. |
| `202 Accepted` | Work started in the background. Poll the returned operation. |
| `304 Not Modified` | Your cached copy is current (`If-None-Match`). |
| `400 Bad Request` | The body or a parameter is malformed, or has an unknown field. |
| `401 Unauthorized` | No valid credential. |
| `403 Forbidden` | The credential may not do this. |
| `404 Not Found` | The record doesn't exist, or isn't visible to you. |
| `409 Conflict` | The request clashes with the record's current state. Read it again and decide. |
| `412 Precondition Failed` | `If-Match` is stale: someone changed the record first. |
| `422 Unprocessable Content` | The request is well formed but breaks a rule. `detail` says which. |
| `428 Precondition Required` | A required `If-Match` header is missing. |
| `429 Too Many Requests` | Slow down. Wait `Retry-After` seconds. |
| `500`, `503` | Our problem. Retry with backoff. |

### Handling errors

1. Branch on the HTTP status first, then on `code`.
2. Treat an unknown `code` like any other error of that status. New codes are added without notice.
3. Retry `429`, `500` and `503` with exponential backoff and jitter. Reuse the same `Idempotency-Key`.
4. Don't retry other `4xx` errors unchanged; they will fail the same way.

{{errorCodes}}
