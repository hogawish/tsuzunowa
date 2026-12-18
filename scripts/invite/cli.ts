import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { discoverPathPrefix } from '../notion-bulk/transfer';
import {
  INVITE_ROLES,
  parseInviteCsv,
  type InviteRole,
  type InviteRow,
} from './csv';

// How many to put in one request. The server applies them one at a time, so
// this only decides how much a single failure costs.
const CHUNK = 20;

type InvitedUser = { id: string; email: string; role: string };
type InviteError = { email: string; error: string };

const usage =
  'Usage: node --env-file=<credentials> --import tsx scripts/invite/cli.ts <workspaceId> <csv> [--execute]';

const [workspaceId, csvPath, ...flags] = process.argv.slice(2);
const execute = flags.includes('--execute');
const origin = process.env.TSUZUNOWA_API_URL ?? 'http://localhost:3000';

async function main() {
  assert(workspaceId && csvPath, usage);
  for (const flag of flags)
    assert.equal(flag, '--execute', 'Unknown option: ' + flag);

  const { rows, rejected } = parseInviteCsv(readFileSync(csvPath, 'utf8'));

  const tally = (pick: (row: InviteRow) => string) => {
    const counts: Record<string, number> = {};
    for (const row of rows) counts[pick(row)] = (counts[pick(row)] ?? 0) + 1;
    return counts;
  };

  console.log('csv       ' + csvPath);
  console.log('workspace ' + workspaceId);
  console.log('server    ' + origin);
  console.log('accepted  ' + rows.length);
  console.log('by role  ', tally((row) => row.role));
  console.log('by domain', tally((row) => row.email.split('@')[1]!));

  if (rejected.length) {
    console.log('\nrejected (' + rejected.length + '), and not invited:');
    for (const row of rejected)
      console.log(
        '  line ' + row.line + '  ' + (row.email || '(blank)') + '  ' + row.why
      );
  }

  // Nothing above this point has touched the server. Stop here unless the
  // person has read the summary and asked for it.
  if (!execute) {
    console.log('\nDry run: nothing was changed. Add --execute to invite.');
    return rejected.length ? 1 : 0;
  }
  assert(rows.length, 'There is nobody to invite.');

  const prefix = await discoverPathPrefix(origin);
  const url = (path: string) => {
    const target = new URL(prefix + path, origin);
    assert.equal(target.origin, origin, 'Unexpected API origin');
    return target;
  };

  const email = process.env.TSUZUNOWA_MIGRATION_EMAIL;
  const password = process.env.TSUZUNOWA_MIGRATION_PASSWORD;
  assert(
    email && password,
    'Set TSUZUNOWA_MIGRATION_EMAIL and TSUZUNOWA_MIGRATION_PASSWORD in the environment.'
  );
  const login = await fetch(url('/client/v1/auth/email/login'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
    redirect: 'error',
  });
  const session = (await login.json()) as { type?: string; token?: string };
  assert(
    login.ok && session.type === 'success' && session.token,
    'Tsuzunowa did not accept the login.'
  );

  const invited: InvitedUser[] = [];
  const failed: InviteError[] = [];
  for (let start = 0; start < rows.length; start += CHUNK) {
    const chunk = rows.slice(start, start + CHUNK);
    // The CSV line numbers, so a failure points at the file.
    const span = 'rows ' + (start + 2) + '-' + (start + chunk.length + 1);
    const response = await fetch(
      url('/client/v1/workspaces/' + workspaceId + '/users/'),
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer ' + session.token,
        },
        body: JSON.stringify({
          users: chunk.map(({ email, role }) => ({ email, role })),
        }),
        redirect: 'error',
      }
    );
    const body = (await response.json().catch(() => ({}))) as {
      users?: InvitedUser[];
      errors?: InviteError[];
      code?: string;
    };
    if (!response.ok) {
      const error = body.code ?? 'HTTP ' + response.status;
      for (const row of chunk) failed.push({ email: row.email, error });
      console.log(span + '  failed  ' + error);
      continue;
    }
    invited.push(...(body.users ?? []));
    failed.push(...(body.errors ?? []));
    console.log(
      span +
        '  ok ' +
        (body.users ?? []).length +
        '  errors ' +
        (body.errors ?? []).length
    );
  }

  const roles: Record<string, number> = {};
  for (const user of invited) roles[user.role] = (roles[user.role] ?? 0) + 1;
  console.log(
    '\n' +
      JSON.stringify(
        { asked: rows.length, returned: invited.length, roles, failed },
        null,
        2
      )
  );
  return failed.length ? 1 : 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    console.error('\nRoles: ' + INVITE_ROLES.join(', '));
    process.exitCode = 2;
  });

export type { InviteRole };
