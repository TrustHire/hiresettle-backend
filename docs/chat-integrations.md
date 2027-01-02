# Chat integrations (Slack, Discord, Teams, Telegram)

This document describes the chat notification integrations that post HireSettle events to team chat channels.

## Overview

HireSettle can forward selected in-app notification events to chat channels via incoming webhooks:

| Provider | Status | Queue | User field |
| --- | --- | --- | --- |
| Slack | Implemented | `slack` | `User.slackWebhookUrl` |
| Discord | Implemented | `discord` | `User.discordWebhookUrl` |
| Microsoft Teams | Implemented | `teams` | `User.teamsWebhookUrl` |
| Telegram | Not implemented yet | — | — |

Implementation references:

- Services: `src/modules/notifications/slack-notifications.service.ts`, `discord-notifications.service.ts`, `teams-notifications.service.ts`
- Queue processors: `src/queues/slack.processor.ts`, `src/queues/discord.processor.ts`, `src/queues/teams.processor.ts`
- Queue config: `src/queues/queues.module.ts`
- Dispatch: `src/modules/notifications/notifications.service.ts`

## Events sent to chat channels

The Slack/Discord/Teams integrations subscribe to the same "key" notification types (actionable, company-facing events):

| Notification type | Meaning | Slack/Discord/Teams |
| --- | --- | --- |
| `ENGAGEMENT_CREATED` | New engagement created / invite | ✅ |
| `PROOF_SUBMITTED` | Milestone proof submitted | ✅ |
| `MILESTONE_CONFIRMED` | Milestone confirmed | ✅ |
| `PAYMENT_RELEASED` | Payment released | ✅ |
| `DISPUTE_RAISED` | Dispute raised | ✅ |
| `DISPUTE_RESOLVED` | Dispute resolved | ✅ |
| `REPLACEMENT_REQUESTED` | Replacement requested | ✅ |
| `ENGAGEMENT_CANCELLED` | Engagement cancelled | ✅ |
| `FUNDING_SHORTFALL_DETECTED` | Escrow funding shortfall detected | ✅ |

Other notification types (e.g. reminders, account-level notices) are not forwarded to chat channels by default.

## Setup

### Slack

1. In Slack, create an **Incoming Webhook** for the target workspace/channel (Slack App > Incoming Webhooks > Add New Webhook to Workspace).
2. Copy the webhook URL (looks like `https://hooks.slack.com/services/...`).
3. Store the URL on the HireSettle user who should receive channel alerts by setting `User.slackWebhookUrl` to the webhook URL (via the profile/webhook settings API when exposed, or by an operator-managed DB update in environments where no UI exists yet).
4. Trigger a supported event (for example, create an engagement) and confirm the message appears in the channel.

Notes:
- Messages are posted as Slack Block Kit payloads (header + message + optional context + "View in HireSettle" link).
- The link uses `FRONTEND_URL` (default `https://app.hiresettle.com`).

### Discord

1. In Discord, open the target channel settings > **Integrations** > **Webhooks** > **New Webhook**.
2. Copy the webhook URL (looks like `https://discord.com/api/webhooks/...`).
3. Store the URL on the HireSettle user as `User.discordWebhookUrl`.
4. Trigger a supported event and confirm the embed appears in the channel.

Notes:
- Messages are posted as Discord webhook embeds (title, description, HireSettle footer, timestamp).

### Microsoft Teams

1. In Microsoft Teams, create an **Incoming Webhook** connector/workflow for the target channel (the exact UI depends on Teams/Workflows configuration; use the Teams "Incoming Webhook" workflow/connector and copy its URL).
2. Copy the webhook URL.
3. Store the URL on the HireSettle user as `User.teamsWebhookUrl`.
4. Trigger a supported event and confirm the Adaptive Card appears in the channel.

Notes:
- Messages are posted as Teams `message` payloads containing an Adaptive Card (`application/vnd.microsoft.card.adaptive`, schema `http://adaptivecards.io/schemas/adaptive-card.json`) with title, message, key facts, and a "View in HireSettle" action.

### Telegram

Telegram chat delivery is **not implemented** in the current codebase (no Telegram service/queue/processor/user field exists).

If/when Telegram support is added, the expected setup would be:
1. Create a bot with BotFather and obtain a bot token.
2. Add the bot to the target chat/channel and obtain the chat ID.
3. Configure the bot token/chat destination in HireSettle (secret/config) and enable the Telegram notification channel.

Until then, use Slack, Discord, or Teams for chat notifications.

## Delivery, retries, and rate limits

