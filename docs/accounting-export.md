# Accounting export (Xero and QuickBooks)

Companies can push the money they pay through HireSettle into Xero or
QuickBooks Online. Once a provider is connected, every released milestone
becomes one or two **bills** in the company's ledger: one for the recruiter's
payment and one for the HireSettle platform fee.

Code: `src/modules/accounting/` (`accounting.service.ts`,
`accounting-providers.ts`, `accounting.controller.ts`).

All routes below are prefixed with `/api/v1` and called with the company's
bearer token (`UserRole.COMPANY`).

| Route | Company role | Purpose |
| --- | --- | --- |
| `GET /companies/me/accounting` | OWNER, BILLING | List connections |
| `GET /companies/me/accounting/:provider/connect` | OWNER | Start the OAuth connection |
| `DELETE /companies/me/accounting/:provider` | OWNER | Disconnect |
| `GET /companies/me/accounting/:provider/mappings` | OWNER, BILLING | List account mappings |
| `PUT /companies/me/accounting/:provider/mappings` | OWNER, BILLING | Create or change a mapping |
| `DELETE /companies/me/accounting/:provider/mappings/:category` | OWNER, BILLING | Remove a mapping |
| `POST /companies/me/accounting/:provider/sync` | OWNER, BILLING | Sync now |
| `GET /companies/me/accounting/sync-logs` | OWNER, BILLING | Sync log |
| `GET /accounting/oauth/:provider/callback` | public | OAuth redirect target (not called directly) |

`:provider` is `xero` or `quickbooks` (case-insensitive). Anything else returns
`400 provider must be "xero" or "quickbooks"`.

## Server configuration

An operator sets these up once per environment (see
[Environment Variables](./environment-variables.md)):

| Variable | Default | Purpose |
| --- | --- | --- |
| `XERO_CLIENT_ID`, `XERO_CLIENT_SECRET` | none | Xero app credentials. Without them, Xero routes return `400 Xero integration is not configured`. |
| `QUICKBOOKS_CLIENT_ID`, `QUICKBOOKS_CLIENT_SECRET` | none | Intuit app credentials. Without them, QuickBooks routes return `400 QuickBooks integration is not configured`. |
| `QUICKBOOKS_ENVIRONMENT` | `production` | `sandbox` sends API calls to `sandbox-quickbooks.api.intuit.com`. |
| `PUBLIC_API_URL` | none | Public base URL of this API, used to build the OAuth redirect URI. |
| `API_PREFIX` | `api/v1` | Part of the redirect URI. |
| `FRONTEND_URL` | `https://app.hiresettle.com` | Where the browser lands after the OAuth callback. |
| `ACCOUNTING_CURRENCY` | `USD` | Currency code put on every bill. |
| `ACCOUNTING_PLATFORM_VENDOR_NAME` | `HireSettle` | Vendor (supplier) name on platform-fee bills. |

Register this redirect URI in the Xero developer portal and the Intuit
developer dashboard, replacing `<provider>` with `xero` or `quickbooks`:

```text
${PUBLIC_API_URL}/${API_PREFIX}/accounting/oauth/<provider>/callback
e.g. https://api.hiresettle.com/api/v1/accounting/oauth/xero/callback
```

The provider rejects the authorisation if the URI doesn't match exactly.

## Connecting a provider

Only a company **OWNER** can connect.

1. The frontend calls the connect route:

   ```http
   GET /api/v1/companies/me/accounting/xero/connect
   Authorization: Bearer <company JWT>
   ```

   ```json
   { "authorizeUrl": "https://login.xero.com/identity/connect/authorize?response_type=code&client_id=...&state=..." }
   ```

2. The frontend sends the browser to `authorizeUrl`. The user signs in to Xero
   or QuickBooks and approves access.
   - **Xero** requests `openid offline_access accounting.transactions
     accounting.contacts accounting.settings.read`. If the user authorises
     several organisations, HireSettle uses the **last one in the list Xero
     returns** (the most recently connected organisation). To pick a different
     one, disconnect in Xero and connect again, authorising only that
     organisation.
   - **QuickBooks** requests `com.intuit.quickbooks.accounting`. The company
     file (`realmId`) is the one the user picks on Intuit's consent screen.
3. The provider redirects to the callback. The `state` parameter is a signed
   token that identifies the company and expires after **10 minutes**, so the
   user must finish within that window.
