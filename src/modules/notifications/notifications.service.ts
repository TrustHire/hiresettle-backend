import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import * as nodemailer from "nodemailer";
import { InjectQueue } from "@nestjs/bullmq";
import { Queue } from "bullmq";
import { PubSub } from "graphql-subscriptions";
import { PrismaService } from "../../common/prisma/prisma.service";
import { NotificationType, Notification } from "@prisma/client";
import { MetricsService } from "../../metrics/metrics.service";
import { EmailTemplateService } from "../../common/email/email-template.service";
import { cursorPage } from "../../common/pagination/cursor-pagination";
import {
  SlackNotificationsService,
  isSlackKeyType,
} from "./slack-notifications.service";
import {
  DiscordNotificationsService,
  isDiscordKeyType,
} from "./discord-notifications.service";
import {
  TeamsNotificationsService,
  isTeamsKeyType,
} from "./teams-notifications.service";

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);
  private transporter: nodemailer.Transporter;
  private userConnections: Map<string, any[]> = new Map();

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly emailTemplates: EmailTemplateService,
    @Optional() @InjectQueue("email") private readonly emailQueue?: Queue,
    @Optional() @InjectQueue("slack") private readonly slackQueue?: Queue,
    @Optional() @InjectQueue("discord") private readonly discordQueue?: Queue,
    @Optional() @InjectQueue("teams") private readonly teamsQueue?: Queue,
    @Optional() private readonly metrics?: MetricsService,
    @Optional() private readonly slackNotifications?: SlackNotificationsService,
    @Optional()
    private readonly discordNotifications?: DiscordNotificationsService,
    @Optional()
    private readonly teamsNotifications?: TeamsNotificationsService,
  ) {
    this.transporter = nodemailer.createTransport({
      host: this.config.get("SMTP_HOST"),
      port: this.config.get<number>("SMTP_PORT", 587),
      secure: false,
      auth: {
        user: this.config.get("SMTP_USER"),
        pass: this.config.get("SMTP_PASS"),
      },
    });
  }

  addConnection(userId: string, res: any) {
    if (!this.userConnections.has(userId)) {
      this.userConnections.set(userId, []);
    }
    this.userConnections.get(userId)!.push(res);
    this.metrics?.sseActiveConnections.inc();

    res.on("close", () => {
      const connections = this.userConnections.get(userId);
      if (connections) {
        const index = connections.indexOf(res);
        if (index > -1) {
          connections.splice(index, 1);
          this.metrics?.sseActiveConnections.dec();
        }
        if (connections.length === 0) {
          this.userConnections.delete(userId);
        }
      }
    });
  }

  removeConnection(userId: string, res: any) {
    const connections = this.userConnections.get(userId);
    if (connections) {
      const index = connections.indexOf(res);
      if (index > -1) {
        connections.splice(index, 1);
        this.metrics?.sseActiveConnections.dec();
      }
      if (connections.length === 0) {
        this.userConnections.delete(userId);
      }
    }
  }

  private pushToConnections(notification: Notification) {
    // GraphQL subscribers (#408) share the SSE real-time preference.
    this.pubSub
      ?.publish(NOTIFICATION_ADDED, { [NOTIFICATION_ADDED]: notification })
      .catch((err) =>
        this.logger.error(
          `Failed to publish notification ${notification.id} to GraphQL subscribers`,
          err?.message,
        ),
      );

    const connections = this.userConnections.get(notification.userId);
    if (connections) {
      connections.forEach((res) => {
        res.write(`data: ${JSON.stringify(notification)}\n\n`);
      });
    }
  }

  async notifyUser(
    stellarAddress: string,
    type: NotificationType,
    title: string,
    message: string,
    data?: Record<string, any>,
  ) {
    try {
      const user = await this.prisma.user.findUnique({
        where: { stellarAddress },
      });
      if (!user) {
        this.logger.warn(
          `No user found for ${stellarAddress} — skipping notification`,
        );
        return;
      }

      return this.notifyUserById(user.id, type, title, message, data);
    } catch (error) {
      this.logger.error(`Failed to notify ${stellarAddress}`, error.message);
    }
  }

  /**
   * #622: Notify the recruiter who asked a listing question that the company
   * has answered it. The asker is the only recipient; other recruiters never
   * learn who asked.
   */
  async notifyListingQuestionAnswered(
    askerUserId: string,
    listingId: string,
    questionId: string,
    listingTitle?: string,
  ) {
    const title = "Your question was answered";
    const message = listingTitle
      ? `The company answered your question on "${listingTitle}".`
      : "The company answered your question on a listing you asked about.";
    return this.notifyUserById(
      askerUserId,
      NotificationType.LISTING_QUESTION_ANSWERED,
      title,
      message,
      {
        listingId,
        questionId,
        ctaLink: `/listings/${listingId}#question-${questionId}`,
      },
    );
  }

  /**
   * #623: Notify the owning company that their listing has expired and is no
   * longer accepting applications.
   */
  async notifyListingExpired(
    companyUserId: string,
    listingId: string,
    listingTitle?: string,
  ) {
    const title = "Your listing has expired";
    const message = listingTitle
      ? `"${listingTitle}" has expired and is no longer visible in search. Repost it to reopen.`
      : "Your listing has expired and is no longer visible in search. Repost it to reopen.";
    return this.notifyUserById(
      companyUserId,
      NotificationType.LISTING_EXPIRED,
      title,
      message,
      {
        listingId,
        ctaLink: `/listings/${listingId}/repost`,
      },
    );
  }

  async notifyUserById(
    userId: string,
    type: NotificationType,
    title: string,
    message: string,
    data?: Record<string, any>,
  ) {
    try {
      const user = await this.prisma.user.findUnique({ where: { id: userId } });
      if (!user) {
        this.logger.warn(
          `No user found for id ${userId} — skipping notification`,
        );
        return;
      }

      const notification = await this.prisma.notification.create({
        data: { userId, type, title, message, data: data ?? {} },
      });

      const pref = await this.prisma.notificationPreference.findUnique({
        where: { userId_type: { userId, type } },
      });
      const sseEnabled = pref ? pref.sseEnabled : true;

      if (sseEnabled) {
        this.pushToConnections(notification);
      }

      // Browser web push (#392): respects the per-type pushEnabled preference.
      const pushEnabled = pref ? pref.pushEnabled : true;
      if (pushEnabled && this.webPush) {
        this.webPush.sendNotification(notification).catch((err) =>
          this.logger.error(`Web push failed for ${notification.id}`, err?.message),
        );
      }

      if (user.email) {
        const emailEnabled = pref ? pref.emailEnabled : true;

        if (emailEnabled) {
          const locale = user.locale ?? "en";
          if (this.emailQueue) {
            await this.emailQueue.add("send", {
              to: user.email,
              subject: title,
              message,
              type,
              notificationId: notification.id,
              data,
              locale,
            });
          } else {
            await this.sendEmail(
              user.email,
              title,
              message,
              type,
              data,
              locale,
            );
            await this.prisma.notification.update({
              where: { id: notification.id },
              data: { emailSent: true },
            });
          }
        }
      }

      // Batching (#279): group same-type events for the same user within batchWindowSeconds.
      const batchWindow = (user as any).batchWindowSeconds ?? 60;
      const now = new Date();
      const existingBatch = await this.prisma.notificationBatch.findFirst({
        where: { userId, type, flushedAt: null, expiresAt: { gt: now } },
      });
      if (existingBatch) {
        await this.prisma.notificationBatch.update({
          where: { id: existingBatch.id },
          data: { count: { increment: 1 } },
        });
        // Already batched — skip external channel delivery for this event
        return notification;
      }
      // Open a new batch window
      await this.prisma.notificationBatch.create({
        data: {
          userId,
          type,
          count: 1,
          firstData: (data as any) ?? {},
          expiresAt: new Date(now.getTime() + batchWindow * 1000),
        },
      });

      // Slack: post key, company-facing types when the user has configured a webhook.
      if ((user as any).slackWebhookUrl && isSlackKeyType(type)) {
        const slackJob = {
          webhookUrl: (user as any).slackWebhookUrl,
          type,
          title,
          message,
          data,
        };
        if (this.slackQueue) {
          await this.slackQueue.add("send", slackJob);
        } else if (this.slackNotifications) {
          await this.slackNotifications.send(
            type,
            title,
            message,
            data,
            (user as any).slackWebhookUrl,
          );
        }
      }

      // Discord: mirror Slack event selection (#278)
      if ((user as any).discordWebhookUrl && isDiscordKeyType(type)) {
        const discordJob = {
          webhookUrl: (user as any).discordWebhookUrl,
          type,
          title,
          message,
        };
        if (this.discordQueue) {
          await this.discordQueue.add("send", discordJob);
        } else if (this.discordNotifications) {
          await this.discordNotifications.send(
            type,
            title,
            message,
            (user as any).discordWebhookUrl,
          );
        }
      }

      // Microsoft Teams: mirror Slack event selection, Adaptive Card payload (#391)
      if ((user as any).teamsWebhookUrl && isTeamsKeyType(type)) {
        const teamsJob = {
          webhookUrl: (user as any).teamsWebhookUrl,
          type,
          title,
          message,
          data,
        };
        if (this.teamsQueue) {
          await this.teamsQueue.add("send", teamsJob);
        } else if (this.teamsNotifications) {
          await this.teamsNotifications.send(
            type,
            title,
            message,
            data,
            (user as any).teamsWebhookUrl,
          );
        }
      }

      return notification;
    } catch (error) {
      this.logger.error(`Failed to notify user ${userId}`, error.message);
    }
  }

  async getPreferences(userId: string) {
    const saved = await this.prisma.notificationPreference.findMany({
      where: { userId },
    });
    return Object.values(NotificationType).map((type) => {
      const pref = saved.find((p) => p.type === type);
      return {
        type,
        emailEnabled: pref ? pref.emailEnabled : true,
        inAppEnabled: pref ? pref.inAppEnabled : true,
        sseEnabled: pref ? pref.sseEnabled : true,
        pushEnabled: pref ? pref.pushEnabled : true,
      };
    });
  }

  async updatePreferences(
    userId: string,
    items: {
      type: NotificationType;
      emailEnabled?: boolean;
      inAppEnabled?: boolean;
      sseEnabled?: boolean;
      pushEnabled?: boolean;
    }[],
  ) {
    return Promise.all(
      items.map(({ type, ...changes }) =>
        this.prisma.notificationPreference.upsert({
          where: { userId_type: { userId, type } },
          create: { userId, type, ...changes },
          update: changes,
        }),
      ),
    );
  }

  async getDigestPreference(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { digestEnabled: true },
    });
    return { digestEnabled: user?.digestEnabled ?? false };
  }

  async setDigestPreference(userId: string, digestEnabled: boolean) {
    await this.prisma.user.update({
      where: { id: userId },
      data: { digestEnabled },
    });
    return { digestEnabled };
  }

  /**
   * Send a pre-rendered weekly digest email. Renders inline HTML (no
   * notification-type template) and rethrows on failure so callers can
   * track per-user send errors.
   */
  async sendDigestEmail(to: string, subject: string, html: string) {
    await this.transporter.sendMail({
      from: this.config.get("EMAIL_FROM") ?? "noreply@hiresettle.com",
      to,
      subject,
      html,
    });
    this.logger.log(`Digest email sent to ${to}: ${subject}`);
  }

  async findForUser(
    userId: string,
    unreadOnly = false,
    page = 1,
    limit = 20,
    cursor?: string,
  ) {
    const where: any = { userId };
    if (unreadOnly) where.read = false;
    // Exclude snoozed notifications (snoozedUntil is null or in the past)
    where.OR = [{ snoozedUntil: null }, { snoozedUntil: { lte: new Date() } }];

    const notifications = await this.prisma.notification.findMany({
      where,
      orderBy: { createdAt: "desc" },
      ...(cursor
        ? { cursor: { id: cursor }, skip: 1, take: limit + 1 }
        : { skip: (page - 1) * limit, take: limit }),
    });
    const total = await this.prisma.notification.count({ where });
    const unreadCount = await this.prisma.notification.count({
      where: { userId, read: false },
    });

    if (cursor) {
      const pageResult = cursorPage(notifications, limit);
      return {
        data: pageResult.data,
        meta: { total, limit, unreadCount, nextCursor: pageResult.nextCursor },
      };
    }

    return {
      data: notifications,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
        unreadCount,
      },
    };
  }

  async getUnreadCount(userId: string) {
    const now = new Date();
    return {
      unreadCount: await this.prisma.notification.count({
        where: {
          userId,
          read: false,
          OR: [{ snoozedUntil: null }, { snoozedUntil: { lte: now } }],
        },
      }),
    };
  }

  async snooze(notificationId: string, userId: string, until: string) {
    const snoozedUntil = new Date(until);
    if (isNaN(snoozedUntil.getTime()) || snoozedUntil <= new Date()) {
      throw new BadRequestException('until must be a valid future datetime');
    }
    const { count } = await this.prisma.notification.updateMany({
      where: { id: notificationId, userId },
      data: { snoozedUntil },
    });
    if (count === 0) throw new NotFoundException(`Notification ${notificationId} not found`);
    return { snoozedUntil };
  }

  async markRead(notificationId: string, userId: string) {    return this.prisma.notification.updateMany({
      where: { id: notificationId, userId },
      data: { read: true },
    });
  }

  async markAllRead(userId: string) {
    return this.prisma.notification.updateMany({
      where: { userId, read: false },
      data: { read: true },
    });
  }

  async remove(notificationId: string, userId: string) {
    const { count } = await this.prisma.notification.deleteMany({
      where: { id: notificationId, userId },
    });
    if (count === 0)
      throw new NotFoundException(`Notification ${notificationId} not found`);
    return { success: true };
  }

  async sendEmailDirect(
    to: string,
    subject: string,
    message: string,
    type: NotificationType,
    data?: Record<string, any>,
    locale = "en",
  ) {
    return this.sendEmail(to, subject, message, type, data, locale);
  }

  /**
   * Normalise optional company branding for email templates (#620).
   * Returns undefined when no branding is supplied so templates fall back to
   * the default HireSettle branding. Accent colours are validated as hex.
   */
  private resolveBranding(
    data?: Record<string, any>,
  ): { logoUrl?: string; accentColor?: string } | undefined {
    const raw = data?.branding ?? data?.companyBranding;
    if (!raw || typeof raw !== "object") return undefined;

    const logoUrl =
      typeof raw.logoUrl === "string" && /^https?:\/\//i.test(raw.logoUrl)
        ? raw.logoUrl
        : undefined;
    const accentColor =
      typeof raw.accentColor === "string" &&
      /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(raw.accentColor)
        ? raw.accentColor
        : undefined;

    if (!logoUrl && !accentColor) return undefined;
    return { logoUrl, accentColor };
  }

  /**
   * Send the post-engagement satisfaction survey request to both parties (#617).
   */
  async sendSurveyRequest(
    engagementId: string,
    parties: { userId: string; role: "company" | "recruiter" }[],
  ) {
    const results = [];
    for (const party of parties) {
      const notification = await this.notifyUserById(
        party.userId,
        NotificationType.SURVEY_REQUEST,
        "How did your engagement go?",
        "Your engagement has completed. Share quick feedback to help improve HireSettle.",
        {
          engagementId,
          role: party.role,
          ctaLink: `/engagements/${engagementId}/survey`,
        },
      );
      results.push(notification);
    }
    return results;
  }

  /**
   * Send a recruiter search alert digest with newly matching recruiters (#618).
   */
  async sendRecruiterAlertDigest(
    userId: string,
    alertId: string,
    alertName: string,
    matches: { recruiterId: string; name?: string }[],
  ) {
    if (!matches.length) return undefined;
    return this.notifyUserById(
      userId,
      NotificationType.RECRUITER_ALERT_MATCHES,
      `New recruiters matching "${alertName}"`,
      `${matches.length} new recruiter${matches.length === 1 ? "" : "s"} match your saved search.`,
      {
        alertId,
        matchCount: matches.length,
        matches,
        ctaLink: `/recruiters/alerts/${alertId}`,
      },
    );
  }

  /**
   * Send an API key expiry reminder to the key owner (#619).
   */
  async sendApiKeyExpiryReminder(
    userId: string,
    apiKeyId: string,
    keyName: string,
    expiresAt: Date,
    daysRemaining: number,
  ) {
    return this.notifyUserById(
      userId,
      NotificationType.API_KEY_EXPIRING,
      `API key "${keyName}" expires in ${daysRemaining} day${daysRemaining === 1 ? "" : "s"}`,
      `Your API key "${keyName}" expires on ${expiresAt.toISOString()}. Extend it to avoid interruptions.`,
      {
        apiKeyId,
        keyName,
        expiresAt: expiresAt.toISOString(),
        daysRemaining,
        ctaLink: `/settings/api-keys/${apiKeyId}/extend`,
      },
    );
  }

  async markEmailSent(notificationId: string) {
    await this.prisma.notification.update({
      where: { id: notificationId },
      data: { emailSent: true },
    });
  }

  private async sendEmail(
    to: string,
    subject: string,
    message: string,
    type: NotificationType,
    data?: Record<string, any>,
    locale = "en",
  ) {
    // Pick an emoji for the email subject based on notification type
    const typeEmoji: Partial<Record<NotificationType, string>> = {
      PAYMENT_RELEASED: "💰",
      MILESTONE_UNLOCKED: "🔓",
      PROOF_SUBMITTED: "📄",
      DISPUTE_RAISED: "⚠️",
      DISPUTE_RESOLVED: "⚖️",
      REPLACEMENT_REQUESTED: "🔄",
      RETENTION_WINDOW_APPROACHING: "⏰",
      PLACEMENT_MILESTONE_DUE_SOON: "📅",
      ENGAGEMENT_CANCELLED: "❌",
      ENGAGEMENT_CREATED: "🎉", // Added for completeness
      STELLAR_BALANCE_LOW: "⚠️",
      ENGAGEMENT_COMPLETED: "🏁",
      SURVEY_REQUEST: "📝",
      RECRUITER_ALERT_MATCHES: "🔔",
      API_KEY_EXPIRING: "🔑",
    };

    // Company branding (#620): engagement-related emails may carry a company
    // logo (presigned/CDN URL, never inlined) and an optional accent colour.
    const branding = this.resolveBranding(data);

    const html = this.emailTemplates.render(type.toLowerCase(), locale, {
      subject: `HireSettle — ${subject}`,
      message,
      ctaLink: data?.ctaLink,
      year: new Date().getFullYear(),
      ...(branding ? { branding } : {}),
      // Pass all data properties to the template context
      ...data,
    });

    try {
      await this.transporter.sendMail({
        from: this.config.get("EMAIL_FROM") ?? "noreply@hiresettle.com",
        to,
        subject: `${typeEmoji[type] ?? "📬"} HireSettle — ${subject}`,
        html,
      });
      this.logger.log(`Email sent to ${to}: ${subject}`);
    } catch (error) {
      this.logger.error(`Email failed to ${to}`, error.message);
    }
  }
}
