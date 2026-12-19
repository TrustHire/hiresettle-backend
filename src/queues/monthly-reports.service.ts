import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../common/prisma/prisma.service';
import { DistributedLockService } from '../common/lock/distributed-lock.service';
import { EmailService } from '../email/email.service';
import { EmailTemplateName } from '../email/email-template.enum';

export type MonthlyReportFormat = 'csv' | 'pdf' | 'both';

export interface CompanyMonthlyReportSettings {
  enabled: boolean;
  format: MonthlyReportFormat;
  timezone: string;
}

export interface MonthlyReportSummary {
  companyId: string;
  companyName: string;
  periodLabel: string;
  timezone: string;
  periodStart: Date;
  periodEnd: Date;
  engagementsOpened: number;
  engagementsClosed: number;
  amountsReleased: string;
  pendingDisputes: number;
}

const DEFAULT_SETTINGS: CompanyMonthlyReportSettings = {
  enabled: true,
  format: 'both',
  timezone: 'UTC',
};

const MONTHLY_REPORT_LOCK_KEY = 'cron:monthly-company-reports';
const MONTHLY_REPORT_LOCK_TTL_MS = 10 * 60 * 1000;

/**
 * Issue #545: Builds and emails scheduled monthly CSV/PDF reports for company owners.
 */
@Injectable()
export class MonthlyReportsService {
  private readonly logger = new Logger(MonthlyReportsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly lockService: DistributedLockService,
    private readonly emailService: EmailService,
  ) {}

  async runScheduledMonthlyReports(referenceDate = new Date()): Promise<{ processed: number; skipped: number }> {
    const result = await this.lockService.withLock(
      MONTHLY_REPORT_LOCK_KEY,
      MONTHLY_REPORT_LOCK_TTL_MS,
      async () => this.generateAndSendAll(referenceDate),
    );

    if (!result) {
      this.logger.log('Monthly reports job skipped: lock already held by another instance.');
      return { processed: 0, skipped: 1 };
    }

    return result;
  }

  async generateAndSendAll(referenceDate = new Date()): Promise<{ processed: number; skipped: number }> {
    const db = this.prisma as any;
    const companies: any[] = db.company?.findMany
      ? await db.company.findMany({
          include: {
            members: {
              where: { role: { in: ['OWNER', 'BILLING'] } },
              include: { user: { select: { email: true } } },
            },
          },
        })
      : [];

    let processed = 0;
    let skipped = 0;

    for (const company of companies) {
      const settings = this.resolveSettings(company);
      if (!settings.enabled) {
        skipped++;
        continue;
      }

      const recipients = this.extractRecipients(company);
      if (recipients.length === 0) {
        skipped++;
        continue;
      }

      const summary = await this.buildCompanySummary(company, settings.timezone, referenceDate);
      const attachments = this.buildAttachments(summary, settings.format);

      for (const to of recipients) {
        try {
          await this.emailService.sendEmail({
            to,
            subject: `Monthly Report — ${company.name} (${summary.periodLabel})`,
            template: EmailTemplateName.WELCOME,
            context: {
              organizationName: company.name,
              firstName: 'Owner',
              ...summary,
            },
            unsubscribeCategory: 'monthly-reports',
            attachments,
          });
        } catch (err) {
          this.logger.error(
            `Failed sending monthly report for company ${company.id} to ${to}: ${(err as Error).message}`,
          );
        }
      }

      processed++;
    }

    this.logger.log(`Monthly reports complete: processed=${processed}, skipped=${skipped}`);
    return { processed, skipped };
  }

  resolveSettings(company: any): CompanyMonthlyReportSettings {
    const raw = company?.settings?.monthlyReport ?? company?.monthlyReportSettings ?? {};
    const format: MonthlyReportFormat =
      raw.format === 'csv' || raw.format === 'pdf' || raw.format === 'both'
        ? raw.format
        : DEFAULT_SETTINGS.format;

    return {
      enabled: typeof raw.enabled === 'boolean' ? raw.enabled : DEFAULT_SETTINGS.enabled,
      format,
      timezone: typeof raw.timezone === 'string' && raw.timezone.trim()
        ? raw.timezone.trim()
        : company?.timezone || DEFAULT_SETTINGS.timezone,
    };
  }

