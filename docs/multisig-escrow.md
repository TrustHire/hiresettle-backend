# Multisig Company Escrow Accounts

This document describes how multisig company escrow accounts work in the API: how signer sets and thresholds are configured, how pending transactions move through their lifecycle, and how to create, sign, submit, and inspect them.

## Overview

A multisig company escrow account is controlled by a **signer set** rather than a single key. Each signer set defines:

- The set of signers (each with a public key) that are authorized to approve transactions.
- A **threshold**: the number of distinct signatures required before a transaction is submitted to Horizon.

Transactions are staged as **pending transactions** that carry unsigned XDR. Signers add signatures one at a time. Once the number of distinct signatures reaches the threshold, the API automatically submits the signed transaction to Horizon.

## Signer sets and thresholds

### `CompanyEscrowSignerSet`

A signer set belongs to a company escrow account and groups its authorized signers.

| Field | Description |
| --- | --- |
| `id` | Unique identifier for the signer set (`signerSetId`). |
| `companyId` | The company that owns the escrow account. |
| `threshold` | Number of distinct signatures required to submit a transaction. |
| `signers` | The list of `CompanyEscrowSigner` rows in the set. |

### `CompanyEscrowSigner`

A signer is a single authorized public key within a signer set.

| Field | Description |
| --- | --- |
| `id` | Unique identifier for the signer (`signerId`). |
| `signerSetId` | The signer set this signer belongs to. |
| `publicKey` | The Stellar public key of the signer. |

### Rules

- **`threshold <= signer count`** — the threshold can never exceed the number of signers in the set. A signer set with 3 signers can have a threshold of at most 3.
- **Unique signer public keys per set** — the same public key cannot appear twice in a single signer set. Duplicate public keys are rejected when the set is created or updated.
- A threshold of `1` behaves like a single-signature escrow; a threshold equal to the signer count requires every signer to approve.

## Pending transaction lifecycle

### `MultisigPendingTransaction`

A pending transaction represents an unsigned transaction waiting for signatures.

| Field | Description |
| --- | --- |
| `id` | Unique identifier (`pendingTxId`). |
| `signerSetId` | The signer set that governs this transaction. |
| `unsignedXdr` | The base64-encoded unsigned transaction envelope (XDR). |
| `status` | One of `PENDING`, `SUBMITTED`, or `FAILED`. |
| `errorMessage` | Populated when `status` is `FAILED`; describes the Horizon submission error. |
| `transactionHash` | Populated when `status` is `SUBMITTED`; the Horizon transaction hash. |

### Statuses

| Status | Meaning |
| --- | --- |
| `PENDING` | The transaction is awaiting signatures. Signatures can still be added. |
| `SUBMITTED` | The threshold was met and Horizon accepted the transaction. No further signatures are accepted. |
| `FAILED` | The threshold was met but Horizon rejected the submission. `errorMessage` explains why. |

### `MultisigSignature`

Each signature added to a pending transaction is stored as a `MultisigSignature` row.

| Field | Description |
| --- | --- |
| `id` | Unique identifier for the signature row. |
| `pendingTxId` | The pending transaction being signed. |
| `signerId` | The signer that produced the signature. |
| `signature` | The signature payload (base64-encoded). |

**Uniqueness:** `MultisigSignature` rows are unique per `(pendingTxId, signerId)`. A signer can only contribute one signature to a given pending transaction. Submitting a signature from a signer that has already signed is a **no-op**: the existing signature is kept, the request succeeds, and the signature is **never double-counted** toward the threshold.

## Walkthrough

### 1. Register a signer set

Create a signer set with its signers and threshold.

```bash
curl -X POST https://api.example.com/multisig/signer-sets \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $API_TOKEN" \
  -d '{
    "companyId": "cmp_123",
    "threshold": 2,
    "signers": [
      { "publicKey": "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF" },
      { "publicKey": "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB" },
      { "publicKey": "GCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC" }
    ]
  }'
```

Example response:

```json
{
  "id": "ss_456",
  "companyId": "cmp_123",
  "threshold": 2,
  "signers": [
    { "id": "sig_1", "signerSetId": "ss_456", "publicKey": "GAAAA..." },
    { "id": "sig_2", "signerSetId": "ss_456", "publicKey": "GBBBB..." },
    { "id": "sig_3", "signerSetId": "ss_456", "publicKey": "GCCCC..." }
  ]
}
```

### 2. Create a pending transaction

Submit the unsigned transaction envelope (XDR) for the signer set. The transaction starts in `PENDING` status.

```bash
curl -X POST https://api.example.com/multisig/signer-sets/ss_456/pending-transactions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $API_TOKEN" \
  -d '{
    "unsignedXdr": "AAAAAgAAAAB...base64-encoded-unsigned-xdr..."
  }'
```