4. The callback exchanges the code for tokens, stores them encrypted, and
   redirects the browser to:

   ```text
   ${FRONTEND_URL}/settings/integrations?accounting=xero&status=connected
   ```

   On failure, `status=error` with a `reason` (see
   [Troubleshooting](#connection-errors)).

The first connection sets `syncFrom` to the current time. **History is not
back-filled**: only milestones confirmed after that moment are exported.

### Listing connections

```http
GET /api/v1/companies/me/accounting
```

```json
[
  {
    "provider": "XERO",
    "connected": true,
    "externalTenantId": "a3f1c2d4-...",
    "syncFrom": "2026-12-01T09:12:00.000Z",
    "lastSyncedAt": "2026-12-22T10:40:00.000Z",
    "connectedAt": "2026-12-01T09:12:00.000Z"
  }
]
```

`externalTenantId` is the Xero tenant ID or the QuickBooks realm ID. A company
can connect Xero and QuickBooks at the same time; each connection syncs
independently, so both ledgers receive every bill.

## Disconnecting a provider

Only a company **OWNER** can disconnect.

```http
DELETE /api/v1/companies/me/accounting/xero
```

```json
{ "disconnected": true, "provider": "XERO" }
```

Disconnecting:

- stops scheduled and manual syncs for that provider;
- overwrites the stored access and refresh tokens, so nothing usable is kept;
- **keeps** the account mappings and the sync log, for audit and for a later
  reconnect.

It does **not** revoke HireSettle's access on the provider side. To remove it
there as well, disconnect the app in Xero (*Settings → Connected apps*) or in
QuickBooks (*Settings → Apps*).

Returns `404 XERO is not connected` if there is no active connection.

### Reconnecting

Run the connect flow again. The existing connection is reused: new tokens
replace the old ones, `syncFrom` keeps its original value, and the next sync
resumes from the last successful run. Milestones confirmed while disconnected
are picked up then; nothing is lost.

## Account mappings

Each bill line needs an account in the ledger. Mappings tell HireSettle which
account to use for each **category**. They are stored per company and per
provider, so Xero and QuickBooks mappings are separate.

| Category | What it covers |
| --- | --- |
| `RECRUITER_FEE` | The milestone payment released to the recruiter. |
| `PLATFORM_FEE` | HireSettle's fee on that payment. |

What to put in `accountCode`:

- **Xero:** the account **Code** shown in the chart of accounts (e.g. `6100`).
- **QuickBooks:** the account **number** (`AcctNum`). If the company does not
  use account numbers, use the account's numeric **Id** instead; HireSettle
  falls back to treating an all-digit code as an Id when no account has that
  number.

Choose an expense (or cost-of-sales) account that accepts bills.

```http
PUT /api/v1/companies/me/accounting/xero/mappings
Content-Type: application/json

{ "category": "RECRUITER_FEE", "accountCode": "6100" }
```

`accountCode` is trimmed, must be non-empty, and at most 50 characters. `PUT`
creates the mapping or replaces the existing one for that category.

```http
GET    /api/v1/companies/me/accounting/xero/mappings
DELETE /api/v1/companies/me/accounting/xero/mappings/PLATFORM_FEE
```

Deleting a mapping that doesn't exist returns `404`.

Mappings can be set before or after connecting. They are read at push time,
so a change applies to the next push, including retries of failed documents.
**Set both mappings before the first sync**: documents without a mapping fail
and use up retry attempts (see [Mapping errors](#mapping-errors)).

## What gets synced

### Which milestones

A sync picks up every milestone that:

- belongs to one of the company's engagements;
- has status `CONFIRMED` with `paymentReleased > 0`;
- was confirmed on or after the connection's `syncFrom`.

### What each milestone produces

| Category | Ledger document | Amount | Vendor / supplier |
| --- | --- | --- | --- |
| `RECRUITER_FEE` | Bill (always) | `paymentReleased` | The recruiter's company name, else the recruiter's name, else `Recruiter <first 8 chars of their Stellar address>` |
| `PLATFORM_FEE` | Bill (only if the fee is above 0) | `paymentReleased × plan.platformFeeBps ÷ 10 000`, rounded down | `ACCOUNTING_PLATFORM_VENDOR_NAME` |

Every bill has:

| Field | Value |
| --- | --- |
| Number / reference | `HSR-<16 hex>` (recruiter fee) or `HSF-<16 hex>` (platform fee). Stable for a given milestone and category, and at most 21 characters (the QuickBooks `DocNumber` limit). |
| Date and due date | The milestone's `confirmedAt` (both the same, because the payment has already settled on-chain). |
| Currency | `ACCOUNTING_CURRENCY`. |
| Amount | Token base units (7 decimals) converted to 2 decimals, rounded half-up. **No exchange-rate conversion is done**: the token amount is labelled with `ACCOUNTING_CURRENCY`. |
| Line | One line: `Recruiter fee — <job title> / <milestone name> (engagement <id>)` or `Platform fee — …`, posted to the mapped account. |
| Tax | None (Xero `LineAmountTypes: NoTax`; no tax code in QuickBooks). |

Provider-specific details:

- **Xero:** created as an `ACCPAY` invoice (a bill) with status `AUTHORISED`.
  The contact is matched by name and created if missing.
- **QuickBooks:** created as a `Bill`. The vendor is matched by `DisplayName`
  and created if missing.

Bills are not marked as paid. No payment is recorded against them, so
reconcile them against the bank or wallet account that funded the escrow.

### Invoices, payouts and refunds

| Money movement | Exported? |
| --- | --- |
| **Payouts** to recruiters (released milestone payments) | Yes, as `RECRUITER_FEE` bills. |
| **Invoices** from HireSettle (platform fees) | Yes, as `PLATFORM_FEE` bills from `ACCOUNTING_PLATFORM_VENDOR_NAME`. The PDF invoice from `GET /companies/me/billing/invoices/:id.pdf` (see [Billing](./billing.md)) is not attached or exported separately. |
| **Refunds**: escrow returned to the company, cancelled engagements, dispute outcomes in the company's favour, credit-ledger `REVERSAL`s | **No.** Record these in the ledger by hand. |
| Escrow deposits (funding an engagement) | No. Only released money is exported. |
| Changes after a bill was pushed | No. A pushed bill is never updated or voided. Correct it in the ledger. |

### Duplicate protection

Each (connection, category, milestone) is recorded at most once in the sync
log, so re-scans never create a second entry. When pushing:

- **Xero** receives the bill reference as `InvoiceNumber` and as the
  `Idempotency-Key` header, so a retried request does not create a second bill.
- **QuickBooks** has no idempotency header. HireSettle first looks up a bill
  with the same `DocNumber` and reuses it if found.

## Sync schedule

The scheduled job runs **every 10 minutes** for every active connection. Each
run for a connection:

1. **Enqueue:** finds qualifying milestones confirmed since the later of
   `syncFrom` and *(last run start − 1 hour)*. The 1-hour overlap catches
   milestones confirmed while the previous run was in progress. Each new
   milestone gets `PENDING` sync log rows.
2. **Push:** takes up to **100** documents, oldest first: everything
   `PENDING`, plus `FAILED` documents with fewer than **5** attempts. A larger
   backlog drains over successive runs.
3. Sets `lastSyncedAt` to the time the run started.

A per-connection lock (10-minute expiry) ensures only one run at a time per
connection, even across several API instances.

### Manual sync

Push pending documents now instead of waiting for the next run:

```http
POST /api/v1/companies/me/accounting/xero/sync
```

```json
{ "enqueued": 3, "pushed": 2, "failed": 1 }
```

| Field | Meaning |
| --- | --- |
| `enqueued` | New sync log rows created in this run. |
| `pushed` | Documents created (or found already existing) in the ledger. |
| `failed` | Documents that failed in this run. Each one has an `error` in the sync log. |
| `error` | Only present as `"token_refresh_failed"`, when the provider rejected the stored refresh token. Nothing was pushed. See [Expired or revoked tokens](#expired-or-revoked-tokens). |

Errors:

- `404 XERO is not connected`: no active connection.
- `409 A sync for this connection is already running`: a scheduled or manual
  run holds the lock. Try again shortly.

A manual sync uses the same rules as the scheduled one (100-document batch,
5-attempt limit), so a large backlog may need several calls.

## Sync log

Every document HireSettle has pushed or tried to push:

```http
GET /api/v1/companies/me/accounting/sync-logs?provider=XERO&status=FAILED&limit=50
```

| Query | Default | Notes |
| --- | --- | --- |
| `provider` | all | `XERO` or `QUICKBOOKS` (upper case here). |
| `status` | all | `PENDING`, `SUCCESS` or `FAILED`. |
| `limit` | `50` | 1–200. |
| `cursor` | none | Pass `meta.nextCursor` from the previous page. |

Newest first.

```json
{
  "data": [
    {
      "id": "log-uuid",
      "provider": "XERO",
      "category": "RECRUITER_FEE",
      "milestoneId": "milestone-uuid",
      "amount": "1250.00",
      "amountStroops": "12500000000",
      "reference": "HSR-3f9a1c0e7b2d4a61",
      "status": "FAILED",
      "externalId": null,
      "error": "No XERO account code mapped for RECRUITER_FEE",
      "attempts": 2,
      "createdAt": "2026-12-22T10:30:00.000Z",
      "updatedAt": "2026-12-22T10:40:00.000Z"
    }
  ],
  "meta": { "limit": 50, "nextCursor": null }
}
```

| Field | Meaning |
| --- | --- |
| `status` | `PENDING`: not yet pushed. `SUCCESS`: in the ledger. `FAILED`: last attempt failed. |
| `externalId` | The Xero `InvoiceID` or QuickBooks `Bill.Id`, once pushed. |
| `reference` | The bill number to search for in the ledger. |
| `error` | Provider or validation message from the last failed attempt (at most 1000 characters). Cleared on success. |
| `attempts` | Push attempts so far. After 5 failures the document is no longer retried automatically. |
| `amount` / `amountStroops` | The exported 2-decimal amount, and the raw token amount. |

Logs are kept after disconnecting.

## Troubleshooting

### Expired or revoked tokens

Access tokens are short-lived. HireSettle refreshes them automatically a minute
before they expire and stores the rotated refresh token each time, so no action
is normally needed.

**Symptoms when the refresh fails:** a manual sync returns
`"error": "token_refresh_failed"`, documents stay `PENDING`, and the API logs
`Could not refresh XERO token for connection …`. Refresh failures are treated
as a connection problem, so **they do not use up document attempts**.

**Common causes:**

- The refresh token expired because the connection went unused for too long.
  Xero refresh tokens expire after 60 days unused; QuickBooks refresh tokens
  after about 100 days.
- The user disconnected HireSettle in Xero or QuickBooks, or the Xero
  organisation or QuickBooks company was deleted or its subscription lapsed.
- The app's client secret was rotated in the provider's developer portal
  without updating `XERO_CLIENT_SECRET` / `QUICKBOOKS_CLIENT_SECRET`.

**Fix:** a company OWNER runs the [connect flow](#connecting-a-provider) again.
The connection is updated in place with fresh tokens, its history and mappings
are kept, and pending documents push on the next run. If client credentials
were rotated, an operator must update the environment variables first.

### Connection errors

When the callback fails, the browser lands on
`/settings/integrations?accounting=<provider>&status=error&reason=<reason>`:

| `reason` | Cause | What to do |
| --- | --- | --- |
| `access_denied` (or another provider error code) | The user cancelled, or the provider refused. | Start again and approve access. |
| `missing_code` | The callback had no `code` or `state`. | Start again from the connect route; don't open the callback URL directly. |
| `invalid_state` | `state` expired (over 10 minutes), was tampered with, or belongs to a different provider. | Start again and finish within 10 minutes. |
| `exchange_failed` | Token exchange failed: redirect URI mismatch, wrong client credentials, no Xero organisation authorised, or QuickBooks sent no `realmId`. The API logs `XERO connect failed for company …` with the details. | Check the redirect URI and credentials in the provider portal. For Xero, make sure an organisation (not just a user login) is authorised. |

### Mapping errors

A mapping problem fails the **document**, not the connection, so each failure
uses up one of its 5 attempts. With the 10-minute schedule, an unmapped
document stops retrying after about 50 minutes.

| `error` in the sync log | Cause | Fix |
| --- | --- | --- |
| `No XERO account code mapped for RECRUITER_FEE` | No mapping for that category and provider. | `PUT …/mappings` for the category, then `POST …/sync`. |
| `QuickBooks account with number "6100" not found` | No QuickBooks account has that `AcctNum`, and the code isn't numeric. | Use the correct account number, or the account's Id. |
| `QuickBooks bill failed (400): …` that mentions the account | The Id fallback was used but no account has that Id, or the account can't take expense lines. | Map to an active expense account. |
| `Xero bill push failed (400): … Account code '6100' is not a valid code …` | The code doesn't exist, is archived, or the account type can't be used on bills. | Map to an active expense account code. |
| `Xero bill push failed (400): … currency …` | `ACCOUNTING_CURRENCY` isn't enabled in the Xero organisation. | Enable the currency in Xero (requires multi-currency), or change `ACCOUNTING_CURRENCY`. |
| `Milestone no longer exists` | The milestone was deleted after being enqueued. | Nothing to export. Ignore it. |

#### Retrying documents that ran out of attempts

Documents with 5 failed attempts stay `FAILED` and are skipped by every later
sync. There is no API to reset them. After fixing the cause, an operator can
reset them in the database:

```sql
-- Re-queue exhausted documents for one connection.
UPDATE accounting_sync_logs
SET attempts = 0, "updatedAt" = now()
WHERE "connectionId" = '<connection id>'
  AND status = 'FAILED'
  AND attempts >= 5;
```

They are pushed on the next scheduled or manual sync. Duplicate protection
(see above) makes this safe even if a bill did reach the ledger before the
failure.
