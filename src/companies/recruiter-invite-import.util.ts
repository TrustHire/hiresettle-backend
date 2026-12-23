import { createHash } from 'crypto';

export interface RecruiterInviteCsvRow {
  email: string;
  name: string;
  message?: string;
}

export interface InviteRowResult {
  row: number;
  email: string;
  status: 'queued' | 'skipped' | 'invalid';
  reason?: string;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const MAX_IMPORT_BYTES = 1024 * 1024;
export const MAX_IMPORT_ROWS = 1000;

export function hashInviteFile(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

export function parseRecruiterInviteCsv(content: string): { rows: RecruiterInviteCsvRow[]; errors: InviteRowResult[] } {
  const lines = content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length === 0) return { rows: [], errors: [] };

  const header = splitCsvLine(lines[0]).map((h) => h.trim().toLowerCase());
  const emailIdx = header.indexOf('email');
  const nameIdx = header.indexOf('name');
  const messageIdx = header.indexOf('message');
  if (emailIdx === -1 || nameIdx === -1) {
    throw new Error('CSV must include email and name headers');
  }

  const rows: RecruiterInviteCsvRow[] = [];
  const errors: InviteRowResult[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = splitCsvLine(lines[i]);
    const email = (cols[emailIdx] ?? '').trim().toLowerCase();
    const name = (cols[nameIdx] ?? '').trim();
    const message = messageIdx >= 0 ? (cols[messageIdx] ?? '').trim() : undefined;
    const rowNum = i + 1;

    if (!email || !EMAIL_RE.test(email)) {
      errors.push({ row: rowNum, email, status: 'invalid', reason: 'Invalid email' });
      continue;
    }
    if (!name) {
      errors.push({ row: rowNum, email, status: 'invalid', reason: 'Name is required' });
      continue;
    }
    rows.push({ email, name, message: message || undefined });
  }
  return { rows, errors };
}

function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

export function buildInviteImportReport(args: {
  rows: RecruiterInviteCsvRow[];
  parseErrors: InviteRowResult[];
  existingInvitedEmails: Set<string>;
  connectedEmails: Set<string>;
  suppressedEmails: Set<string>;
}): InviteRowResult[] {
  const seen = new Set<string>();
  const results: InviteRowResult[] = [...args.parseErrors];
  args.rows.forEach((row, idx) => {
    const rowNum = idx + 2; // approximate; parse errors already carry real rows
    if (seen.has(row.email)) {
      results.push({ row: rowNum, email: row.email, status: 'skipped', reason: 'Duplicate row in file' });
      return;
    }
    seen.add(row.email);
    if (args.suppressedEmails.has(row.email)) {
      results.push({ row: rowNum, email: row.email, status: 'skipped', reason: 'Email is on suppression list' });
      return;
    }
    if (args.connectedEmails.has(row.email)) {
      results.push({ row: rowNum, email: row.email, status: 'skipped', reason: 'Recruiter already connected' });
      return;
    }
    if (args.existingInvitedEmails.has(row.email)) {
      results.push({ row: rowNum, email: row.email, status: 'skipped', reason: 'Recruiter already invited' });
      return;
    }
    results.push({ row: rowNum, email: row.email, status: 'queued' });
  });
  return results;
}
