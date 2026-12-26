# Recruiting Agencies

A **recruiting agency** is a named group of individual recruiter accounts that work together under one brand. It provides a shared identity, a consolidated dashboard, and a single point of oversight for an owner — without merging each recruiter's separate payout and engagement history.

## Agencies and Individual Recruiters

Each recruiter keeps their own HireSettle account (`UserRole.RECRUITER`). Joining an agency does not change that account's ownership of its engagements, Stellar address, or payout settings. The agency layer sits on top: it groups members, lets an owner view aggregated activity, and can serve as the basis for payout split rules (see [Payout Split Rules](#payout-split-rules)).

Key constraints:

- A recruiter can belong to **at most one agency** at a time.
- An agency must always have at least one `OWNER`.
- Deleting an agency cascades to all `AgencyMember` and `AgencyInvite` rows.

### Roles

| Role | Description |
|------|-------------|
| `OWNER` | Created the agency, or promoted to owner. Can invite and remove members, view the dashboard and all member engagements, and manage payout split rules. |
| `RECRUITER` | A member of the agency. Owns their own engagements; can view the shared dashboard. |

## Creating an Agency

Any authenticated recruiter who is not already a member of another agency can create one. The creator is automatically assigned the `OWNER` role.

```http
POST /agencies
Authorization: Bearer <access_token>
Content-Type: application/json

{
  "name": "Apex Talent Partners",
  "slug": "apex-talent-partners",
  "description": "Boutique technical recruiting agency",
  "website": "https://apextalent.example.com"
}
```

| Field | Required | Constraints |
|-------|----------|-------------|
| `name` | ✅ | Max 120 characters |
| `slug` | ✅ | Max 80 characters; lowercase letters, numbers, and hyphens only; globally unique |
| `description` | ❌ | Max 500 characters |
| `website` | ❌ | Max 255 characters |

Response `201 Created`:

```json
{
  "id": "agt_01H...",
  "name": "Apex Talent Partners",
  "slug": "apex-talent-partners",
  "description": "Boutique technical recruiting agency",
  "website": "https://apextalent.example.com",
  "createdAt": "2024-05-25T10:00:00.000Z",
  "updatedAt": "2024-05-25T10:00:00.000Z"
}
```

## Inviting Members

Only an agency `OWNER` can invite recruiters. An invite is valid for **7 days**.

### Send an invite

```http
POST /agencies/:id/invites
Authorization: Bearer <access_token>
Content-Type: application/json

{
  "email": "recruiter@apextalent.example.com",
  "role": "RECRUITER"
}
```

The `role` field defaults to `RECRUITER` and can be omitted.

Response `201 Created`:

```json
{
  "id": "inv_01H...",
  "agencyId": "agt_01H...",
  "email": "recruiter@apextalent.example.com",
  "role": "RECRUITER",
  "token": "<48-hex-char token>",
  "expiresAt": "2024-06-01T10:00:00.000Z"
}
```

The token is delivered to the invited recruiter out-of-band (for example, by email). The inviting owner receives the token in the response so it can be relayed manually if needed.

### Accept an invite

The invited recruiter authenticates with their own account and submits the token:

```http
POST /agencies/invites/accept?token=<token>
Authorization: Bearer <access_token>
```

Response `200 OK`:

```json
{
  "id": "mem_01H...",
  "agencyId": "agt_01H...",
  "userId": "usr_01H...",
  "role": "RECRUITER",
  "createdAt": "2024-05-26T10:00:00.000Z",
  "agency": {
    "id": "agt_01H...",
    "name": "Apex Talent Partners",
    "slug": "apex-talent-partners"
  }
}
```

Errors:

- `409 Conflict` — the recruiter already belongs to an agency.
- `404 Not Found` — the token does not exist.
- `400 Bad Request` — the invite was already accepted or has expired.

## Removing Members

Only an `OWNER` can remove a member. The owner cannot remove themselves if they are the sole owner.

