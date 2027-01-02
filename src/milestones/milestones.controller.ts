import { Body, Controller, Delete, Param, Patch, Post } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { MilestonesService } from './milestones.service';

export const MILESTONE_RELEASE_QUEUE = 'milestone-release';
export const MILESTONE_RELEASE_JOB = 'release-milestone';

const MAX_SCHEDULE_DAYS = 90;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

interface ApproveMilestoneDto {
  releaseAt?: string;
}

interface RescheduleReleaseDto {
  releaseAt: string;
}

@Controller('milestones')
export class MilestonesController {
  constructor(
    private readonly milestonesService: MilestonesService,
    @InjectQueue(MILESTONE_RELEASE_QUEUE)
    private readonly releaseQueue: Queue,
  ) {}

  @Post(':id/approve')
  async approve(@Param('id') id: string, @Body() body: ApproveMilestoneDto) {
    const releaseAt = body?.releaseAt ? this.parseReleaseAt(body.releaseAt) : undefined;

    const milestone = await this.milestonesService.approve(id, { releaseAt });

    if (releaseAt) {
      await this.enqueueRelease(id, releaseAt);
    }

    return milestone;
  }

  @Patch(':id/release')
  async reschedule(@Param('id') id: string, @Body() body: RescheduleReleaseDto) {
    const releaseAt = this.parseReleaseAt(body?.releaseAt);

    await this.cancelPendingRelease(id);
    const milestone = await this.milestonesService.scheduleRelease(id, releaseAt);
    await this.enqueueRelease(id, releaseAt);

    return milestone;
  }

  @Delete(':id/release')
  async cancel(@Param('id') id: string) {
    await this.cancelPendingRelease(id);
    return this.milestonesService.cancelScheduledRelease(id);
  }

  private parseReleaseAt(value: string): Date {
    const releaseAt = new Date(value);
    if (Number.isNaN(releaseAt.getTime())) {
      throw new Error('releaseAt must be a valid date');
    }

    const now = Date.now();
    if (releaseAt.getTime() <= now) {
      throw new Error('releaseAt must be in the future');
    }

    if (releaseAt.getTime() > now + MAX_SCHEDULE_DAYS * MS_PER_DAY) {
      throw new Error(`releaseAt must be within ${MAX_SCHEDULE_DAYS} days`);
    }

    return releaseAt;
  }

  private async enqueueRelease(milestoneId: string, releaseAt: Date) {
    const delay = Math.max(0, releaseAt.getTime() - Date.now());

    await this.releaseQueue.add(
      MILESTONE_RELEASE_JOB,
      { milestoneId },
      {
        jobId: `milestone-release:${milestoneId}`,
        delay,
        removeOnComplete: true,
        removeOnFail: false,
      },
    );
  }

  private async cancelPendingRelease(milestoneId: string) {
    const job = await this.releaseQueue.getJob(`milestone-release:${milestoneId}`);
    if (job) {
      await job.remove();
    }
  }
}
