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
export function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let field = '';
  let quoted = false;
  for (let index = 0; index < line.length; index++) {
    const character = line[index];
    if (quoted) {
      if (character === '"' && line[index + 1] === '"') {
        field += '"';
        index++;
      } else if (character === '"') {
        quoted = false;
      } else {
        field += character;
      }
    } else if (character === '"') {
      quoted = true;
    } else if (character === ',') {
      fields.push(field);
      field = '';
    } else {
      field += character;
    }
  }
  fields.push(field);
  return fields.map((value) => value.trim());
}

// Deliberately loose: the server validates the address, and a stricter
// pattern here would reject working addresses rather than catch mistakes.
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export function parseInviteCsv(text: string): ParsedInvites {
  // Spreadsheets lead with a byte order mark and end lines with CRLF.
  const lines = text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((line, index) => ({ line, number: index + 1 }))
    .filter((entry) => entry.line.trim() !== '');

  const header = lines[0];
  if (!header) throw new Error('The CSV is empty.');

  const columns = parseCsvLine(header.line).map((name) => name.toLowerCase());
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
    const fields = parseCsvLine(entry.line);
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
