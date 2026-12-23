import { canAccessShortlist, assertCanAccessShortlist } from './shortlist.util';

describe('recruiter shortlists permissions (#609)', () => {
  it('allows company members and admins', () => {
    expect(canAccessShortlist('COMPANY')).toBe(true);
    expect(canAccessShortlist('ADMIN')).toBe(true);
  });

  it('never allows recruiters', () => {
    expect(canAccessShortlist('RECRUITER')).toBe(false);
    expect(() => assertCanAccessShortlist('RECRUITER')).toThrow();
  });

  it('denies unknown roles', () => {
    expect(canAccessShortlist(undefined)).toBe(false);
    expect(canAccessShortlist('ARBITER')).toBe(false);
  });
});
