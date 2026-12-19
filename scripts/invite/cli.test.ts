import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Only synthetic data, ephemeral loopback API and a child with explicit dummy
// credentials. No user credentials or running development services are used.
async function fixture() {
  const calls: { path: string; method: string; body: any }[] = [];
  const groups: { id: string; name: string; members: { userId: string }[] }[] =
    [];
  const users = new Map<string, any>();
  let role = 'admin',
    status = 1,
    kind = 'team',
    denyTarget = false;
  let failInvite = false,
    failMember = false,
    failGrant = false,
    badReply = false;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    const path = req.url!;
    calls.push({ path, method: req.method!, body });
    res.setHeader('content-type', 'application/json');
    const send = (value: unknown, code = 200) => {
      res.statusCode = code;
      res.end(JSON.stringify(value));
    };
    if (path === '/config')
      return send({ name: 'test', avatar: '', version: 'test', sha: 'test' });
    if (path === '/client/v1/auth/email/login')
      return send({ type: 'success', token: 'dummy' });
    assert.equal(req.headers.authorization, 'Bearer dummy');
    if (path === '/client/v1/workspaces/ws/')
      return send({ id: 'ws', kind, status, user: { role } });
    if (path.endsWith('/groups/')) return send({ groups });
    if (path.endsWith('/groups/targets/space'))
      return denyTarget
        ? send({}, 404)
        : send({ groups, grants: [{ groupId: 'unrelated', role: 'editor' }] });
    if (path.endsWith('/users/')) {
      if (failInvite) return send({}, 500);
      const returned = body.users.map((u: any) => {
        if (!users.has(u.email))
          users.set(u.email, { ...u, id: 'u' + users.size });
        return users.get(u.email);
      });
      return send({
        users: badReply
          ? [{ id: 'outsider', email: 'outside@example.test' }]
          : returned,
        errors: [],
      });
    }
    if (path.endsWith('/groups/manage')) {
      if (body.action === 'create') {
        groups.push({ id: 'new', name: body.name, members: [] });
        return send({ groupId: 'new' });
      }
      assert.equal(body.groupId, 'new');
      if (body.action === 'member.add') {
        if (failMember) return send({}, 500);
        const members = groups.at(-1)!.members;
        assert(!members.some((m) => m.userId === body.targetUserId));
        members.push({ userId: body.targetUserId });
      }
      if (body.action === 'grant.set' && failGrant) return send({}, 500);
      return send({ groupId: 'new' });
    }
    send({}, 404);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const dir = await mkdtemp(join(tmpdir(), 'invite-test-'));
  async function run(csv: string, args: string[] = []) {
    const path = join(dir, 'people.csv');
    await writeFile(path, csv);
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        fileURLToPath(new URL('./cli.ts', import.meta.url)),
        'ws',
        path,
        ...args,
      ],
      {
        env: {
          ...process.env,
          TSUZUNOWA_API_URL: 'http://127.0.0.1:' + address.port,
          TSUZUNOWA_MIGRATION_EMAIL: 'operator@example.test',
          TSUZUNOWA_MIGRATION_PASSWORD: 'dummy',
          TSUZUNOWA_MIGRATION_TOKEN: '',
        },
      }
    );
    let output = '';
    child.stdout.on('data', (data) => (output += data));
    child.stderr.on('data', (data) => (output += data));
    const code = await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', resolve);
    });
    return { code, output };
  }
  return {
    calls,
    groups,
    users,
    run,
    configure: (o: any) => {
      role = o.role ?? role;
      status = o.status ?? status;
      kind = o.kind ?? kind;
      denyTarget = o.denyTarget ?? denyTarget;
      failInvite = o.failInvite ?? failInvite;
      failMember = o.failMember ?? failMember;
      failGrant = o.failGrant ?? failGrant;
      badReply = o.badReply ?? badReply;
    },
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    },
  };
}
const csv =
  'email,role,note\nalice@example.test,guest,"First line\nbob@example.test,admin,inside the note"\n';
const grouped = [
  '--execute',
  '--space',
  'space',
  '--group',
  'Batch',
  '--space-role',
  'editor',
];

