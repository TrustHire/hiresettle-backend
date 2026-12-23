# Disputes

This document describes the full lifecycle of a dispute: how disputes are created, assigned to arbiters, reviewed, escalated, appealed and resolved, and how arbiters are paid.

## Overview

A dispute is opened against an order by a party (buyer or seller). Once opened, the dispute moves through a series of **stages** and **statuses**, is assigned to an arbiter, collects evidence and private messages, and is ultimately resolved. A resolution can be appealed once, which triggers a second review by a different arbiter.

The constants referenced throughout this document live in `src/modules/disputes/dispute.constants.ts`; the orchestration lives in `src/modules/disputes/disputes.service.ts`, `src/modules/disputes/appeal.service.ts` and `src/modules/disputes/admin-disputes.controller.ts`.

## Statuses, stages and outcomes

### Statuses

The `DisputeStatus` enum (mirrored in Prisma) has three values:

| Status | Meaning |
| --- | --- |
| `OPEN` | The dispute has been created and is awaiting assignment / initial handling. |
| `UNDER_REVIEW` | An arbiter has been assigned and is actively reviewing evidence. |
| `RESOLVED` | A final decision has been made. The dispute is closed (unless appealed). |

### Stages

The `DisputeStage` enum tracks *where* in the workflow the dispute currently is:

| Stage | Meaning |
| --- | --- |
| `ASSIGNMENT` | Waiting for an arbiter to be auto-assigned or manually assigned by an admin. |
| `ARBITER_REVIEW` | The assigned arbiter is reviewing evidence and messages before deciding. |
| `APPEAL_REVIEW` | A resolution was appealed and a second, non-conflicted arbiter is reviewing it. |

### Outcomes

When a dispute is resolved, the resolution records an outcome (`DisputeResolution` / outcome enum in Prisma). Outcomes determine how funds are split between buyer and seller (e.g. favour buyer, favour seller, split). The exact outcome values are defined by the Prisma `Dispute` enums and are persisted on the dispute record alongside the resolving arbiter and resolution notes.

### State diagram

```mermaid
stateDiagram-v2
    [*] --> OPEN: dispute created

    state "OPEN" as OPEN
    state "UNDER_REVIEW" as UNDER_REVIEW
    state "RESOLVED" as RESOLVED

    state OPEN {
        [*] --> ASSIGNMENT
        ASSIGNMENT --> ASSIGNMENT: auto-assign / admin override
    }

    state UNDER_REVIEW {
        [*] --> ARBITER_REVIEW
        ARBITER_REVIEW --> ARBITER_REVIEW: evidence / messages
    }

    state RESOLVED {
        [*] --> FINAL
        FINAL --> APPEAL_REVIEW: appeal filed (once, in window)
        APPEAL_REVIEW --> FINAL: appeal decided (final)
    }

    OPEN --> UNDER_REVIEW: arbiter assigned
    UNDER_REVIEW --> RESOLVED: arbiter resolves
    RESOLVED --> UNDER_REVIEW: appeal accepted (APPEAL_REVIEW)
```

In short:

1. A dispute is created in status `OPEN`, stage `ASSIGNMENT`.
2. An arbiter is assigned (auto or manual), moving it to `UNDER_REVIEW` / `ARBITER_REVIEW`.
3. The arbiter resolves it, moving it to `RESOLVED`.
4. Optionally, a party appeals within the appeal window; the dispute enters `APPEAL_REVIEW` under a different arbiter, whose decision is final.

## Arbiter assignment

### Auto-assignment

When a dispute enters `ASSIGNMENT`, the service selects an arbiter automatically using these rules:

- **Fewest active disputes** — arbiters are ranked by the number of disputes they currently have in an active (non-resolved) state; the least-loaded eligible arbiter is chosen.
- **Exclusion of parties** — the buyer and seller involved in the dispute are never eligible, nor is any arbiter who is a party to the order.
- **Exclusion of recused arbiters** — any arbiter who has recused themselves from this dispute is excluded from selection.

If no eligible arbiter exists, the dispute remains in `ASSIGNMENT` until an admin intervenes.

### Admin manual override

Admins can manually assign or reassign an arbiter via the admin disputes endpoints, bypassing auto-assignment. Manual assignment still respects recusals and party exclusions unless explicitly overridden by the admin.

### Recusal

An assigned arbiter can recuse themselves from a dispute (e.g. conflict of interest). A recusal:

- Records the recusing arbiter against the dispute so they are excluded from future auto-assignment for that dispute.
- Returns the dispute to `ASSIGNMENT` so a new arbiter can be auto-assigned or manually assigned by an admin.

