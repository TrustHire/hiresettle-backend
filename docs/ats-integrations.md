# ATS Integrations

HireSettle can receive webhook events from Greenhouse and Lever so that a candidate being marked hired in your ATS automatically advances the matching engagement's placement milestone.

## Table of Contents

- [Overview](#overview)
- [Supported Providers](#supported-providers)
- [Creating an Integration](#creating-an-integration)
  - [Greenhouse](#greenhouse)
  - [Lever](#lever)
- [Stage Mappings](#stage-mappings)
  - [How ATS Events Update Engagements](#how-ats-events-update-engagements)
- [Signature Verification](#signature-verification)
  - [Greenhouse Signature Verification](#greenhouse-signature-verification)
  - [Lever Signature Verification](#lever-signature-verification)
- [Secret Rotation](#secret-rotation)
- [Disabling and Re-enabling an Integration](#disabling-and-re-enabling-an-integration)
- [Event Log](#event-log)
- [Example Webhook Payloads](#example-webhook-payloads)
  - [Greenhouse — hire\_candidate](#greenhouse--hire_candidate)
  - [Lever — candidateHired](#lever--candidatehired)
- [Troubleshooting](#troubleshooting)

---

## Overview

```
Greenhouse / Lever
        │
        │  POST /api/v1/ats/webhooks/:integrationId
        ▼
   HireSettle (verifies HMAC signature)
        │
        │  Looks up ATS job/candidate → engagement mapping
        ▼
   Placement milestone → readyForProofAt set
        │
        ▼
   Recruiter notified: "Candidate hired — submit placement proof"
```

Requirements:

- **Company Owner** role required for all management endpoints.
- One integration per provider per company (a second `POST` returns `409 Conflict`).
- Webhooks are authenticated by HMAC-SHA256 signature only — no bearer token is needed on the inbound endpoint.

---

## Supported Providers

| Provider | `provider` value | Hire event |
|---|---|---|
| Greenhouse | `GREENHOUSE` | `hire_candidate` |
| Lever | `LEVER` | `candidateHired` |

---

## Creating an Integration

### Greenhouse

**Step 1 — Create the HireSettle integration**

```http
POST /api/v1/companies/me/ats-integrations
Authorization: Bearer <token>
Content-Type: application/json

{
  "provider": "GREENHOUSE"
}
```

Omit `secret` and HireSettle generates a 32-byte random hex signing key for you. The response shows it **once** — copy it before continuing.

```json
{
  "id": "clx1abc123",
  "provider": "GREENHOUSE",
  "enabled": true,
  "webhookUrl": "https://api.hiresettle.com/api/v1/ats/webhooks/clx1abc123",
  "secret": "a3f9...d7c2",
  "createdAt": "2026-11-01T10:00:00.000Z",
  "updatedAt": "2026-11-01T10:00:00.000Z"
}
```

**Step 2 — Configure the webhook in Greenhouse**

1. In Greenhouse, go to **Configure → Dev Center → Web Hooks**.
2. Click **Create New Web Hook**.
3. Set **When** to `Candidate is Hired`.
4. Paste the `webhookUrl` from the response into **Endpoint URL**.
5. Paste the `secret` into **Secret Key**.
6. Click **Create Web Hook**.

Greenhouse will send a `hire_candidate` event each time a candidate is marked hired. The `Signature: sha256 <hex>` header on every request is verified against the secret.

---

### Lever

**Step 1 — Obtain your Lever signature token**

1. In Lever, go to **Settings → Integrations & API → Webhooks**.
2. Create a new webhook or open an existing one.
3. Copy the **Signature Token** shown for that webhook.

**Step 2 — Create the HireSettle integration**

Lever's signature token must be supplied at creation time — HireSettle cannot generate one for you.

```http
POST /api/v1/companies/me/ats-integrations
Authorization: Bearer <token>
Content-Type: application/json

{
  "provider": "LEVER",
  "secret": "<signature-token-from-lever>"
}
```

```json
{
  "id": "clx2def456",
  "provider": "LEVER",
  "enabled": true,
  "webhookUrl": "https://api.hiresettle.com/api/v1/ats/webhooks/clx2def456",
  "createdAt": "2026-11-01T10:05:00.000Z",
  "updatedAt": "2026-11-01T10:05:00.000Z"
}
```

Note: the secret is **not** returned after creation. If you need to verify or change it, use [secret rotation](#secret-rotation).

**Step 3 — Configure the webhook in Lever**

1. In the Lever webhook settings, paste the `webhookUrl` as the **Endpoint URL**.
2. Under **Trigger**, enable **Candidate Hired** (`candidateHired`).
3. Save the webhook.

---

## Stage Mappings

A mapping connects an ATS job and/or candidate to a HireSettle engagement. When a hire event arrives, HireSettle resolves the most specific matching mapping before advancing the engagement.

**Create a mapping**

```http
POST /api/v1/companies/me/ats-integrations/:integrationId/mappings
Authorization: Bearer <token>
Content-Type: application/json

{
  "engagementId": "eng_abc123",
  "externalJobId": "4567",
  "externalCandidateId": "9876"
}
```

| Field | Required | Description |
|---|---|---|
| `engagementId` | Yes | HireSettle engagement to advance |
| `externalJobId` | No* | ATS job or posting ID |
| `externalCandidateId` | No* | ATS candidate ID (Lever: opportunity ID) |

\* At least one of `externalJobId` or `externalCandidateId` is required.

**List mappings**

```http
GET /api/v1/companies/me/ats-integrations/:integrationId/mappings
```

**Delete a mapping**

```http
DELETE /api/v1/companies/me/ats-integrations/:integrationId/mappings/:mappingId
```

### How ATS Events Update Engagements

When a hire event passes signature verification, HireSettle resolves the mapping using the following precedence (most specific first):

1. **Job + Candidate** — `externalJobId` and `externalCandidateId` both match.
2. **Candidate only** — `externalCandidateId` matches, `externalJobId` is unset in the mapping.
3. **Job only** — `externalJobId` matches, `externalCandidateId` is unset in the mapping.

Once a mapping is found, HireSettle:

1. Locates the first `PLACEMENT` milestone on the engagement that is still `PENDING`.
2. Sets `readyForProofAt = now` on that milestone and `placedAt = now` on the engagement (both in a single transaction).
3. Sends the recruiter an in-app notification: **"Candidate hired — submit placement proof"** with the engagement and milestone details.

Possible outcomes recorded in the event log:

| Outcome | Meaning |
|---|---|
| `milestone_ready` | Hire processed; placement milestone marked ready |
| `already_ready` | The milestone was already marked ready — no change |
| `no_placement_milestone` | Engagement found but no pending `PLACEMENT` milestone |
| `unmapped` | No mapping matched the job/candidate IDs in the event |
| `ignored` | Event received but it is not a hire event |
| `duplicate` | Identical payload already processed (idempotency) |

---

## Signature Verification

Every inbound webhook is rejected with `401 Unauthorized` if the HMAC-SHA256 signature does not match.

### Greenhouse Signature Verification

Greenhouse adds a `Signature` header in the form:

```
Signature: sha256 <64-hex-chars>
```

HireSettle computes `HMAC-SHA256(rawBody, secret)` and compares the result to the header value using a constant-time comparison.

### Lever Signature Verification

Lever embeds the signature inside the JSON body:

```json
{
  "token": "<webhook-token>",
  "triggeredAt": 1730000000000,
  "signature": "<64-hex-chars>",
  ...
}
```

HireSettle computes `HMAC-SHA256(token + triggeredAt, signatureToken)` and compares the result to `signature` using a constant-time comparison. The `signatureToken` is the secret you provided when creating the integration.

---

## Secret Rotation

Rotate the signing secret without deleting the integration or its mappings.

```http
POST /api/v1/companies/me/ats-integrations/:id/rotate-secret
Authorization: Bearer <token>
Content-Type: application/json

{}
```

For **Greenhouse**, omit `secret` to auto-generate a new 32-byte hex key. For **Lever**, supply the new signature token obtained from Lever:

```json
{
  "secret": "<new-signature-token-from-lever>"
}
```

The response includes the new secret (shown once for Greenhouse). Update the secret in your ATS **before** webhooks resume — events signed with the old secret will be rejected immediately.

```json
{
  "id": "clx1abc123",
  "provider": "GREENHOUSE",
  "enabled": true,
  "webhookUrl": "https://api.hiresettle.com/api/v1/ats/webhooks/clx1abc123",
  "secret": "b7e1...f4a9",
  "createdAt": "2026-11-01T10:00:00.000Z",
  "updatedAt": "2026-11-15T09:00:00.000Z"
}
```

**Rotation checklist**

1. Call `POST .../rotate-secret` and copy the new secret.
2. Update the secret in Greenhouse (Dev Center → Web Hooks → edit) or in Lever (Settings → Integrations & API → Webhooks → edit).
3. Verify the next webhook event reaches `milestone_ready` or at least `ignored` in the event log.

---

## Disabling and Re-enabling an Integration

Stop processing webhooks without removing mappings:

```http
POST /api/v1/companies/me/ats-integrations/:id/disable
```

Re-enable it:

```http
POST /api/v1/companies/me/ats-integrations/:id/enable
```

A disabled integration returns `404 Not Found` to the ATS (so the ATS retries), which allows catch-up once re-enabled if the ATS has a retry window.

---

## Event Log

Inspect the last webhook events received for an integration:

```http
GET /api/v1/companies/me/ats-integrations/:id/events?limit=50
```

Returns up to 200 events (default 50), newest first.

```json
[
  {
    "id": "evt_xyz789",
    "integrationId": "clx1abc123",
    "eventType": "hire_candidate",
    "outcome": "milestone_ready",
    "engagementId": "eng_abc123",
    "createdAt": "2026-11-15T08:45:00.000Z"
  }
]
```

---

## Example Webhook Payloads

### Greenhouse — hire\_candidate

Greenhouse sends this payload to `POST /api/v1/ats/webhooks/:integrationId` with a `Signature: sha256 <hex>` header.

```json
{
  "action": "hire_candidate",
  "payload": {
    "application": {
      "id": 11223344,
      "candidate": {
        "id": 9876543,
        "first_name": "Jane",
        "last_name": "Smith"
      },
      "jobs": [
        {
          "id": 4567890,
          "name": "Senior Software Engineer"
        }
      ],
      "current_stage": {
        "name": "Hired"
      },
      "status": "hired"
    }
  }
}
```

HireSettle extracts:
- `externalCandidateId` ← `payload.application.candidate.id` → `"9876543"`
- `externalJobId` ← `payload.application.jobs[0].id` → `"4567890"`

---

### Lever — candidateHired

Lever embeds the signature in the body. The endpoint is `POST /api/v1/ats/webhooks/:integrationId`.

```json
{
  "token": "a1b2c3d4e5f6",
  "triggeredAt": 1730000000000,
  "event": "candidateHired",
  "signature": "3d9f2c1e...8b4a7f0d",
  "data": {
    "opportunityId": "abc12345-6789-def0-ghij-klmnopqrstuv",
    "contactId": "cnt_abc123",
    "postingId": "post_def456",
    "hiredAt": 1730000000000,
    "requisitionId": "req_789",
    "hiringManager": {
      "id": "usr_mgr001",
      "name": "Alex Johnson",
      "email": "alex.johnson@example.com"
    },
    "stage": {
      "id": "stage_hired",
      "text": "Hired"
    }
  }
}
```

HireSettle extracts:
- `externalCandidateId` ← `data.opportunityId` → `"abc12345-6789-def0-ghij-klmnopqrstuv"`
- `externalJobId` ← `data.postingId` → `"post_def456"`

The signature is verified as `HMAC-SHA256(token + triggeredAt, signatureToken)`.

---

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `401 Unauthorized` on every event | Wrong secret in the ATS | [Rotate the secret](#secret-rotation) and update it in the ATS |
| Outcome `unmapped` | No mapping matches the job/candidate IDs | Create a mapping with the correct `externalJobId` / `externalCandidateId` |
| Outcome `no_placement_milestone` | Engagement has no pending `PLACEMENT` milestone | Check the engagement's milestone list; a placement milestone must be `PENDING` |
| Outcome `already_ready` | Hire event processed more than once | Expected — the milestone was already advanced |
| Outcome `duplicate` | ATS retry with the same body | Expected — idempotency guard prevents double-processing |
| `404 Not Found` on the webhook URL | Integration is disabled or deleted | Re-enable it via `POST .../enable`, or recreate it |
| Events not appearing in the log | Integration has the wrong `integrationId` in the URL | Re-fetch the integration list and confirm the webhook URL |