test('local dry run and fatal CSV errors never contact the API', async () => {
  const f = await fixture();
  try {
    const dry = await f.run(csv, grouped.slice(1));
    assert.equal(dry.code, 0, dry.output);
    assert.match(dry.output, /no authentication/);
    for (const invalid of [
      'email,role\na@example.test,guest\nb@example.test,"admin',
      'email,email,role\na@example.test,b@example.test,admin',
      'email,role\na@example.test,guest,extra',
    ]) {
      assert.equal((await f.run(invalid, grouped)).code, 2);
    }
    assert.equal(f.calls.length, 0);
  } finally {
    await f.close();
  }
});

test('preflight precedes invitations; new group contains only confirmed CSV recipients; rerun refuses without writes', async () => {
  const f = await fixture();
  try {
    const result = await f.run(csv, grouped);
    assert.equal(result.code, 0, result.output);
    assert.deepEqual([...f.users.keys()], ['alice@example.test']);
    const writes = f.calls.filter(
      (c) => c.method === 'POST' && !c.path.includes('/auth/')
    );
    assert.deepEqual(
      writes.map((c) => c.body.action ?? 'invite'),
      ['create', 'invite', 'member.add', 'grant.set']
    );
    const invite = f.calls.findIndex((c) => c.path.endsWith('/users/'));
    assert(
      f.calls.findIndex((c) => c.path.endsWith('/groups/targets/space')) <
        invite
    );
    assert.deepEqual(writes[1]!.body.users, [
      { email: 'alice@example.test', role: 'guest' },
    ]);
    const count = writes.length;
    assert.equal((await f.run(csv, grouped)).code, 2);
    assert.equal(
      f.calls.filter((c) => c.method === 'POST' && !c.path.includes('/auth/'))
        .length,
      count
    );
  } finally {
    await f.close();
  }
});

for (const configuration of [
  { role: 'guest' },
  { status: 3 },
  { kind: 'personal' },
  { denyTarget: true },
]) {
  test(
    'preflight failure makes no domain writes: ' +
      JSON.stringify(configuration),
    async () => {
      const f = await fixture();
      try {
        f.configure(configuration);
        const result = await f.run(csv, grouped);
        assert.equal(result.code, 2, result.output);
        assert(
          !f.calls.some(
            (c) => c.method === 'POST' && !c.path.includes('/auth/')
          )
        );
      } finally {
        await f.close();
      }
    }
  );
}

test('one or multiple same-name existing groups with other members/grants are never reused', async () => {
  const f = await fixture();
  try {
    for (let n = 1; n <= 2; n++) {
      f.groups.push({
        id: 'existing' + n,
        name: 'Batch',
        members: [{ userId: 'outsider' }],
      });
      const result = await f.run(csv, grouped);
      assert.equal(result.code, 2, result.output);
    }
    assert(
      !f.calls.some((c) => c.method === 'POST' && !c.path.includes('/auth/'))
    );
  } finally {
    await f.close();
  }
});

for (const configuration of [
  { failInvite: true },
  { failMember: true },
  { failGrant: true },
  { badReply: true },
]) {
  test(
    'partial failures are reported and rerun cannot duplicate the group or invitations: ' +
      JSON.stringify(configuration),
    async () => {
      const f = await fixture();
      try {
        f.configure(configuration);
        const result = await f.run(csv, grouped);
        assert.notEqual(result.code, 0, result.output);
        assert.match(result.output, /unknown|failed|partial/);
        const before = f.calls.filter(
          (c) => c.method === 'POST' && !c.path.includes('/auth/')
        ).length;
        assert.equal((await f.run(csv, grouped)).code, 2);
        assert.equal(
          f.calls.filter(
            (c) => c.method === 'POST' && !c.path.includes('/auth/')
          ).length,
          before
        );
      } finally {
        await f.close();
      }
    }
  );
}

test('invitation-only rerun preserves existing membership and role', async () => {
  const f = await fixture();
  try {
    assert.equal(
      (await f.run('email,role\na@example.test,guest', ['--execute'])).code,
      0
    );
    assert.equal(
      (await f.run('email,role\na@example.test,admin', ['--execute'])).code,
      0
    );
    assert.equal(f.users.size, 1);
    assert.equal(f.users.get('a@example.test').role, 'guest');
  } finally {
    await f.close();
  }
});
