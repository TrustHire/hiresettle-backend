import { Module } from "@nestjs/common";
import { BullModule } from "@nestjs/bullmq";
import { EmailProcessor } from "./email.processor";
import { StellarTxProcessor } from "./stellar-tx.processor";
import { WebhookProcessor } from "./webhook.processor";
import { SlackProcessor } from "./slack.processor";
import { DiscordProcessor } from "./discord.processor";
import { TeamsProcessor } from "./teams.processor";
import {
  MonthlyReportsProcessor,
  QUEUE_MONTHLY_REPORTS,
} from "./monthly-reports.processor";
import { MonthlyReportsService } from "./monthly-reports.service";
import { NotificationsModule } from "../modules/notifications/notifications.module";
import { StellarModule } from "../common/stellar/stellar.module";
import { EmailModule } from "../email/email.module";
import { PrismaModule } from "../common/prisma/prisma.module";
import { DistributedLockModule } from "../common/lock/distributed-lock.module";

export const QUEUE_EMAIL = "email";
export const QUEUE_STELLAR_TX = "stellar-tx";
export const QUEUE_WEBHOOK = "webhook";
export const QUEUE_SLACK = "slack";
export const QUEUE_DISCORD = "discord";
export const QUEUE_TEAMS = "teams";

// Shared retry defaults — imported by any module that registers a queue
export const emailQueueOptions = {
  name: QUEUE_EMAIL,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: "exponential", delay: 2000 },
  },
};
export const stellarTxQueueOptions = {
  name: QUEUE_STELLAR_TX,
  defaultJobOptions: {
    attempts: 5,
    backoff: { type: "exponential", delay: 5000 },
  },
};
export const webhookQueueOptions = {
  name: QUEUE_WEBHOOK,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: "exponential", delay: 2000 },
  },
};
export const slackQueueOptions = {
  name: QUEUE_SLACK,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: "exponential", delay: 2000 },
  },
};
export const discordQueueOptions = {
  name: QUEUE_DISCORD,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: "exponential", delay: 2000 },
  },
};
export const teamsQueueOptions = {
  name: QUEUE_TEAMS,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: "exponential", delay: 2000 },
  },
};
export const monthlyReportsQueueOptions = {
  name: QUEUE_MONTHLY_REPORTS,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: "exponential", delay: 5000 },
  },
};

@Module({
  imports: [
    BullModule.registerQueue(
      emailQueueOptions,
      stellarTxQueueOptions,
      webhookQueueOptions,
      slackQueueOptions,
      discordQueueOptions,
      teamsQueueOptions,
      monthlyReportsQueueOptions,
    ),
    NotificationsModule,
    StellarModule,
    EmailModule,
    PrismaModule,
    DistributedLockModule,
  ],
  providers: [
    EmailProcessor,
    StellarTxProcessor,
    WebhookProcessor,
    SlackProcessor,
    DiscordProcessor,
    TeamsProcessor,
    MonthlyReportsService,
    MonthlyReportsProcessor,
  ],
})
export class QueuesModule {}