  getPreviousMonthWindow(timezone: string, referenceDate = new Date()): {
    periodStart: Date;
    periodEnd: Date;
    periodLabel: string;
  } {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
    });
    const parts = formatter.formatToParts(referenceDate);
    const year = Number(parts.find((p) => p.type === 'year')?.value ?? referenceDate.getUTCFullYear());
    const month = Number(parts.find((p) => p.type === 'month')?.value ?? referenceDate.getUTCMonth() + 1);

    const prevMonthYear = month === 1 ? year - 1 : year;
    const prevMonth = month === 1 ? 12 : month - 1;

    const periodStart = new Date(Date.UTC(prevMonthYear, prevMonth - 1, 1, 0, 0, 0, 0));
    const periodEnd = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0));
    const periodLabel = `${prevMonthYear}-${String(prevMonth).padStart(2, '0')}`;

    return { periodStart, periodEnd, periodLabel };
  }

  async buildCompanySummary(
    company: any,
    timezone: string,
    referenceDate = new Date(),
  ): Promise<MonthlyReportSummary> {
    const { periodStart, periodEnd, periodLabel } = this.getPreviousMonthWindow(timezone, referenceDate);
    const db = this.prisma as any;

    const engagementsOpened = db.engagement?.count
      ? await db.engagement.count({
          where: { companyId: company.id, createdAt: { gte: periodStart, lt: periodEnd } },
        })
      : 0;

    const engagementsClosed = db.engagement?.count
      ? await db.engagement.count({
          where: {
            companyId: company.id,
            status: 'COMPLETED',
            updatedAt: { gte: periodStart, lt: periodEnd },
          },
        })
      : 0;

    let amountsReleased = '0.00';
    if (db.milestone?.aggregate) {
      const agg = await db.milestone.aggregate({
        _sum: { amount: true },
        where: {
          engagement: { companyId: company.id },
          status: 'RELEASED',
          updatedAt: { gte: periodStart, lt: periodEnd },
        },
      });
      amountsReleased = String(agg?._sum?.amount ?? '0.00');
    }

    const pendingDisputes = db.dispute?.count
      ? await db.dispute.count({
          where: {
            engagement: { companyId: company.id },
            status: { in: ['OPEN', 'PENDING', 'IN_REVIEW'] },
          },
        })
      : 0;

    return {
      companyId: company.id,
      companyName: company.name ?? company.id,
      periodLabel,
      timezone,
      periodStart,
      periodEnd,
      engagementsOpened,
      engagementsClosed,
      amountsReleased,
      pendingDisputes,
    };
  }

  buildCsv(summary: MonthlyReportSummary): string {
    const headers = [
      'company_id',
      'company_name',
      'period',
      'timezone',
      'engagements_opened',
      'engagements_closed',
      'amounts_released',
      'pending_disputes',
    ];
    const values = [
      summary.companyId,
      summary.companyName,
      summary.periodLabel,
      summary.timezone,
      summary.engagementsOpened,
      summary.engagementsClosed,
      summary.amountsReleased,
      summary.pendingDisputes,
    ].map((v) => `"${String(v).replace(/"/g, '""')}"`);

    return `${headers.join(',')}\n${values.join(',')}\n`;
  }

  buildPdf(summary: MonthlyReportSummary): Buffer {
    const escapePdf = (text: string) => text.replace(/([()\\])/g, '\\$1');
    const lines = [
      `HireSettle Monthly Report`,
      `Company: ${summary.companyName}`,
      `Period: ${summary.periodLabel} (${summary.timezone})`,
      `Engagements Opened: ${summary.engagementsOpened}`,
      `Engagements Closed: ${summary.engagementsClosed}`,
      `Amounts Released: ${summary.amountsReleased}`,
      `Pending Disputes: ${summary.pendingDisputes}`,
    ];
    const textCommands = lines
      .map((line, i) => `1 0 0 1 50 ${750 - i * 24} Tm (${escapePdf(line)}) Tj`)
      .join('\n');
    const stream = `BT\n/F1 12 Tf\n${textCommands}\nET`;
    const pdf = [
      '%PDF-1.4',
      '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
      '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
      '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj',
      `4 0 obj << /Length ${Buffer.byteLength(stream, 'utf8')} >> stream\n${stream}\nendstream endobj`,
      '5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj',
      'trailer << /Root 1 0 R >>',
      '%%EOF',
    ].join('\n');
    return Buffer.from(pdf, 'utf8');
  }

  private buildAttachments(summary: MonthlyReportSummary, format: MonthlyReportFormat) {
    const baseName = `monthly-report-${summary.companyId}-${summary.periodLabel}`;
    const attachments: Array<{ filename: string; content: string | Buffer; contentType: string }> = [];

    if (format === 'csv' || format === 'both') {
      attachments.push({
        filename: `${baseName}.csv`,
        content: this.buildCsv(summary),
        contentType: 'text/csv',
      });
    }
    if (format === 'pdf' || format === 'both') {
      attachments.push({
        filename: `${baseName}.pdf`,
        content: this.buildPdf(summary),
        contentType: 'application/pdf',
      });
    }

    return attachments;
  }

  private extractRecipients(company: any): string[] {
    const emails = new Set<string>();
    if (company?.billingEmail) {
      emails.add(String(company.billingEmail).trim().toLowerCase());
    }
    for (const member of company?.members ?? []) {
      const email = member?.user?.email ?? member?.email;
      if (email) emails.add(String(email).trim().toLowerCase());
    }
    return Array.from(emails);
  }
}
