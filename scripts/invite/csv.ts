import type { WorkspaceRole } from '@colanode/core';

// The roles somebody can be invited with. 'none' is a workspace role, but it
// means "no longer a member", so it is not something to invite anybody as.
export const INVITE_ROLES = [
  'owner',
  'admin',
  'collaborator',
  'guest',
] as const satisfies readonly WorkspaceRole[];

export type InviteRole = (typeof INVITE_ROLES)[number];

export type InviteRow = {
  email: string;
  role: InviteRole;
  // Free text for whoever reads the file. The API never sees it.
  note: string;
};

export type RejectedRow = {
  // The line number in the file, so the person can go and fix it.
  line: number;
  email: string;
  note: string;
  why: string;
};

export type ParsedInvites = {
  rows: InviteRow[];
  rejected: RejectedRow[];
};

// Spreadsheets quote a field that contains a comma and double a quote inside
// one, so splitting on commas loses rows. This reads a line the way they
// write it.
function parseRecords(line: string): { fields: string[]; number: number }[] {
  const records: { fields: string[]; number: number }[] = [];
  const fields: string[] = [];
  let field = '';
  let quoted = false;
  let closed = false;
  let number = 1;
  let physicalLine = 1;
  const finish = () => {
    fields.push(field.trim());
    if (fields.some(Boolean)) records.push({ fields: [...fields], number });
    fields.length = 0;
    field = '';
    closed = false;
  };
  for (let index = 0; index < line.length; index++) {
    const character = line[index];
    if (quoted) {
      if (character === '"' && line[index + 1] === '"') {
        field += '"';
        index++;
      } else if (character === '"') {
        quoted = false;
        closed = true;
      } else {
        field += character;
        if (
          character === '\n' ||
          (character === '\r' && line[index + 1] !== '\n')
        )
          physicalLine++;
      }
    } else if (character === '"' && !field && !closed) {
      quoted = true;
    } else if (character === ',') {
      fields.push(field.trim());
      field = '';
      closed = false;
    } else if (character === '\r' || character === '\n') {
      finish();
      if (character === '\r' && line[index + 1] === '\n') index++;
      number = ++physicalLine;
    } else {
      if (closed || character === '"')
        throw new Error('Malformed CSV quoting on line ' + physicalLine);
      field += character;
    }
  }
  if (quoted) throw new Error('Unclosed CSV quote on line ' + number);
  if (field || fields.length || closed) finish();
  return records;
}

export function parseCsvLine(line: string): string[] {
  const records = parseRecords(line);
  if (records.length > 1) throw new Error('Expected one CSV record.');
  return records[0]?.fields ?? [''];
}

// Deliberately loose: the server validates the address, and a stricter
// pattern here would reject working addresses rather than catch mistakes.
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export function parseInviteCsv(text: string): ParsedInvites {
  // Spreadsheets lead with a byte order mark and end lines with CRLF.
  const lines = parseRecords(text.replace(/^\uFEFF/, ''));

  const header = lines[0];
  if (!header) throw new Error('The CSV is empty.');

  const columns = header.fields.map((name) => name.toLowerCase());
  if (columns.some((name) => !name) || new Set(columns).size !== columns.length)
    throw new Error('CSV headers must be nonempty and unique.');
  const emailAt = columns.indexOf('email');
  const roleAt = columns.indexOf('role');
  const noteAt = columns.indexOf('note');
  if (emailAt === -1 || roleAt === -1)
    throw new Error('The CSV needs an "email" column and a "role" column.');

  const rows: InviteRow[] = [];
  const rejected: RejectedRow[] = [];
  // Which line first claimed an address, so a duplicate can name the other one.
  const seen = new Map<string, number>();

  for (const entry of lines.slice(1)) {
    const fields = entry.fields;
    if (fields.length !== columns.length)
      throw new Error('CSV column count mismatch on line ' + entry.number);
    const email = (fields[emailAt] ?? '').toLowerCase();
    const role = (fields[roleAt] ?? '').toLowerCase();
    const note = noteAt === -1 ? '' : (fields[noteAt] ?? '');
    const reject = (why: string) =>
      rejected.push({ line: entry.number, email, note, why });

    if (!EMAIL.test(email)) {
      reject(email ? 'not an email address' : 'no email address');
      continue;
    }
    if (!INVITE_ROLES.includes(role as InviteRole)) {
      reject('unknown role: ' + (role || '(blank)'));
      continue;
    }
    const earlier = seen.get(email);
    if (earlier !== undefined) {
      reject('already on line ' + earlier);
      continue;
    }
    seen.set(email, entry.number);
    rows.push({ email, role: role as InviteRole, note });
  }

  return { rows, rejected };
}
