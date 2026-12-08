## Authentication

Every request outside `/public/*` needs a bearer credential in the `Authorization` header. Requests go over HTTPS only.

```http
Authorization: Bearer <credential>
```

There are three kinds of credential. Each operation lists the ones it accepts under **Who can call**.

| Credential | Looks like | Who uses it | Lifetime |
|---|---|---|---|
| Partner API key | `cmk_<credentialId>.<secret>` | Facility, booking and middleware software | Until revoked or rotated |
| User access token | A JWT | People signed in to CourtMastr, and testers | 1 hour |
| Volunteer session | An opaque token | Scorekeepers and check-in volunteers with a PIN | 2 hours, refreshable to 12 |

### Partner API keys

An organization admin creates a key in CourtMastr, or with `createPartnerCredential`. The secret is shown **once**. Store it in a secret manager.

A key belongs to one organization and reaches only that organization's data. It has one scope:

| Scope | Allows |
|---|---|
| `read` | Every GET a partner can call. |
| `sync` | `read`, plus creating and updating tournaments, categories, courts, players and registrations, member and roster sync, withdrawals and court maintenance. The usual scope for facility software. |
| `manage` | `sync`, plus deletes, brackets, scheduling and score corrections. Ask for it only if you need it. |

Partner keys never see player email addresses or phone numbers. Rotate a key with `rotatePartnerCredential`; the old secret stops working at once. Revoke one with `revokePartnerCredential`.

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
