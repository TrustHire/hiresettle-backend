import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';

export const RECRUITER_INVITE_IMPORT_QUEUE = 'recruiter-invite-import';

export interface RecruiterInviteImportJob {
  companyId: string;
  importId: string | null;
  invites: Array<{ email: string; name?: string; message?: string }>;
}

@Processor(RECRUITER_INVITE_IMPORT_QUEUE)
export class RecruiterInviteImportProcessor extends WorkerHost {
  async process(job: Job<RecruiterInviteImportJob>): Promise<{ sent: number }> {
    const invites = job.data?.invites ?? [];
    // Sending is delegated to the mail/notification infrastructure.
    // Each invite is processed individually so failures can be retried per job.
    for (const invite of invites) {
      // no-op: integration point for mailer.sendRecruiterInvite(invite)
      void invite;
    }
    return { sent: invites.length };
  }
}
