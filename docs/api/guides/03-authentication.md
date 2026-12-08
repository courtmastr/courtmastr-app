## Authentication

Every request outside `/public/*` needs a bearer credential in the `Authorization` header. Requests go over HTTPS only.

```http
Authorization: Bearer <credential>
```

There are three kinds of credential. Each operation lists the ones it accepts under **Who can call**.

| Credential | Looks like | Who uses it | Lifetime |
|---|---|---|---|
| Partner API key | `cmk_live_<id>.<secret>` or `cmk_test_<id>.<secret>` | Facility, booking and middleware software | Until revoked or rotated |
| User access token | A JWT | People signed in to CourtMastr, and testers | 1 hour |
| Volunteer session | An opaque token | Scorekeepers and check-in volunteers with a PIN | 2 hours, refreshable to 12 |

### Partner API keys

An organization admin creates a key in CourtMastr, or with `createPartnerCredential`. The secret is shown **once**. Store it in a secret manager.

**Live and test keys.** Production issues live keys (`cmk_live_<credentialId>.<secret>`) and staging issues test keys (`cmk_test_<credentialId>.<secret>`). A key works only in the environment that issued it, so tests can never touch real data; a key sent to the other environment gets `401`. Send the key exactly as issued, prefix included. The key's `mode` (`live` or `test`) is on its credential record. Keys issued before the prefix existed (`cmk_<credentialId>.<secret>`) keep working where they were issued.

**Plan.** Partner keys need the partner API in the organization's plan. Without it, creating or rotating a key returns `403 PARTNER_API_NOT_IN_PLAN`. If an organization is downgraded or suspended, its keys are kept, not revoked: every request gets `403 PARTNER_API_NOT_IN_PLAN` or `403 ORG_SUSPENDED` until the plan or status is restored, and the keys work again on the next request after that.

A key belongs to one organization and reaches only that organization's data. It has one scope:

| Scope | Allows |
|---|---|
| `read` | Every GET a partner can call. |
| `sync` | `read`, plus creating and updating tournaments, categories, courts, players and registrations, member and roster sync, withdrawals and court maintenance. The usual scope for facility software. |
| `manage` | `sync`, plus deletes, brackets, scheduling and score corrections. Ask for it only if you need it. |

Partner keys never see player email addresses or phone numbers. Rotate a key with `rotatePartnerCredential`; the old secret stops working at once. Revoke one with `revokePartnerCredential`.

**When a key is refused:**

| Response | Meaning |
|---|---|
| `401` | The key is invalid, revoked, rotated out, or for the other environment. |
| `403` with a problem body and `code` | `PARTNER_API_NOT_IN_PLAN` or `ORG_SUSPENDED`: the key is fine, the organization can't use the API right now. Also `FORBIDDEN` when the scope is too low. |
| `403` with no `code` | The gateway refused the key before the API saw it: unknown, malformed, or the wrong scope. Treat it like `401` and check the key and its scope. |

### Get a user token

User tokens come from Amazon Cognito when a person signs in. Two ways to get one on staging:

1. **From the web app.** Sign in, open your browser's developer tools, pick any request to `/v1/`, and copy the value after `Bearer ` in its `Authorization` header.
2. **From the command line**, with the AWS CLI and the staging user pool's app client ID (ask your CourtMastr contact):

```bash
aws cognito-idp initiate-auth --region us-east-1 \
  --auth-flow USER_PASSWORD_AUTH --client-id "$CLIENT_ID" \
  --auth-parameters USERNAME="$EMAIL",PASSWORD="$PASSWORD" \
  --query AuthenticationResult.AccessToken --output text
```

What a user may do depends on the roles CourtMastr stores for them: organization admin or organizer, tournament organizer, scorekeeper or check-in staff. Roles are never read from the token, so a role change applies on the next request.

### Volunteer sessions

Scorekeepers and check-in volunteers don't need an account. The organizer turns on volunteer access and hands out a PIN; the volunteer exchanges it with `issueVolunteerSession` for a token scoped to that one tournament and role. Changing the PIN ends every session made with the old one.

### Status codes

- `401 Unauthorized`: no credential, or it is wrong, expired, rotated or revoked.
- `403 Forbidden`: the credential is valid but lacks the role or scope, or the record belongs to another organization.
