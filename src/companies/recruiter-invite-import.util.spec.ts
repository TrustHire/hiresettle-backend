import {
  buildInviteImportReport,
  hashInviteFile,
  MAX_IMPORT_BYTES,
  MAX_IMPORT_ROWS,
  parseRecruiterInviteCsv,
} from './recruiter-invite-import.util';

describe('bulk recruiter invite CSV import (#610)', () => {
  it('validates headers and rows', () => {
    expect(() => parseRecruiterInviteCsv('foo,bar\n1,2')).toThrow(
      'CSV must include email and name headers',
    );
    const { rows, errors } = parseRecruiterInviteCsv(
      'email,name,message\nbad,Jane,hi\njane@example.com,Jane Doe,Hello\n',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].email).toBe('jane@example.com');
    expect(errors).toHaveLength(1);
    expect(errors[0].status).toBe('invalid');
  });

  it('skips duplicates, already invited, connected, and suppressed emails', () => {
    const { rows } = parseRecruiterInviteCsv(
      'email,name\nnew@example.com,New\ninvited@example.com,Invited\nconnected@example.com,Conn\nsuppressed@example.com,Supp\nnew@example.com,New Again\n',
    );
    const report = buildInviteImportReport({
      rows,
      parseErrors: [],
      existingInvitedEmails: new Set(['invited@example.com']),
      connectedEmails: new Set(['connected@example.com']),
      suppressedEmails: new Set(['suppressed@example.com']),
    });

    expect(report.find((r) => r.email === 'new@example.com' && r.status === 'queued')).toBeTruthy();
    expect(report.find((r) => r.email === 'invited@example.com')?.reason).toMatch(/already invited/i);
    expect(report.find((r) => r.email === 'connected@example.com')?.reason).toMatch(/already connected/i);
    expect(report.find((r) => r.email === 'suppressed@example.com')?.reason).toMatch(/suppression/i);
    expect(report.filter((r) => r.email === 'new@example.com' && r.status === 'skipped')).toHaveLength(1);
  });

  it('enforces size/row limits and stable file hash', () => {
    expect(MAX_IMPORT_BYTES).toBe(1024 * 1024);
    expect(MAX_IMPORT_ROWS).toBe(1000);
    expect(hashInviteFile('a')).toBe(hashInviteFile('a'));
    expect(hashInviteFile('a')).not.toBe(hashInviteFile('b'));
  });
});
