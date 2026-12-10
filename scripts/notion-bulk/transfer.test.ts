import assert from 'node:assert/strict';
import test from 'node:test';

import { withClient } from './transfer';

const target = {
  apiUrl: 'http://127.0.0.1:9876',
  workspaceId: 'workspaceid',
  userId: 'userid',
  parentId: 'parentid',
};
const config = {
  name: 'Tsuzunowa',
  avatar: '',
  version: 'preview',
  sha: 'fixture',
};

test('config discovery works before login on direct and prefixed servers', async (t) => {
  const env = process.env;
  process.env = {
    ...env,
    TSUZUNOWA_MIGRATION_EMAIL: 'fixture@example.invalid',
    TSUZUNOWA_MIGRATION_PASSWORD: 'fixture-password',
  };
  delete process.env.TSUZUNOWA_MIGRATION_TOKEN;
  t.after(() => {
    process.env = env;
  });
  for (const [prefix, webFallback] of [
    ['', false],
    ['api', false],
    ['api', true],
  ] as const) {
    await t.test(
      `prefix=${prefix} webFallback=${webFallback}`,
      async (caseTest) => {
        const seen: string[] = [];
        const base = (prefix ? '/' + prefix : '') + '/client/v1';
        const workspace = base + '/workspaces/' + target.workspaceId;
        caseTest.mock.method(
          globalThis,
          'fetch',
          async (input: URL, options: RequestInit) => {
            assert.equal(input.origin, target.apiUrl);
            assert.equal(options.redirect, 'error');
            const path = input.pathname + input.search;
            seen.push(path);
            const auth = new Headers(options.headers).get('authorization');
            if (path.endsWith('/config')) {
              assert.equal(auth, null);
              if (webFallback && path === '/config')
                return new Response('<html></html>', {
                  headers: { 'content-type': 'text/html' },
                });
              return Response.json({ ...config, pathPrefix: prefix || null });
            }
            if (path === base + '/auth/email/login') {
              assert.equal(options.method, 'POST');
              assert.equal(auth, null);
              return Response.json({
                type: 'success',
                token: 'fixture-session',
              });
            }
            assert.equal(auth, 'Bearer fixture-session');
            if (path === workspace + '/')
              return Response.json({
                id: target.workspaceId,
                user: { id: target.userId },
              });
            if (path === workspace + '/page-shares/' + target.parentId)
              return Response.json({ canEdit: true });
            if (
              path ===
              workspace + '/page-shares/' + target.parentId + '/export?offset=5'
            )
              return Response.json({ kind: 'page' });
            assert.equal(path, base + '/auth/logout');
            assert.equal(options.method, 'DELETE');
            return new Response(null, { status: 204 });
          }
        );
        await withClient(target, true, async (client) => {
          assert.equal(
            (await client.snapshot(target.parentId, 5)).kind,
            'page'
          );
        });
        assert.deepEqual(seen, [
          '/config',
          ...(webFallback ? ['/api/config'] : []),
          base + '/auth/email/login',
          workspace + '/',
          workspace + '/page-shares/' + target.parentId,
          workspace + '/page-shares/' + target.parentId + '/export?offset=5',
          base + '/auth/logout',
        ]);
      }
    );
  }
});
