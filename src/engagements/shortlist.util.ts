export type ShortlistActorRole = 'COMPANY' | 'RECRUITER' | 'ARBITER' | 'ADMIN' | string;

export function canAccessShortlist(role: ShortlistActorRole | undefined | null): boolean {
  // Shortlists are shared with company members and never visible to recruiters.
  return role === 'COMPANY' || role === 'ADMIN';
}

export function assertCanAccessShortlist(role: ShortlistActorRole | undefined | null): void {
  if (!canAccessShortlist(role)) {
    const err: any = new Error('Forbidden');
    err.statusCode = 403;
    err.response = { statusCode: 403, message: 'Shortlists are only visible to company members' };
    throw err;
  }
}