### Queue-based delivery

When a supported notification is created for a user with a configured webhook URL, `NotificationsService` enqueues a job on the provider queue (`slack`, `discord`, or `teams`) with the payload:

```json
{
  "webhookUrl": "https://hooks.slack.com/services/...",
  "type": "PAYMENT_RELEASED",
  "title": "Payment released",
  "message": "Milestone 2 payment was released.",
  "data": { "engagementTitle": "Senior Backend Engineer", "milestoneIndex": 2 }
}
```

The corresponding processor (`SlackProcessor` / `DiscordProcessor` / `TeamsProcessor`) calls the provider webhook over HTTPS using `axios` with a 10-second timeout. If the POST throws (non-2xx, timeout, network error), the job fails and BullMQ retries it.

### Retry behavior

Configured in `src/queues/queues.module.ts`:

| Queue | Attempts | Backoff |
| --- | --- | --- |
| `slack` | 3 | exponential, 2000 ms base delay |
| `discord` | 3 | exponential, 2000 ms base delay |
| `teams` | 3 | exponential, 2000 ms base delay |

This means a failing delivery is retried up to 3 attempts total with exponential backoff (2s, 4s, ...). After the final attempt, the job remains failed in BullMQ for inspection/replay via the queue admin tooling.

### Rate limits

- **HireSettle-side rate limits:** there is no dedicated per-channel rate limiter configured for chat webhook queues today (unlike some other queues). Delivery is best-effort and bounded mainly by queue retries and the 10s HTTP timeout.
- **Provider rate limits:** Slack/Discord/Teams incoming webhooks enforce their own provider-side rate limits. If a provider returns `429`/rate-limit errors, the request fails and the normal BullMQ retry/backoff applies. For high-volume environments, consider adding a BullMQ limiter per queue and/or batching/deduping noisy events.

## Example payloads

### Slack (Block Kit)

```json
{
  "blocks": [
    {
      "type": "header",
      "text": { "type": "plain_text", "text": "💰 Payment released", "emoji": true }
    },
    {
      "type": "section",
      "text": { "type": "mrkdwn", "text": "Milestone 2 payment was released." }
    },
    {
      "type": "section",
      "text": { "type": "mrkdwn", "text": "*Senior Backend Engineer* · milestone *2*" }
    },
    {
      "type": "context",
      "elements": [
        { "type": "mrkdwn", "text": "HireSettle · <https://app.hiresettle.com|View in HireSettle>" }
      ]
    }
  ]
}
```

### Discord (embed)

```json
{
  "embeds": [
    {
      "title": "💰 Payment released",
      "description": "Milestone 2 payment was released.",
      "color": 5793266,
      "footer": { "text": "HireSettle" },
      "timestamp": "2026-12-21T12:00:00.000Z"
    }
  ]
}
```

### Microsoft Teams (Adaptive Card)

```json
{
  "type": "message",
  "attachments": [
    {
      "contentType": "application/vnd.microsoft.card.adaptive",
      "contentUrl": null,
      "content": {
        "$schema": "http://adaptivecards.io/schemas/adaptive-card.json",
        "type": "AdaptiveCard",
        "version": "1.4",
        "body": [
          {
            "type": "TextBlock",
            "text": "💰 Payment released",
            "size": "Large",
            "weight": "Bolder",
            "wrap": true,
            "color": "Good"
          },
          {
            "type": "TextBlock",
            "text": "Milestone 2 payment was released.",
            "wrap": true
          },
          {
            "type": "FactSet",
            "facts": [
              { "title": "Engagement", "value": "Senior Backend Engineer" },
              { "title": "Milestone", "value": "2" }
            ]
          },
          {
            "type": "TextBlock",
            "text": "HireSettle",
            "size": "Small",
            "isSubtle": true,
            "spacing": "Medium"
          }
        ],
        "actions": [
          {
            "type": "Action.OpenUrl",
            "title": "View in HireSettle",
            "url": "https://app.hiresettle.com"
          }
        ]
      }
    }
  ]
}
```

## Troubleshooting

- Confirm the user has the correct webhook URL field set (`slackWebhookUrl`, `discordWebhookUrl`, or `teamsWebhookUrl`).
- Confirm the event type is one of the supported key types listed above.
- Check BullMQ queue/failed jobs for `slack`, `discord`, or `teams` (see [Queues](./queues.md) / Bull Board).
- Verify the webhook URL is still active in the provider (rotated/revoked webhooks return 404/410).
- For provider 429 responses, reduce notification volume or add queue rate limiting.
