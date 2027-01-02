# OAuth 2.0 client credentials

Third-party integrations (an HRIS sync, a reporting job, a partner's backend)
can call the HireSettle API as a company without a person's login. The company
registers an **OAuth client**, and the integration exchanges the client's
credentials for a short-lived access token using the standard
[client credentials grant (RFC 6749 §4.4)](https://datatracker.ietf.org/doc/html/rfc6749#section-4.4).

Code: `src/modules/oauth-clients/`; tokens are validated in
`src/modules/auth/jwt.strategy.ts` and scopes are checked in
`src/common/guards/client-token-scopes.ts`.

All paths below are prefixed with `/api/v1`.

## Managing clients

Clients belong to a company. Only a company **OWNER**, signed in as a person,
can manage them. An OAuth client token cannot manage clients
(`403 OAuth client tokens cannot manage OAuth clients`), so a leaked token
can't mint more credentials.

| Route | Purpose |
| --- | --- |
| `POST /companies/me/oauth-clients` | Create a client; returns the secret once |
| `GET /companies/me/oauth-clients` | List clients (newest first) |
| `GET /companies/me/oauth-clients/:id` | Get one client |
| `PATCH /companies/me/oauth-clients/:id` | Rename it or change its scopes |
| `POST /companies/me/oauth-clients/:id/rotate-secret` | Issue a new secret |
| `DELETE /companies/me/oauth-clients/:id` | Revoke it |

`:id` is the client's internal `id`, not its `clientId`.

### Create a client

```bash
curl -X POST https://api.hiresettle.com/api/v1/companies/me/oauth-clients \
  -H "Authorization: Bearer $OWNER_JWT" \
  -H "Content-Type: application/json" \
  -d '{ "name": "Workday sync", "scopes": ["engagements:read"] }'
```

```json
{
  "id": "6d1f5c1e-2b0a-4c5e-9a57-1f0e2d3c4b5a",
  "clientId": "hsc_4f2a9c1e7b3d5a6f8e0c1d2b",
  "clientSecret": "hss_Zp3...43 more characters",
  "name": "Workday sync",
  "scopes": ["engagements:read"],
  "revokedAt": null,
  "lastUsedAt": null,
  "createdAt": "2026-12-22T09:00:00.000Z",
  "updatedAt": "2026-12-22T09:00:00.000Z"
}
```

- `name`: required, 1–100 characters.
- `scopes`: required array of unique values from [the scope list](#scopes).
  An empty array is accepted, but a token from such a client can't reach any
  endpoint.
- **`clientSecret` is shown only in this response** (and on rotation). Only a
  hash is stored, so it can't be shown again. Store it in a secrets manager
  straight away. If it's lost, rotate it.

`clientId` (prefix `hsc_`) is not secret. `clientSecret` (prefix `hss_`) is.
The prefixes make leaked secrets easy to find with secret scanners.

### List and get

```bash
curl https://api.hiresettle.com/api/v1/companies/me/oauth-clients \
  -H "Authorization: Bearer $OWNER_JWT"
```

Responses never include the secret or its hash. `lastUsedAt` is updated each
time the client gets a token, which makes unused clients easy to spot. Revoked
clients stay in the list with `revokedAt` set.

### Update a client

```bash
curl -X PATCH https://api.hiresettle.com/api/v1/companies/me/oauth-clients/$ID \
  -H "Authorization: Bearer $OWNER_JWT" \
  -H "Content-Type: application/json" \
  -d '{ "scopes": ["engagements:read", "engagements:write"] }'
```

Both `name` and `scopes` are optional. `scopes` **replaces** the whole list.

Scope changes apply to **newly issued tokens**. A token already issued keeps
the scopes it was issued with until it expires (at most
`OAUTH_CLIENT_TOKEN_TTL_SECONDS`). To take access away immediately, revoke the
client instead.

Revoked clients can't be updated (`403 Revoked clients cannot be modified`).

### Rotate the secret

```bash
curl -X POST https://api.hiresettle.com/api/v1/companies/me/oauth-clients/$ID/rotate-secret \
  -H "Authorization: Bearer $OWNER_JWT"
```

Returns the client with a new `clientSecret`, shown once. **The old secret
stops working immediately**; there is no overlap period. `clientId` doesn't
change.

Tokens issued with the old secret stay valid until they expire. Rotation
protects future token requests, not tokens already issued.

To rotate without downtime, deploy the new secret to the integration straight
after rotating, and have it retry a failed token request (`401
invalid_client`) once with the freshly loaded secret. For a fully seamless
switch, create a second client with the same scopes, move the integration to
it, then revoke the old one.

Revoked clients can't be rotated (`403 Revoked clients cannot be rotated`).

### Revoke a client

```bash
curl -X DELETE https://api.hiresettle.com/api/v1/companies/me/oauth-clients/$ID \
  -H "Authorization: Bearer $OWNER_JWT"
```

Revocation is **immediate and permanent**:

- the client can't get new tokens (`401 invalid_client`);
- **tokens already issued are rejected on their next request**
  (`401 OAuth client has been revoked`), because the client is re-checked on
  every API call;
- a revoked client can't be updated, rotated or restored. Create a new one
  if access is needed again.

Revoke a client when the integration is retired or its secret may have leaked.

Clients are also deleted with their company. If the company is deactivated,
token requests fail with `400 unauthorized_client`.

## Getting a token

```http
POST /api/v1/oauth/token
```

This endpoint is public; the client authenticates with its credentials. Send
them with **HTTP Basic** (recommended) or in the body. If both are present,
the Basic header wins. The body may be `application/x-www-form-urlencoded`
(standard OAuth) or JSON.

| Parameter | Required | Notes |
| --- | --- | --- |
| `grant_type` | yes | Must be `client_credentials`. |
| `client_id`, `client_secret` | unless sent as Basic auth | |
| `scope` | no | Space-separated **subset** of the client's scopes. Omit it to get all of them. |

### curl examples

HTTP Basic (recommended):

```bash
curl -X POST https://api.hiresettle.com/api/v1/oauth/token \
  -u "$CLIENT_ID:$CLIENT_SECRET" \
  -d grant_type=client_credentials \
  -d scope="engagements:read"
```

Credentials in the body:

```bash
curl -X POST https://api.hiresettle.com/api/v1/oauth/token \
  -d grant_type=client_credentials \
  -d client_id="$CLIENT_ID" \
  -d client_secret="$CLIENT_SECRET"
```

Success (`200`, sent with `Cache-Control: no-store`):

```json
{
  "access_token": "eyJhbGciOi...",
  "token_type": "Bearer",
  "expires_in": 3600,
  "scope": "engagements:read"
}
```

### Calling the API

```bash
curl https://api.hiresettle.com/api/v1/engagements \
  -H "Authorization: Bearer $ACCESS_TOKEN"
```

The token acts as the owning company, limited to its scopes. There is no
refresh token: when the token expires (or about a minute before), request a
new one the same way. Cache the token and reuse it until then rather than
requesting one per API call.

### Token errors

Errors follow RFC 6749 §5.2:

```json
{ "error": "invalid_scope", "error_description": "Scope not granted to this client: webhooks:manage" }
```

| Status | `error` | Cause |
| --- | --- | --- |
| `400` | (validation error) | `grant_type` is missing or not `client_credentials`. |
| `401` | `invalid_client` | Missing, unknown or wrong credentials, or the client is revoked. Sent with `WWW-Authenticate: Basic realm="oauth"`. The response doesn't say which, by design. |
| `400` | `unauthorized_client` | The owning company is deactivated or deleted. |
| `400` | `invalid_scope` | `scope` asks for something the client wasn't granted. A token can narrow the client's scopes, never widen them. |

## Scopes

| Scope | Grants |
| --- | --- |
| `engagements:read` | Reading engagements and their sub-resources: list, detail, summary, audit log, activity, notes, comments, watchers, candidate details, attachments. |
| `engagements:write` | Creating and changing engagements and their sub-resources: create, notes, comments, watchers, candidate details, tags, archive and restore, sync, attachment uploads. |
| `webhooks:manage` | Managing webhook subscriptions. |
| `milestones:read` | Accepted, but **no endpoint accepts it from OAuth tokens yet**. |
| `milestones:write` | Accepted, but **no endpoint accepts it from OAuth tokens yet**. |
| `notifications:read` | Accepted, but **no endpoint accepts it from OAuth tokens yet**. |

OAuth tokens are **deny by default**. A token can only call endpoints that
declare a required scope with `@RequireScopes(...)`, and only if it holds one
of them. Any other endpoint returns
`403 This endpoint is not available to OAuth client tokens`, even for a client
holding every scope. A missing scope returns
`403 OAuth token lacks required scope. Required one of: …`.

Route-level role checks still apply: the token has the company's `COMPANY`
role, so admin-only routes stay out of reach.

To find which scope a route needs, look for `@RequireScopes` on its handler,
or check the operation in Swagger UI (`/docs`; see [OpenAPI Guide](./openapi-guide.md)).

Grant each client only the scopes it needs. A read-only reporting job should
get `engagements:read` and nothing else.

## Token lifetime

| Setting | Default | Allowed |
| --- | --- | --- |
| `OAUTH_CLIENT_TOKEN_TTL_SECONDS` | `3600` (1 hour) | 60–86400 |

`expires_in` in the token response always gives the lifetime in effect. Client
tokens are signed with the same JWT signing keys as user access tokens.

Because revocation is checked on every request, a longer lifetime does not
delay revocation. It does delay **scope changes** and **secret rotation**,
which only affect newly issued tokens.

## OAuth clients or API keys?

HireSettle also supports API keys sent in the `X-Api-Key` header (see
[Admin Guide](./admin-guide.md)). Both are for server-to-server calls;
they differ in who controls them and what they risk.

| | OAuth client | API key |
| --- | --- | --- |
| Who creates it | The company OWNER, self-service | A platform **ADMIN** (`POST /admin/api-keys`) |
| Acts as | The company | The user the key was issued to (any role) |
| What goes on each request | A short-lived bearer token (default 1 hour) | The long-lived key itself |
| If intercepted | Usable until the token expires, or until the client is revoked | Usable until the key expires or is revoked |
| Default access | **Deny by default**: only scoped endpoints, only with a matching scope | A key with an **empty scope list is unrestricted** (kept for older keys); scoped keys are restricted |
| Scope narrowing per token | Yes (`scope` parameter) | No |
| Rotation | Self-service `rotate-secret` | Revoke and ask an admin for a new key |
| Rate limits and quotas | The standard API rate limits | Per-key `rateLimit` and `monthlyQuota`; owners can see usage and split capacity (`/api-keys`) |
| Standard tooling | Any OAuth 2.0 client library | Custom header |

**Use an OAuth client when:**

- the integration is built by or for a company and the company should
  control it without contacting HireSettle;
- the integration platform expects OAuth 2.0 (many iPaaS and HRIS tools do);
- you want the long-lived secret to be sent only to the token endpoint, never
  on every API call;
- the integration only needs engagement or webhook access.

**Use an API key when:**

- the endpoint you need doesn't declare a scope yet (for example milestone or
  notification routes), so OAuth tokens can't reach it;
- you need per-key rate limits, monthly quotas or usage reporting;
- the caller isn't a company: admin tooling such as the [Admin CLI](./cli.md)
  uses an admin's API key, and OAuth clients can only act as a company.

When in doubt, start with an OAuth client: its access is narrower by default,
and the company can manage it without an admin.
