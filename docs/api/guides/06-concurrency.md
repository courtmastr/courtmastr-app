## Versions and concurrent changes

At a busy venue, two people often touch the same match at once. CourtMastr uses versions so that one change never silently overwrites another.

Records that change during play (matches, courts, schedules, check-ins) carry a `version` number, and their responses carry an `ETag` header such as `"7"`. To change one, send the version you last read in `If-Match`:

```bash
curl -X POST "$CM/tournaments/$T/matches/$M/start" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Idempotency-Key: $(uuidgen)" \
  -H 'If-Match: "7"'
```

- If the version still matches, the change applies and the response has the new version.
- If someone changed the record first, you get `412 VERSION_CONFLICT`. The problem body's `current` holds the record as it is now: show it, decide, and retry with its version.
- If you leave out a required `If-Match`, you get `428 PRECONDITION_REQUIRED`.

**Scoring is the exception.** `scorePoint` orders rallies by a per-match `seq` number instead, because an offline scorer can't know the latest version. `If-Match` is optional there.

### Caching reads

Some GET operations accept `If-None-Match` with an ETag you hold. If nothing changed you get `304 Not Modified` and no body, which saves bandwidth when polling.