Example response:

```json
{
  "id": "ptx_789",
  "signerSetId": "ss_456",
  "unsignedXdr": "AAAAAgAAAAB...base64-encoded-unsigned-xdr...",
  "status": "PENDING",
  "errorMessage": null,
  "transactionHash": null
}
```

### 3. Add signatures

Each signer submits their signature for the pending transaction.

```bash
curl -X POST https://api.example.com/multisig/pending-transactions/ptx_789/signatures \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $API_TOKEN" \
  -d '{
    "signerId": "sig_1",
    "signature": "base64-encoded-signature-from-signer-1"
  }'
```

Example response while the threshold has not yet been reached:

```json
{
  "id": "ptx_789",
  "signerSetId": "ss_456",
  "status": "PENDING",
  "signaturesCollected": 1,
  "threshold": 2,
  "errorMessage": null,
  "transactionHash": null
}
```

A second signer adds their signature:

```bash
curl -X POST https://api.example.com/multisig/pending-transactions/ptx_789/signatures \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $API_TOKEN" \
  -d '{
    "signerId": "sig_2",
    "signature": "base64-encoded-signature-from-signer-2"
  }'
```

Once the threshold is met, the API automatically submits the fully signed transaction to Horizon. The response reflects the outcome:

```json
{
  "id": "ptx_789",
  "signerSetId": "ss_456",
  "status": "SUBMITTED",
  "signaturesCollected": 2,
  "threshold": 2,
  "errorMessage": null,
  "transactionHash": "a1b2c3d4e5f6..."
}
```

If a signer submits a signature they have already provided, the request is a no-op. The response returns the current state and the signature is not counted again:

```json
{
  "id": "ptx_789",
  "signerSetId": "ss_456",
  "status": "PENDING",
  "signaturesCollected": 1,
  "threshold": 2,
  "errorMessage": null,
  "transactionHash": null
}
```

### 4. Check status

Poll the pending transaction to see its current status, collected signatures, and (once submitted) the Horizon transaction hash.

```bash
curl -X GET https://api.example.com/multisig/pending-transactions/ptx_789 \
  -H "Authorization: Bearer $API_TOKEN"
```

Example response:

```json
{
  "id": "ptx_789",
  "signerSetId": "ss_456",
  "unsignedXdr": "AAAAAgAAAAB...base64-encoded-unsigned-xdr...",
  "status": "SUBMITTED",
  "signaturesCollected": 2,
  "threshold": 2,
  "errorMessage": null,
  "transactionHash": "a1b2c3d4e5f6..."
}
```

## Failure cases

| Case | Behavior |
| --- | --- |
| **Threshold exceeds signer count** | Creating or updating a signer set with `threshold > signers.length` is rejected with a validation error. |
| **Duplicate signer public keys** | Creating or updating a signer set with the same `publicKey` twice is rejected with a validation error. |
| **Unknown signer set** | Requests referencing a `signerSetId` that does not exist return `404 Not Found`. |
| **Unknown pending transaction** | Requests referencing a `pendingTxId` that does not exist return `404 Not Found`. |
| **Unknown signer** | Submitting a signature with a `signerId` that is not part of the transaction's signer set is rejected with a validation error. |
| **Insufficient signatures** | The transaction remains in `PENDING` status until the threshold is reached. It is never submitted to Horizon with fewer than `threshold` distinct signatures. |
| **Duplicate signatures** | A signer submitting a second signature for the same pending transaction is a no-op. The existing signature is kept and is never double-counted toward the threshold. |
| **Failed Horizon submission** | If the threshold is met but Horizon rejects the transaction, the status becomes `FAILED` and `errorMessage` contains the Horizon error. The transaction is not retried automatically. |

Example of a failed submission:

```json
{
  "id": "ptx_790",
  "signerSetId": "ss_456",
  "status": "FAILED",
  "signaturesCollected": 2,
  "threshold": 2,
  "errorMessage": "tx_bad_seq: transaction sequence number does not match the account sequence",
  "transactionHash": null
}
```

## Endpoint summary

| Method | Path | Description |
| --- | --- | --- |
| `POST` | `/multisig/signer-sets` | Register a signer set with signers and threshold. |
| `POST` | `/multisig/signer-sets/:signerSetId/pending-transactions` | Create a pending transaction from unsigned XDR. |
| `POST` | `/multisig/pending-transactions/:pendingTxId/signatures` | Add a signer's signature; auto-submits to Horizon when the threshold is met. |
| `GET` | `/multisig/pending-transactions/:pendingTxId` | Check the status, signature count, and Horizon result of a pending transaction. |