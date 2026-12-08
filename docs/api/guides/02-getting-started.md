## Getting started

Make your first calls in five minutes. The examples use staging and `curl`; every operation in this reference also shows JavaScript, Python and other languages.

### 1. Check that the API is up

No credential needed.

```bash
curl https://d29e0184zifyr7.cloudfront.net/v1/public/health
```

```json
{ "status": "ok", "version": "2.18.1", "time": "2027-03-14T09:30:00Z" }
```

### 2. Get a credential

- **Partner system:** ask the club's CourtMastr organization admin for a partner key with the scope you need. On staging it looks like `cmk_test_<credentialId>.<secret>`; production keys start `cmk_live_`. The organization's plan must include the partner API. See [Authentication](#description/authentication).
- **Tester or integrator:** sign in and use your user access token. See [Get a user token](#description/get-a-user-token).

Keep it in an environment variable, never in code:

```bash
export CM=https://d29e0184zifyr7.cloudfront.net/v1
export TOKEN='cmk_test_...'     # or a user access token
export ORG='<your organization id>'
```

### 3. List your organization's tournaments

```bash
curl "$CM/orgs/$ORG/tournaments?limit=5" -H "Authorization: Bearer $TOKEN"
```

```json
{
  "items": [
    { "id": "01JD7Q8R5W2X9K3M4N6P8S0T2V", "name": "Lakeside Autumn Classic 2026", "status": "active", "startDate": "2026-10-17T08:00:00Z" }
  ],
  "nextCursor": null
}
```

`401` means the credential is wrong or expired. `403` means it is valid but not allowed here.

### 4. Create something

Writes take a JSON body and an `Idempotency-Key`, so a retry after a network failure never creates a duplicate.

```bash
curl -X POST "$CM/tournaments" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Idempotency-Key: $(uuidgen)" \
  -H "Content-Type: application/json" \
  -d '{"orgId":"'"$ORG"'","name":"QA Spring Open","format":"single_elimination","startDate":"2027-04-10T08:00:00Z","endDate":"2027-04-11T20:00:00Z"}'
```

### 5. Try it in the browser

Open any operation below and press **Test Request**. Paste your token under **Authentication**. On this site the request goes to the environment you are viewing.

### Next steps

- Run a whole event through the API: [Run a tournament end to end](#description/run-a-tournament-end-to-end).
- Connect facility software: [Partner integration guide](#description/partner-integration-guide).
