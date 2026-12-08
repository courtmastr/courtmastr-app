## Idempotent requests

Networks fail. An idempotency key lets you retry a write without doing it twice: if the first attempt reached us, the retry gets the original response back instead of creating a second record or scoring a second point.

Send a new random UUID in the `Idempotency-Key` header for each distinct action, and the **same** key when you retry that action.

```bash
curl -X POST "$CM/tournaments/$T/matches/$M/points" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Idempotency-Key: 9b2c6f0e-3a51-4d8e-8f0a-6c1d2e3f4a5b" \
  -H "Content-Type: application/json" \
  -d '{"seq": 12, "side": "participant1", "delta": 1, "gameNumber": 1}'
```

How it works:

- The first response for a key is stored for **72 hours**, long enough for a scorer's phone to sync after a weekend offline.
- A retry with the same key and the same body gets the stored response, with the header `Idempotent-Replayed: true`.
- The same key with a **different** body is refused with `422 IDEMPOTENCY_KEY_REUSED`.
- A retry while the first attempt is still running gets `409`. Wait a moment and retry.

The header is **required** on every scoring, match, bracket and check-in change, and accepted on every other create. Operations that need it list `Idempotency-Key` as a required header.
