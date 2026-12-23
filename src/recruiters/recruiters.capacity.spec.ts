import { ConflictException } from '@nestjs/common';
import {
  assertRecruiterInviteCapacity,
  isRecruiterAtCapacity,
} from './recruiters.service';

describe('recruiter capacity limits (#608)', () => {
  it('allows invites when limit is null (unlimited)', () => {
    expect(isRecruiterAtCapacity(10, null)).toBe(false);
    expect(() =>
      assertRecruiterInviteCapacity({
        activeEngagements: 10,
        maxActiveEngagements: null,
      }),
    ).not.toThrow();
  });

  it('allows invites when under the limit', () => {
    expect(isRecruiterAtCapacity(2, 3)).toBe(false);
    expect(() =>
      assertRecruiterInviteCapacity({
        activeEngagements: 2,
        maxActiveEngagements: 3,
      }),
    ).not.toThrow();
  });

  it('blocks new invites at the limit with 409 RECRUITER_AT_CAPACITY', () => {
    expect(isRecruiterAtCapacity(3, 3)).toBe(true);
    try {
      assertRecruiterInviteCapacity({
        activeEngagements: 3,
        maxActiveEngagements: 3,
      });
      fail('expected conflict');
    } catch (e: any) {
      expect(e).toBeInstanceOf(ConflictException);
      expect(e.response?.error).toBe('RECRUITER_AT_CAPACITY');
      expect(e.response?.statusCode).toBe(409);
    }
  });

  it('blocks when over the limit', () => {
    expect(() =>
      assertRecruiterInviteCapacity({
        activeEngagements: 5,
        maxActiveEngagements: 2,
      }),
    ).toThrow(ConflictException);
  });

  it('allows explicit force accept past capacity', () => {
    expect(() =>
      assertRecruiterInviteCapacity({
        activeEngagements: 5,
        maxActiveEngagements: 2,
        force: true,
      }),
    ).not.toThrow();
  });
});