```http
DELETE /agencies/:id/members/:userId
Authorization: Bearer <access_token>
```

Response `200 OK`:

```json
{
  "removed": true,
  "userId": "usr_01H..."
}
```

Errors:

- `403 Forbidden` — caller is not an owner of this agency.
- `404 Not Found` — the target user is not a member of this agency.
- `400 Bad Request` — attempted to remove the sole owner.

## Agency Dashboard

The dashboard is accessible to all agency members and aggregates engagement and payout activity across every member who has a linked Stellar address.

```http
GET /agencies/:id/dashboard
Authorization: Bearer <access_token>
```

Response `200 OK`:

```json
{
  "agency": {
    "id": "agt_01H...",
    "name": "Apex Talent Partners",
    "slug": "apex-talent-partners"
  },
  "memberCount": 4,
  "totalEngagements": 22,
  "totalEscrowed": "220000000000",
  "totalPayouts": "95000000000",
  "members": [
    {
      "userId": "usr_01H...",
      "name": "Alice Smith",
      "role": "OWNER",
      "stellarAddress": "G...",
      "engagements": 10,
      "escrowed": "100000000000",
      "payouts": "45000000000"
    }
  ]
}
```

`totalEscrowed` and `totalPayouts` are the sums of `totalAmount` and `releasedAmount` across all non-archived member engagements, expressed in integer stroop units (the Stellar base unit). To display a value, divide by `10 ** decimals` using the token's configured decimal precision from `ALLOWED_TOKENS`; do not cast to a JavaScript `number`.

Members without a linked Stellar address appear in the `members` array with `stellarAddress: null` and zero engagement stats.

### Member engagement view (owner-only)

An agency owner can retrieve a read-only list of all member engagements with their milestones:

```http
GET /agencies/:id/engagements
Authorization: Bearer <access_token>
```

Response `200 OK`:

```json
{
  "readOnly": true,
  "engagements": [
    {
      "id": "eng_01H...",
      "recruiterAddress": "G...",
      "status": "ACTIVE",
      "totalAmount": "10000000000",
      "releasedAmount": "3000000000",
      "milestones": [ ... ]
    }
  ]
}
```

The `readOnly: true` flag indicates that owners can view but cannot take action on another member's engagements (approve, release, raise a dispute, etc.).

## Listing Members

Any agency member can list the current membership:

```http
GET /agencies/:id/members
Authorization: Bearer <access_token>
```

Response `200 OK` — an array of member objects, each including the linked user's `id`, `name`, `email`, `stellarAddress`, and `avatarUrl`.

## Payout Split Rules

HireSettle does not enforce a fixed agency revenue-share model. Each recruiter retains their own Stellar address as the payment destination, so milestone releases go directly to the individual recruiter's wallet by default. Agencies that want to split earnings between a recruiter and an agency wallet handle this at the engagement level using the platform's existing payout primitives:

1. **Platform fee (`platformFeeBps`)** — set on a recruiter's subscription `Plan`. Expressed in basis points (`1 bp = 0.01%`), this fee is deducted from the payout before it reaches the recruiter. Admins can configure a plan whose fee flows to the agency's designated wallet by routing the platform fee settlement accordingly.

2. **Partial release** — the owner or a member can propose a partial milestone release (see the engagement and milestone documentation). This can be used to release a recruiter's share of a milestone while retaining the remainder for a separate agency disbursement.

3. **Off-chain agreement** — for simpler setups, agency owners and members may agree to split proceeds off-chain (e.g. via a bank transfer), with the full milestone amount released directly to the recruiter's Stellar address on-chain.

The agency dashboard (see [Agency Dashboard](#agency-dashboard)) shows the aggregated `escrowed` and `payouts` figures per member, which an owner can use to reconcile any agreed-upon split.

> **Note:** Automated on-chain agency split contracts (a smart-contract route that atomically divides a release between two Stellar addresses) are not yet implemented. Track the relevant issue in the upstream repository for updates.