## Arbiter payout

When a dispute is resolved, the resolving arbiter is paid a fee. The fee is configured via:

- `ARBITER_FEE_TYPE` — either `FLAT` or `PERCENT`.
- `ARBITER_FEE_VALUE` — the flat amount (for `FLAT`) or the percentage (for `PERCENT`) applied to the disputed amount.

The computed payout is persisted as an **arbiter payout record** linked to the dispute and the arbiter. Payout records can be listed via `GET /disputes/arbiter-payouts`. Payouts for appealed disputes are attributed to the arbiter who issued the final decision.

## SLA timers, escalation and evidence deadlines

### SLA timers per stage

Each stage has an SLA budget, configurable via environment variables (with runtime overrides supported so operators can adjust without redeploying):

| Stage | Setting | Default behaviour |
| --- | --- | --- |
| `ASSIGNMENT` | `DISPUTE_SLA_ASSIGNMENT_HOURS` | Hours allowed to assign an arbiter before the dispute is overdue. |
| `ARBITER_REVIEW` | `DISPUTE_SLA_REVIEW_HOURS` | Hours allowed for the arbiter to review and resolve. |
| `APPEAL_REVIEW` | `DISPUTE_SLA_APPEAL_HOURS` | Hours allowed for the appeal arbiter to decide. |

Runtime overrides take precedence over the environment defaults when present.

### Overdue / escalation job

A scheduled job runs **every 10 minutes** and checks all active disputes against their stage SLA. Disputes that have exceeded their SLA are marked overdue and escalated (e.g. surfaced to admins for manual intervention / reassignment). The job is idempotent and only escalates disputes that have not already been escalated for the current stage.

### Evidence deadlines and warnings

Evidence submission is time-boxed:

- `DISPUTE_EVIDENCE_WINDOW_HOURS` — the window (in hours) during which parties may submit evidence after the dispute enters review.
- `DISPUTE_EVIDENCE_WARNING_HOURS` — how long before the evidence deadline a warning is issued to the parties.

Once the evidence window closes, further evidence submissions are rejected. Warnings are emitted ahead of the deadline so parties have time to respond.

## Appeal flow

A resolution can be appealed **once per dispute**:

1. **Eligibility** — an appeal may only be filed within `DISPUTE_APPEAL_WINDOW_HOURS` of the resolution, and only once per dispute.
2. **Different arbiter** — the appeal is assigned to a **different, non-conflicted arbiter** (the original arbiter and any recused arbiters are excluded).
3. **Appeal review** — the dispute enters stage `APPEAL_REVIEW`; the new arbiter reviews the appeal and any new evidence.
4. **Final decision** — the appeal arbiter's decision is **final**; the dispute returns to `RESOLVED` and no further appeal is permitted.

## Endpoints

All dispute-related endpoints. See `docs/openapi.json` for full request/response schemas.

### Party / arbiter endpoints

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/disputes` | List disputes visible to the caller. |
| `POST` | `/disputes` | Open a new dispute against an order. |
| `GET` | `/disputes/:id` | Get a single dispute (with stage, status, evidence and messages). |
| `POST` | `/disputes/:id/evidence` | Submit evidence for a dispute (within the evidence window). |
| `GET` | `/disputes/:id/evidence` | List evidence submitted for a dispute. |
| `POST` | `/disputes/:id/messages` | Send a private message on the dispute thread. |
| `GET` | `/disputes/:id/messages` | List private messages on the dispute thread. |
| `POST` | `/disputes/:id/recuse` | Recuse the calling arbiter from the dispute. |
| `POST` | `/disputes/:id/resolve` | Resolve the dispute (arbiter decision). |
| `POST` | `/disputes/:id/appeal` | File an appeal against a resolution (once, within the appeal window). |
| `GET` | `/disputes/arbiter-payouts` | List arbiter payout records. |

### Admin endpoints

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/admin/disputes` | List all disputes (admin view). |
| `GET` | `/admin/disputes/:id` | Get a dispute (admin view). |
| `POST` | `/admin/disputes/:id/assign` | Manually assign / reassign an arbiter (override). |
| `PATCH` | `/admin/disputes/bulk-resolve` | Bulk-resolve multiple disputes. |
| `POST` | `/admin/disputes/:id/escalate` | Manually escalate an overdue dispute. |
</｜｜DSML｜｜ parameter>
</｜｜DSML｜｜ invoke>
</｜｜DSML｜｜ calls>