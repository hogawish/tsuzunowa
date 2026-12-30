import assert from 'node:assert/strict';

// A new server. Without SETUP_LINK, anyone registers and starts working. With it,
// only that link creates the first account, once.
const base = process.env.WEB_SMOKE_URL || 'http://127.0.0.1:19400';

const tokenOf = (url) => new URLSearchParams(url.hash.slice(1)).get('token');
const post = async (path, body, token) => {
  const response = await fetch(base + '/client/v1' + path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'colanode-client-type': 'web',
      'colanode-client-platform': 'smoke',
      'colanode-client-version': 'smoke',
      ...(token && { Authorization: 'Bearer ' + token }),
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
};
const awaiting = async () =>
  (await (await fetch(base + '/config')).json()).awaitingSetup;
const person = (name) => ({
  name,
  email: name.toLowerCase() + '@example.com',
  password: 'Synthetic-password-1!',
});

if (!process.env.SETUP_LINK) {
  assert.equal(await awaiting(), undefined);
  const { status, body } = await post('/auth/email/register', person('Anyone'));
  assert.equal(status, 200);
  assert.equal(body.type, 'success');
  const workspace = await post('/workspaces', { name: 'Trial' }, body.token);
  assert.equal(workspace.status, 200);
  console.log(JSON.stringify({ setup: 'open', register: 200, workspace: 200 }));
  process.exit();
}

const link = new URL(process.env.SETUP_LINK);
const replaced = new URL(process.env.REPLACED_SETUP_LINK);
assert.equal(link.origin, 'http://localhost:19400');
assert.equal(link.pathname, '/setup');
assert.equal((await fetch(base + '/setup')).status, 200);
assert.equal(await awaiting(), true);
const early = await post('/auth/email/register', person('Early'));
assert.equal(early.status, 400);
assert.equal(early.body.code, 'server_awaiting_setup');
const old = await post('/auth/setup', {
  ...person('Old'),
  token: tokenOf(replaced),
});
assert.equal(old.body.code, 'setup_link_invalid');

// Two people with the link at the same moment.
const both = await Promise.all(
  ['First', 'Second'].map((name) =>
    post('/auth/setup', { ...person(name), token: tokenOf(link) })
  )
);
assert.deepEqual(both.map((result) => result.status).sort(), [200, 400]);
const operator = both.find((result) => result.status === 200).body;
assert.equal(await awaiting(), undefined);

// The server is open now, and only the first account administers it.
const member = await post('/auth/email/register', person('Member'));
assert.equal(member.status, 200);
const usage = async (token) =>
  (
    await fetch(base + '/client/v1/accounts/server-administration/usage', {
      headers: { Authorization: 'Bearer ' + token },
    })
  ).status;
assert.equal(await usage(operator.token), 200);
assert.equal(await usage(member.body.token), 403);
console.log(JSON.stringify({ setup: 'once', operator: 200, member: 403 }));
