# Documentation

This directory contains the technical documentation for the HireSettle backend.

## Available Documents

| Document | Description |
|----------|-------------|
| [Accounting Export](./accounting-export.md) | Connecting Xero or QuickBooks, account mappings, what is synced, sync schedule and log, and troubleshooting. |
| [Admin Guide](./admin-guide.md) | Admin-only API endpoints, required role, and admin user management. |
| [Agencies](./agencies.md) | Recruiting agency accounts, member invites and removal, the agency dashboard, member engagement views, and payout split rules. |
| [Admin CLI](./cli.md) | Every CLI command, its arguments, examples, and required environment variables. |
| [Alerts](./alerts.md) | Prometheus alerting rules for latency, error rate, queue depth, and pool exhaustion. |
| [Architecture](./architecture.md) | System diagram, NestJS module layout, and external service interactions. |
| [ATS Integrations](./ats-integrations.md) | Connecting Greenhouse and Lever, configuring webhooks, stage mappings, signature verification, and secret rotation. |
| [Authentication](./authentication.md) | All login methods (email/password, Stellar wallet, Google OAuth, WebAuthn, TOTP 2FA, API keys) and the token/refresh lifecycle. |
| [Billing](./billing.md) | Company billing routes, fee summaries, and CSV export. |
| [Caching](./caching.md) | Overview of the caching layer, Redis/in-memory backends, and usage. |
| [Contributing](../CONTRIBUTING.md) | Branching strategy, commit conventions, and PR process. |
| [Database Schema](./database-schema.md) | Summary of all Prisma models, their purpose, key fields, and relationships. |
| [Data Retention](./data-retention.md) | Retention windows, account deletion lifecycle, scheduled PII anonymization job, and env vars. |
| [Deployment](./deployment.md) | Production deployment, build process, and migration ordering. |
| [Disputes](./disputes.md) | Dispute lifecycle, statuses, arbiter assignment and recusal, SLA timers, evidence deadlines, appeals, and arbiter payouts. |
| [Email Deliverability](./email-deliverability.md) | Bounce and complaint handling, the `SuppressedEmail` model, admin suppression removal, and `List-Unsubscribe` behaviour. |
| [Environment Variables](./environment-variables.md) | Complete reference for every environment variable, validation rules, and defaults. |
| [Error Codes](./error-codes.md) | API error response envelope shape, status codes, and handling guidance. |
| [Feature Flags](./feature-flags.md) | How to create, toggle, and check feature flags in code, plus admin API reference and naming conventions. |
| [Glossary](./glossary.md) | Domain-specific terms: Engagement, Milestone, Escrow, Arbiter, Soroban, and more. |
| [GraphQL API](./graphql.md) | GraphQL endpoint location, authentication, all available queries with examples, and REST features not yet in GraphQL. |
| [Incident Response](./incident-response.md) | Incident severity levels, triage process, escalation path, and postmortem template. |
| [KYC](./kyc.md) | Recruiter KYC states, document upload, admin review, and accepted file types/size limits. |
| [Load Testing](./load-testing.md) | k6 load and stress test suite, SLO targets, and how to interpret results. |
| [Monitoring](./monitoring.md) | Prometheus metrics emitted by the backend, labels, and example Grafana/PromQL queries. |
| [Multi-Currency](./multi-currency.md) | `ALLOWED_TOKENS` configuration for accepting multiple Stellar token contracts. |
| [Multisig Escrow](./multisig-escrow.md) | Multisig company escrow accounts: signer sets, thresholds, and creating, signing, and submitting pending transactions. |
| [Notifications Guide](./notifications-guide.md) | How in-app, email, and SSE notifications are delivered and configured. |
| [Chat Integrations](./chat-integrations.md) | Slack, Discord, Teams (and Telegram status) webhook setup, events, retries, and example payloads. |
| [OpenAPI Guide](./openapi-guide.md) | Swagger UI access, OpenAPI decorator conventions, and schema generation. |
| [Performance](./performance.md) | k6 performance test scenarios, p95 SLO target, and how to add new scenarios. |
| [Queues](./queues.md) | BullMQ queue names, producers, processors, retry settings, Bull Board access, and dead-letter event requeueing. |
| [Rate Limiting](./rate-limiting.md) | Default throttle limits, per-route overrides, and Retry-After headers. |
| [Realtime Notifications](./realtime-notifications.md) | Connecting to the `GET /notifications/stream` SSE endpoint, event payload format, and reconnect/heartbeat behaviour. |
| [Runbook](./runbook.md) | On-call runbook with step-by-step resolution for each Prometheus alert. |
| [S3 Cleanup](./s3-cleanup.md) | Presigned URL configuration and the orphaned S3 object cleanup job. |
| [Secrets](./secrets.md) | Secret management, credential rotation procedures, and production injection. |
| [Security](./security.md) | Dependency vulnerability scanning and triage process. |
| [SSO](./sso.md) | SAML/OIDC configuration for enterprise companies, Okta/Azure AD/Google Workspace setup, domain verification, auto-join, and troubleshooting. |
| [Stellar Integration](./stellar-integration.md) | Integration details with the Stellar blockchain, event polling, and contract interaction. |
| [Stellar Transactions](./stellar-transactions.md) | Transaction submission queue, sequence numbers, fee-bump sponsorship, Horizon failover, circuit breaker, and troubleshooting. |
| [Payouts](./payouts.md) | Recruiter payout pipeline from milestone release to wallet — SEP-24 anchor off-ramp, interactive withdrawal flow, status polling, expiry handling, and claimable balance fallback. |
| [Team Management](./team-management.md) | Company member invites, acceptance, role permissions, and removing members. |
| [Data Retention](./data-retention.md) | Retention windows, account deletion lifecycle, scheduled PII anonymization job, and env vars. |
| [API Versioning](./api-versioning.md) | Current URL versioning convention and deprecation/sunset policy. |
| [Testing](./testing.md) | Testing layers, test layout, mocking conventions, commands, and coverage requirements. |
