# JWT signing keys and JWKS

This document describes how HireSettle signs API access/refresh tokens, how to rotate signing keys, how consumers should use the JWKS endpoint, and what to do if a signing key is leaked.

## Overview

- **Algorithm:** RS256 (RSA, minimum 2048-bit modulus). Tokens include a `kid` header so verifiers can select the matching public key.
- **Verification:** the API resolves the verification key by `alg` + `kid` (no "try every key"), which prevents algorithm-confusion attacks.
- **Legacy fallback:** if no RS256 keys are configured, the API falls back to HS256 with `JWT_SECRET` (legacy mode). Setting `JWT_ACCEPT_LEGACY_HS256=true` keeps accepting HS256 tokens after migrating to RS256 so sessions issued before the switch remain valid until they expire.

## How signing keys are configured

Keys are loaded at startup by `JwtKeyStore` (`src/modules/auth/jwt-keys/jwt-key-store.service.ts`).

Configure one of:

| Variable | Purpose |
| --- | --- |
| `JWT_SIGNING_KEYS` | JSON array of key objects (inline env var). |
| `JWT_SIGNING_KEYS_FILE` | Path to a file containing the same JSON (recommended for Kubernetes; mount a Secret). |
| `JWT_ACTIVE_KID` | `kid` of the key used to **sign** new tokens. Defaults to the first entry that contains a `privateKey`. |
| `JWT_ACCEPT_LEGACY_HS256` | When `true`, continue accepting legacy HS256 tokens during/after migration. |

Each key entry:

```json
[
  {
    "kid": "2026-10-01",
    "privateKey": "-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----",
    "publicKey": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----"
  }
]
```

Rules:

- `kid` is required and must be unique.
- Each entry needs a `privateKey` or a `publicKey` (the public key is derived from the private key when omitted).
- Keys must be RSA >= 2048 bits.
- PEM newlines may be literal newlines or escaped as `\n` (useful for env vars).
- The active signing key **must** include a `privateKey`.
- Every listed key is trusted for **verification** of tokens that carry its `kid`. A key without a `privateKey` is verify-only (useful for retired signing keys during the grace period).

### Generating a key

Generate an RSA key pair and give it a unique, date-based `kid`:

```bash
# Private key (keep secret)
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out jwt-2026-10-01.private.pem

# Public key (safe to publish via JWKS)
openssl rsa -in jwt-2026-10-01.private.pem -pubout -out jwt-2026-10-01.public.pem
```

Store the private key only in your secret manager / Kubernetes Secret. Never commit it to git. The public key can be derived from the private key, but keeping it explicit makes verify-only retirement entries easy.

Example Kubernetes Secret payload (mounted as `signing-keys.json`):

```json
[
  {
    "kid": "2026-10-01",
    "privateKey": "-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----"
  }
]
```

Then set:

```yaml
jwtSigningKeys:
  enabled: true
  existingSecret: hiresettle-production-jwt-keys
  key: signing-keys.json
  mountPath: /etc/hiresettle/jwt
```

The chart mounts the file and sets `JWT_SIGNING_KEYS_FILE=/etc/hiresettle/jwt/signing-keys.json`.

## Rotation procedure

Rotation is a rolling, no-downtime process: add the new key, make it active, keep the old key for verification until all tokens signed by it have expired, then remove it.

### Token lifetimes (grace period)

Keep the previous key in `JWT_SIGNING_KEYS` for **at least the longest token lifetime** issued by the system:

- Access token: `JWT_ACCESS_EXPIRES_IN` (default `15m`)
- Refresh token: `JWT_REFRESH_EXPIRES_IN` / `JWT_REFRESH_EXPIRES_DAYS` (default `7d`)

**Grace period rule:** do not remove the old key until `max(access TTL, refresh TTL)` has elapsed since the last token was signed with it. With defaults, keep the old key for at least **7 days** after switching the active key (longer if you use longer-lived tokens).

### Step-by-step rotation

1. **Generate a new key** with a new `kid` (e.g. `2026-10-15`).
2. **Add the new key** to the signing-keys JSON **alongside** the current key. Keep the current key's `privateKey` for now or convert it to verify-only once you switch (either is safe during the overlap).
3. **Make the new key active** by setting `JWT_ACTIVE_KID` to the new `kid` (or by placing it first among entries that have a `privateKey`). Example:

   ```json
   [
     { "kid": "2026-10-15", "privateKey": "<new private PEM>" },
     { "kid": "2026-10-01", "publicKey": "<old public PEM>" }
   ]
   ```

