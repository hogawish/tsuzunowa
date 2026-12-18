import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { discoverPathPrefix } from '../notion-bulk/transfer';
import {
  INVITE_ROLES,
  parseInviteCsv,
  type InviteRole,
  type InviteRow,
} from './csv';
import {
  addMembers,
  findOrCreateGroup,
  grant,
  GROUP_ROLES,
  type GroupRole,
  type Workspace,
} from './groups';

// How many to put in one request. The server applies them one at a time, so
// this only decides how much a single failure costs.
const CHUNK = 20;

type InvitedUser = { id: string; email: string; role: string };
type InviteError = { email: string; error: string };

const usage = [
  'Usage: node --env-file=<credentials> --import tsx scripts/invite/cli.ts \\',
  '         <workspaceId> <csv> [--execute]',
  '         [--space <id> --group <name> [--space-role viewer|editor]]',
].join('\n');

const [workspaceId, csvPath, ...rest] = process.argv.slice(2);

const options = new Map<string, string>();
let execute = false;
for (let index = 0; index < rest.length; index++) {
  const flag = rest[index]!;
  if (flag === '--execute') {
    execute = true;
    continue;
  }
  assert(flag.startsWith('--'), 'Unexpected argument: ' + flag);
  const value = rest[++index];
  assert(value !== undefined, flag + ' needs a value.');
  options.set(flag, value);
}

const spaceId = options.get('--space');
const groupName = options.get('--group');
const spaceRole = (options.get('--space-role') ?? 'viewer') as GroupRole;
const origin = process.env.TSUZUNOWA_API_URL ?? 'http://localhost:3000';

async function main() {
  assert(workspaceId && csvPath, usage);
  for (const flag of options.keys())
    assert(
      ['--space', '--group', '--space-role'].includes(flag),
      'Unknown option: ' + flag
    );
  assert(
    GROUP_ROLES.includes(spaceRole),
    '--space-role must be one of: ' + GROUP_ROLES.join(', ')
  );
  // A grant needs a group to hang on, so that it can be taken back in one move.
  assert(
    !spaceId === !groupName,
    '--space and --group go together: name the group the grant belongs to.'
  );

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
  if (spaceId)
    console.log(
      '\naccess    group "' +
        groupName +
        '" would be given ' +
        spaceRole +
        ' on ' +
        spaceId +
        '\n          — everyone above would then see what is in it.'
    );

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
  const summary: Record<string, unknown> = {
    asked: rows.length,
    returned: invited.length,
    roles,
    failed,
  };

  if (spaceId && groupName) {
    const workspace: Workspace = { url, token: session.token!, workspaceId };
    const { group, groupId, made } = await findOrCreateGroup(
      workspace,
      groupName,
      'Invited from ' + csvPath
    );
    const already = new Set(group?.members.map((member) => member.userId));
    const missing = invited
      .map((user) => user.id)
      .filter((id) => !already.has(id));
    console.log(
      '\ngroup "' +
        groupName +
        '" ' +
        (made ? 'created' : 'already existed') +
        ', adding ' +
        missing.length +
        ' of ' +
        invited.length
    );
    const members = await addMembers(workspace, groupId, missing, (done, all) => {
      if (done % 20 === 0 || done === all)
        console.log('  members ' + done + '/' + all);
    });
    await grant(workspace, groupId, spaceId, spaceRole);
    console.log('granted ' + spaceRole + ' on ' + spaceId);
    summary.group = {
      name: groupName,
      id: groupId,
      created: made,
      alreadyMembers: already.size,
      added: members.added,
      failed: members.failed,
      grant: { target: spaceId, role: spaceRole },
    };
    failed.push(
      ...members.failed.map((row) => ({ email: row.userId, error: row.error }))
    );
  }

  console.log('\n' + JSON.stringify(summary, null, 2));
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
