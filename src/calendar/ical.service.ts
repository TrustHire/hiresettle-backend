import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

interface ICalEvent {
  uid: string;
  start: Date;
  end: Date;
  summary: string;
  description?: string;
  location?: string;
}

@Injectable()
export class ICalService {
  constructor(private readonly prisma: PrismaService) {}

  async getFeedForUser(userId: string): Promise<string> {
    const events: ICalEvent[] = [];

    const interviews = await this.prisma.interview.findMany({
      where: {
        status: { not: 'CANCELLED' },
        submission: {
          OR: [
            { candidate: { userId } },
            { engagement: { company: { members: { some: { userId } } } } },
            { engagement: { recruiter: { userId } } },
          ],
        },
      },
      include: {
        submission: {
          include: {
            candidate: true,
            engagement: true,
          },
        },
      },
    });

    for (const interview of interviews) {
      const start = new Date(interview.scheduledAt);
      const end = new Date(start.getTime() + interview.durationMinutes * 60_000);
      events.push({
        uid: `interview-${interview.id}@handsoff`,
        start,
        end,
        summary: `Interview: ${interview.submission.candidate.name ?? 'Candidate'}`,
        description: interview.interviewers?.length
          ? `Interviewers: ${interview.interviewers.join(', ')}`
          : undefined,
        location: interview.location ?? interview.meetingUrl ?? undefined,
      });
    }

    return this.render(events);
  }

  private render(events: ICalEvent[]): string {
    const lines: string[] = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Handsoff//Calendar//EN',
      'CALSCALE:GREGORIAN',
    ];

    for (const event of events) {
      lines.push('BEGIN:VEVENT');
      lines.push(`UID:${event.uid}`);
      lines.push(`DTSTAMP:${this.formatDate(new Date())}`);
      lines.push(`DTSTART:${this.formatDate(event.start)}`);
      lines.push(`DTEND:${this.formatDate(event.end)}`);
      lines.push(`SUMMARY:${this.escape(event.summary)}`);
      if (event.description) {
        lines.push(`DESCRIPTION:${this.escape(event.description)}`);
      }
      if (event.location) {
        lines.push(`LOCATION:${this.escape(event.location)}`);
      }
      lines.push('END:VEVENT');
    }

    lines.push('END:VCALENDAR');
    return lines.join('\r\n');
  }

  private formatDate(date: Date): string {
    return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  }

  private escape(value: string): string {
    return value
      .replace(/\\/g, '\\\\')
      .replace(/;/g, '\\;')
      .replace(/,/g, '\\,')
      .replace(/\n/g, '\\n');
  }
}
