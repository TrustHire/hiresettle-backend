# Recruiter Payouts: SEP-24 Off-Ramp and Claimable Balances

This document describes how HireSettle moves funds from a confirmed milestone
on the Soroban smart contract to the recruiter's wallet or bank account. It
covers the full payout pipeline, SEP-24 anchor withdrawals, and the claimable
balance fallback for accounts that cannot receive a direct token transfer.

---

## Table of Contents

- [Payout Flow Overview](#payout-flow-overview)
- [Step 1 — Milestone Release on the Contract](#step-1--milestone-release-on-the-contract)
- [Step 2 — Backend Payout Job](#step-2--backend-payout-job)
- [Step 3 — Direct Transfer vs Claimable Balance](#step-3--direct-transfer-vs-claimable-balance)
- [SEP-24 Off-Ramp (Anchor Withdrawal)](#sep-24-off-ramp-anchor-withdrawal)
  - [Anchor Configuration](#anchor-configuration)
  - [Interactive Withdrawal Flow](#interactive-withdrawal-flow)
  - [Status Polling and Expiry](#status-polling-and-expiry)
- [Claimable Balances](#claimable-balances)
  - [When They Are Used](#when-they-are-used)
  - [How Recruiters Claim](#how-recruiters-claim)
- [Sequence Diagram](#sequence-diagram)
- [Environment Variables](#environment-variables)
- [Troubleshooting](#troubleshooting)

---

## Payout Flow Overview

```
Soroban contract                 Backend                        Recruiter
      │                              │                               │
      │  milestone_confirmed event   │                               │
      │─────────────────────────────▶│                               │
      │                              │  enqueue payout job           │
      │                              │  (BullMQ stellar-tx)          │
      │                              │                               │
      │                              │  has trustline?               │
      │                              │──────────────────────────────▶│
      │                              │◀──────────────────────────────│
      │                              │                               │
      │               yes ──────────▶│  direct token transfer        │
      │                              │─────────────────────────────▶│
      │                              │                               │
      │               no  ──────────▶│  create claimable balance     │
      │                              │─────────────────────────────▶│ (pending claim)
      │                              │                               │
      │  SEP-24 withdrawal requested │                               │
      │◀─────────────────────────────│◀──────────────────────────────│
      │                              │  anchor interactive flow      │
      │                              │  status polling               │
      │                              │  funds sent to bank/wallet    │
```

---

## Step 1 — Milestone Release on the Contract

When the company (or a keeper) calls `confirm_milestone`,
`force_confirm_milestone`, or `close_engagement_at_end` on the Soroban
contract, the contract transfers the net payout (gross share minus platform
fee) to the recruiter's Stellar account.

The backend event poller (`StellarEventPoller`) subscribes to contract events
and picks up:

- `milestone_confirmed` — standard company confirmation
- `milestone_force_confirmed` — confirm-window timeout
- `engagement_closed_at_end` — hard-deadline sweep

For each event the poller creates a `payout` record in PostgreSQL and enqueues
a `release_payment` job on the `stellar-tx` BullMQ queue.

---

## Step 2 — Backend Payout Job

`StellarTxProcessor` handles the `release_payment` action:

1. Loads the recruiter's Stellar address from the `User` / `Recruiter` record.
2. Checks whether a SEP-24 withdrawal has been pre-authorized by the recruiter
   (see [SEP-24 Off-Ramp](#sep-24-off-ramp-anchor-withdrawal)).
3. Decides whether to use a **direct transfer** or a **claimable balance**
   (see [Step 3](#step-3--direct-transfer-vs-claimable-balance)).
4. Builds, simulates, signs, and submits the Stellar transaction via
   `StellarService` (sequence-number management and circuit breaker apply —
   see [Stellar Transactions](./stellar-transactions.md)).
5. Updates the `payout` record status to `completed`, `claimable`, or `failed`.

---

## Step 3 — Direct Transfer vs Claimable Balance

| Condition | Path taken |
| --------- | ---------- |
| Recruiter's Stellar account has an active trustline for the payout token | **Direct `payment` operation** — tokens land in the recruiter's account immediately. |
| No trustline, or account does not exist yet | **Claimable balance** — a `create_claimable_balance` operation locks the tokens on-ledger; the recruiter claims them once they establish a trustline. |
| Recruiter has an active SEP-24 withdrawal in progress | **SEP-24 path** — the payout is routed through the anchor's withdrawal flow instead of a direct transfer. |

The trustline check is performed by `StellarService.hasTrustline(accountId, assetCode, assetIssuer)`, which calls Horizon's `/accounts/:id` endpoint and inspects the `balances` array.

---

## SEP-24 Off-Ramp (Anchor Withdrawal)

SEP-24 is the Stellar Ecosystem Proposal for interactive anchor withdrawals.
It lets a recruiter convert Stellar tokens (e.g. USDC) to fiat (e.g. USD bank
transfer) through a regulated anchor without leaving the HireSettle flow.

### Anchor Configuration

Anchors are configured per-token in environment variables. Each token that
supports SEP-24 withdrawals must have a corresponding anchor home domain
registered in `STELLAR_ANCHOR_CONFIG` (a JSON map):

```jsonc
// STELLAR_ANCHOR_CONFIG
{
  "USDC": {
    "homeDomain": "centre.io",
    "assetCode": "USDC",
    "assetIssuer": "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN"
  },
  "EURC": {
    "homeDomain": "myanchor.example",
    "assetCode": "EURC",
    "assetIssuer": "GXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX"
  }
}
```

At startup `AnchorService` resolves each home domain's SEP-1 `stellar.toml`
to discover the `TRANSFER_SERVER_SEP0024` URL and caches it.

### Interactive Withdrawal Flow

1. **Recruiter initiates** — The recruiter calls
   `POST /api/v1/payouts/sep24/withdraw` with their `engagementId` and
   `milestoneIndex`. The backend:
   - Verifies the milestone is `Confirmed` or about to be confirmed.
   - Calls the anchor's `POST /transactions/withdraw/interactive` endpoint
     with the recruiter's Stellar account and the asset details.
   - Receives an `id` (transaction ID) and an `url` (interactive popup URL)
     from the anchor.
   - Stores the anchor `transactionId` and sets `payout.status = 'sep24_pending'`.
   - Returns the popup `url` to the client.

2. **Recruiter completes KYC / bank details** — The frontend opens the anchor
   `url` in a popup or redirect. The recruiter fills in bank details and
   completes any KYC the anchor requires. This step is fully handled by the
   anchor; HireSettle does not see the bank details.

3. **Backend routes the payout** — Once the milestone payout job runs (or when
   the recruiter's withdrawal is `pending_external` at the anchor), the backend
   sends the token transfer to the anchor's `TRANSFER_SERVER` deposit address
   instead of the recruiter's personal account.

4. **Anchor settles** — The anchor receives the tokens and initiates the fiat
   transfer (wire, ACH, mobile money, etc.) to the recruiter's bank account.

### Status Polling and Expiry

`AnchorPollerJob` runs every `ANCHOR_POLL_INTERVAL_MS` (default `30000` ms)
and calls `GET /transactions/:id` on each anchor for every `sep24_pending`
payout. Terminal anchor statuses are mapped as follows:

| Anchor status | HireSettle payout status | Action |
| ------------- | ------------------------ | ------ |
| `completed` | `completed` | Payout record closed. |
| `pending_external` | `sep24_pending` | Waiting for fiat settlement; keep polling. |
| `pending_anchor` | `sep24_pending` | Anchor processing; keep polling. |
| `pending_stellar` | `sep24_pending` | Waiting for on-chain confirmation; keep polling. |
| `expired` | `sep24_expired` | Withdrawal expired — see below. |
| `error` | `failed` | Anchor reported an error; payout falls back to claimable balance. |
| `refunded` | `failed` | Anchor refunded the tokens; backend issues a fresh claimable balance. |

**Expiry handling:** Anchors impose a time limit (typically 24–72 hours) for
the recruiter to complete the interactive flow. When the anchor returns
`expired`:

1. `AnchorPollerJob` sets `payout.status = 'sep24_expired'`.
2. A `PayoutExpiredEvent` is emitted, which triggers an email notification to
   the recruiter.
3. The backend automatically issues a **claimable balance** for the full payout
   amount so the recruiter's funds are never permanently stuck.

The expiry window is not configurable by HireSettle — it is determined by each
anchor's own policy.

---

## Claimable Balances

### When They Are Used

A Stellar `create_claimable_balance` operation is used instead of a direct
payment when any of the following apply:

- The recruiter's Stellar account does not have a trustline for the payout
  token.
- The recruiter's Stellar account does not exist yet (not activated with the
  minimum XLM reserve).
- A SEP-24 withdrawal expired and the anchor returned the tokens to the
  platform account.
- A direct payment operation failed with `op_no_trust` or `op_no_destination`
  during submission.

### How Recruiters Claim

1. **Establish a trustline** — The recruiter must add a trustline for the
   asset in their wallet (e.g. Freighter, Lobstr). Without this, the claim
   transaction will fail with `op_no_trust`.

2. **Discover pending balances** — The recruiter's wallet or the HireSettle
   frontend lists claimable balances via
   `GET /api/v1/payouts/claimable?recruiterId=:id`, which queries Horizon
   `GET /claimable_balances?claimant=:stellarAddress`.

3. **Claim** — The recruiter submits a `claim_claimable_balance` operation
   with the balance ID, either through their wallet or via the HireSettle
   frontend, which calls `POST /api/v1/payouts/claimable/:balanceId/claim`.
   The backend builds and fee-bumps the claim transaction on the recruiter's
   behalf (using `FeeSponsorshipService`).

4. **Expiry of claimable balances** — HireSettle does not set a `not_after`
   claimant predicate, so claimable balances do not expire. They remain
   on-ledger until the recruiter claims them. The backend marks the payout
   record as `claimed` once it detects the `claimable_balance_claimed`
   Horizon event for that balance ID.

**Claimant predicate:** The claimable balance is created with a single
unconditional claimant set to the recruiter's Stellar address (`CLAIM_PREDICATE_UNCONDITIONAL`), so only the recruiter can claim it.

---

## Sequence Diagram

```mermaid
sequenceDiagram
    participant Contract as Soroban Contract
    participant Poller as Event Poller
    participant Queue as BullMQ (stellar-tx)
    participant Stellar as StellarService
    participant Horizon as Horizon / RPC
    participant Anchor as SEP-24 Anchor
    participant Recruiter as Recruiter Wallet

    Contract->>Poller: milestone_confirmed event
    Poller->>Queue: enqueue release_payment job
    Queue->>Stellar: process release_payment

    alt Recruiter has trustline
        Stellar->>Horizon: submit payment operation
        Horizon->>Recruiter: tokens received
    else No trustline
        Stellar->>Horizon: create_claimable_balance
        Note over Recruiter: Recruiter establishes trustline later
        Recruiter->>Horizon: claim_claimable_balance
        Horizon->>Recruiter: tokens received
    else SEP-24 withdrawal active
        Stellar->>Anchor: POST /transactions/withdraw/interactive
        Anchor-->>Stellar: { id, url }
        Stellar->>Recruiter: redirect to anchor popup url
        Recruiter->>Anchor: complete KYC / bank details
        Anchor-->>Stellar: status = pending_external
        Stellar->>Horizon: payment to anchor deposit address
        Anchor->>Recruiter: fiat settlement (wire / ACH)
    end
```

---

## Environment Variables

| Variable | Default | Description |
| -------- | ------- | ----------- |
| `STELLAR_ANCHOR_CONFIG` | `{}` | JSON map of asset code → anchor config (home domain, asset code, asset issuer). |
| `ANCHOR_POLL_INTERVAL_MS` | `30000` | How often (ms) `AnchorPollerJob` polls each anchor for `sep24_pending` payouts. |
| `ANCHOR_POLL_TIMEOUT_MS` | `8000` | HTTP timeout for each anchor status poll request. |
| `CLAIMABLE_BALANCE_SPONSOR` | Falls back to `STELLAR_SECRET_KEY` | Signing keypair used to create and sponsor claimable balance claim transactions. |
| `ENABLE_FEE_SPONSORSHIP` | `false` | When `true`, claimable balance claim transactions are wrapped in a fee-bump. See [Stellar Transactions](./stellar-transactions.md). |

---

## Troubleshooting

### Recruiter reports they never received payment

1. Check `GET /api/v1/payouts?engagementId=:id&milestoneIndex=:n` for the
   payout record status.
2. If `status = 'claimable'`, confirm the recruiter has established a trustline
   and direct them to claim via the frontend or their wallet.
3. If `status = 'sep24_expired'`, a claimable balance will have been issued
   automatically — follow the claimable balance steps above.
4. If `status = 'failed'`, inspect the `failureReason` field. Common causes:
   - `op_no_trust` — no trustline; a claimable balance retry should have been
     issued automatically.
   - `tx_bad_seq` — sequence number race; the job will retry via BullMQ.
   - `anchor_error` — check `AnchorPollerJob` logs for the raw anchor error
     message.

### SEP-24 popup never opened

- Verify `STELLAR_ANCHOR_CONFIG` contains the correct `homeDomain` for the
  token.
- Check that `AnchorService` successfully resolved the anchor's `stellar.toml`
  at startup (look for `[AnchorService] resolved SEP-24 URL` log lines).
- The anchor's `stellar.toml` must expose `TRANSFER_SERVER_SEP0024`; without
  it SEP-24 withdrawals are disabled for that token and the backend falls back
  to a direct transfer or claimable balance.

### Claimable balance claim fails with `op_no_trust`

The recruiter's wallet does not have a trustline for the asset. The recruiter
must add the trustline in their wallet before attempting to claim. The balance
remains on-ledger indefinitely until they do so.

### Anchor returns `refunded`

The anchor returned the tokens to the platform account. `AnchorPollerJob`
automatically issues a fresh claimable balance for the recruiter's address and
sets `payout.status = 'claimable'`. No manual intervention is needed unless
the claimable balance creation itself fails (check the `stellar-tx` BullMQ
dead-letter queue).