4. **Deploy / roll out** the updated Secret and env (`JWT_ACTIVE_KID` can be set via `extraEnv`). New tokens are signed with the new `kid`; existing tokens signed with the old `kid` continue to verify because the old public key is still listed.
5. **Wait for the grace period** (>= longest token lifetime; default >= 7 days).
6. **Remove the old key** from the JSON and roll out again. After removal, tokens signed with the old `kid` will be rejected (users will need to re-authenticate if any are still outstanding).

### Notes

- The JWKS endpoint publishes the public keys for every listed entry. Downstream verifiers see the new key as soon as they refresh their JWKS cache.
- Do not reuse a `kid` for different key material.
- In Kubernetes, updating the mounted Secret triggers a pod rollout when the chart-managed checksum changes (for chart-managed secrets). For externally managed secrets, roll the Deployment after updating the Secret.

## JWKS endpoint

The API publishes public signing keys at:

```
GET /.well-known/jwks.json
```

Details:

- **Path:** outside the `/api/v1` prefix (standard well-known location).
- **Auth:** public (no authentication).
- **Format:** RFC 7517 JSON Web Key Set (`{ "keys": [ ... ] }`), containing RSA public keys with `kid`, `use: "sig"`, and `alg: "RS256"`.
- **Caching:** responses include `Cache-Control: public, max-age=300` (5 minutes).
- **Legacy mode:** returns `{ "keys": [] }` when no RS256 keys are configured.

Example response:

```json
{
  "keys": [
    {
      "kty": "RSA",
      "kid": "2026-10-15",
      "use": "sig",
      "alg": "RS256",
      "n": "...",
      "e": "AQAB"
    }
  ]
}
```

### Consumer guidance

Downstream services that verify HireSettle-issued JWTs should:

1. Fetch `https://<api-host>/.well-known/jwks.json` and cache it.
2. Respect `Cache-Control: max-age=300` (cache for up to 5 minutes). Do not hard-code keys.
3. Select the verification key by the token's `kid` and require `alg=RS256`.
4. Refresh the JWKS on cache expiry and on an unknown-`kid` verification failure (to handle rotations). Apply a short backoff/rate limit on forced refreshes.
5. Reject tokens with unknown `kid`, unsupported `alg`, or missing signature.
6. Never use a JWKS `n/e` value as an HMAC secret; only use RSA signature verification.

## Leaked key incident procedure

Use this procedure if a private signing key (or the secret containing it) is exposed (logs, repo, compromised cluster, etc.).

1. **Contain / assess**
   - Confirm which `kid`(s) were exposed and when.
   - Revoke access to the leaked secret source (rotate the secret-store credentials, restrict Kubernetes RBAC, remove leaked artifacts). Do not leave the leaked key in git history unaddressed.
2. **Generate a replacement key** with a new `kid`. Store it in the secret manager.
3. **Emergency signing-key cutover**
   - Update `JWT_SIGNING_KEYS` to contain the **new key as active** (`JWT_ACTIVE_KID` = new kid).
   - **Remove the leaked private key immediately.** If you need a grace period for legitimate already-issued tokens, include only the leaked key's **public key** (verify-only) temporarily — but understand this means tokens already signed by the leaked key remain verifiable until removed. If the leak means an attacker could forge tokens, do **not** keep the leaked key in the trust set at all; remove it entirely.
4. **Invalidate sessions/tokens as needed**
   - If the leaked key could have been used to forge tokens (private key exposed): remove the leaked key from the trust set, force user re-authentication by invalidating/rotating refresh-token/session records as your incident requires, and audit for suspicious activity.
   - If only public material was exposed: no token forgery is possible; continue normal rotation.
5. **Roll out** the new secret/config to all API instances and confirm `/.well-known/jwks.json` serves only the intended keys.
6. **Verify**
   - New logins receive tokens signed with the new `kid`.
   - Old tokens behave as intended (rejected if leaked key removed; accepted only during an explicit grace period).
   - Monitor auth failures, error rates, and audit logs for anomalous token use.
7. **Post-incident**
   - Record timeline, blast radius, and remediation in the incident report.
   - Rotate any adjacent secrets exposed in the same channel.
   - Confirm the old `kid` is removed after the grace period (if one was used).

## Related

- [Kubernetes deployment](./kubernetes.md) (JWT signing key mount / `extraEnv`)
- [Security](./security.md)
- [Secret management & rotation](./secrets.md)
