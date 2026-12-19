import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Job, Queue } from 'bullmq';
import { MonthlyReportsService } from './monthly-reports.service';

export const QUEUE_MONTHLY_REPORTS = 'monthly-reports';
export const MONTHLY_REPORTS_JOB_NAME = 'generate-monthly-company-reports';
export const MONTHLY_REPORTS_CRON = '0 6 1 * *'; // 06:00 on the 1st of each month

/**
 * Issue #545: BullMQ repeatable processor for scheduled monthly company reports.
 */
@Injectable()
@Processor(QUEUE_MONTHLY_REPORTS)
export class MonthlyReportsProcessor extends WorkerHost implements OnModuleInit {
  private readonly logger = new Logger(MonthlyReportsProcessor.name);

  constructor(
    @InjectQueue(QUEUE_MONTHLY_REPORTS) private readonly queue: Queue,
    private readonly monthlyReportsService: MonthlyReportsService,
  ) {
    super();
  }

  async onModuleInit(): Promise<void> {
    try {
      await this.queue.add(
        MONTHLY_REPORTS_JOB_NAME,
        {},
        {
          jobId: MONTHLY_REPORTS_JOB_NAME,
          repeat: { pattern: MONTHLY_REPORTS_CRON },
          removeOnComplete: 12,
          removeOnFail: 24,
        },
      );
      this.logger.log(`Registered repeatable job "${MONTHLY_REPORTS_JOB_NAME}" (${MONTHLY_REPORTS_CRON})`);
    } catch (err) {
      this.logger.warn(`Could not register monthly reports repeatable job: ${(err as Error).message}`);
    }
  }

  async process(_job: Job): Promise<{ processed: number; skipped: number }> {
    return this.monthlyReportsService.runScheduledMonthlyReports();
  }
}
