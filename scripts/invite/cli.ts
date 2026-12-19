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
  createGroup,
  listGroups,
  preflightGroup,
  grant,
  GROUP_ROLES,
  type GroupRole,
  type Workspace,
} from './groups';

import { normalizeApiOrigin, validateInvitedUserId } from './safety';

// How many to put in one request. The server applies them one at a time, so
// this only decides how much a single failure costs.
const CHUNK = 20;

type InvitedUser = { id: string; email: string; role: string };
type InviteError = { email: string; error: string };

const usage = [
  'Usage: node --env-file=<credentials> --import tsx scripts/invite/cli.ts \\',
  '         <workspaceId> <csv> [--execute] [--allow-insecure-http]',
  '         [--space <id> --group <name> [--space-role viewer|editor]]',
].join('\n');

const [workspaceId, csvPath, ...rest] = process.argv.slice(2);

const options = new Map<string, string>();
let execute = false;
let allowInsecureHttp = false;
for (let index = 0; index < rest.length; index++) {
  const flag = rest[index]!;
  if (flag === '--allow-insecure-http') {
    allowInsecureHttp = true;
    continue;
  }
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

async function main() {
  assert(workspaceId && csvPath, usage);
  const origin = normalizeApiOrigin(
    process.env.TSUZUNOWA_API_URL ?? 'http://localhost:3000',
    allowInsecureHttp
  );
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

  assert(/^[a-zA-Z0-9_-]+$/.test(workspaceId), 'Invalid workspace ID.');
  assert(!spaceId || /^[a-zA-Z0-9_-]+$/.test(spaceId), 'Invalid target ID.');
  assert(
    !groupName ||
      (groupName.trim() === groupName &&
        groupName.length > 0 &&
        groupName.length <= 100),
    'Invalid group name.'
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
  console.log(
    'by role  ',
    tally((row) => row.role)
  );
  console.log(
    'by domain',
    tally((row) => row.email.split('@')[1]!)
  );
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
    console.log(
      '\nLocal dry run only: no authentication, workspace, target, group, grants or permissions checked. Execute performs read-only preflight before invitations. Nothing changed.'
    );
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

  const workspace: Workspace = { url, token: session.token!, workspaceId };
  const infoResponse = await fetch(
    url('/client/v1/workspaces/' + workspaceId + '/'),
    {
      headers: { authorization: 'Bearer ' + session.token },
      redirect: 'error',
    }
  );
  const info = (await infoResponse.json()) as {
    id: string;
    kind?: string;
    status: number;
    user: { role: string };
  };
  assert(
    infoResponse.ok &&
      info.id === workspaceId &&
      info.status === 1 &&
      ['owner', 'admin'].includes(info.user?.role),
    'Active workspace administrator access required.'
  );
  let groupId: string | undefined;
  if (spaceId && groupName) {
    const plan = await preflightGroup(workspace, groupName, spaceId);
    console.log(
      'Verified new-group plan',
      JSON.stringify({
        ...plan,
        role: spaceRole,
        recipients: rows.map((row) => row.email),
      })
    );
  }

  const invited: InvitedUser[] = [];
  const seenUserIds = new Set<string>();
  const failed: InviteError[] = [];
  for (let start = 0; start < rows.length; start += CHUNK) {
    const chunk = rows.slice(start, start + CHUNK);
    const span =
      'accepted records ' + (start + 1) + '-' + (start + chunk.length);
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
      assert(
        response.status < 500,
        error +
          ': invitation outcome unknown; stopping before group assignment.'
      );
      for (const row of chunk) failed.push({ email: row.email, error });
      console.log(span + '  failed  ' + error);
      continue;
    }
    assert(
      Array.isArray(body.users) && Array.isArray(body.errors),
      'Invitation outcome unknown: malformed response; inspect server before retrying.'
    );
    const requested = new Set(chunk.map((row) => row.email));
    const returned = new Set<string>();
    for (const user of body.users) {
      assert(
        requested.has(user.email) &&
          !returned.has(user.email) &&
          typeof user.id === 'string',
        'Unexpected invitation response; stopping before group assignment.'
      );
      validateInvitedUserId(user.id, seenUserIds);
      returned.add(user.email);
    }
    for (const error of body.errors) {
      assert(
        requested.has(error.email) && !returned.has(error.email),
        'Unexpected invitation error response.'
      );
      returned.add(error.email);
    }
    assert(
      returned.size === requested.size,
      'Invitation outcome incomplete; inspect server before retrying.'
    );
    invited.push(...body.users);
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
    assert(invited.length, 'No confirmed invitees; no group or grant created.');
    const rechecked = await preflightGroup(workspace, groupName, spaceId);
    groupId = await createGroup(workspace, groupName);
    assert(
      !rechecked.existingGroupIds.includes(groupId),
      'Expected a fresh group ID; stopping before membership changes.'
    );
    console.log(
      'Created group ID ' +
        groupId +
        '. On interruption inspect this ID; reruns refuse an existing name.'
    );
    const already = new Set<string>();
    const missing = invited
      .map((user) => user.id)
      .filter((id) => !already.has(id));
    console.log(
      '\ngroup "' +
        groupName +
        '" ' +
        'created' +
        ', adding ' +
        missing.length +
        ' of ' +
        invited.length
    );
    const members = await addMembers(
      workspace,
      groupId,
      missing,
      (done, all) => {
        if (done % 20 === 0 || done === all)
          console.log('  members ' + done + '/' + all);
      }
    );
    const actual = (await listGroups(workspace)).filter(
      (group) => group.id === groupId
    );
    const expected = new Set(missing);
    const actualIds = new Set(
      actual[0]?.members.map((member) => member.userId)
    );
    const verified =
      members.failed.length === 0 &&
      actual.length === 1 &&
      actual[0]!.name === groupName &&
      actualIds.size === expected.size &&
      [...actualIds].every((id) => expected.has(id));
    if (!verified) {
      console.error(
        JSON.stringify({
          groupId,
          grant: 'withheld',
          reason:
            'Membership read-back mismatch or unconfirmed membership writes',
          expectedUserIds: [...expected],
          actualUserIds: [...actualIds],
          failures: members.failed,
        })
      );
      return 1;
    }
    await grant(workspace, groupId, spaceId, spaceRole);
    console.log('granted ' + spaceRole + ' on ' + spaceId);
    summary.group = {
      name: groupName,
      id: groupId,
      created: true,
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
    console.error(
      'Execution may be partial if an API write was attempted. Transport failures have an unknown outcome; inspect server/group ID before retrying.'
    );
    console.error('\nRoles: ' + INVITE_ROLES.join(', '));
    process.exitCode = 2;
  });

export type { InviteRole };
