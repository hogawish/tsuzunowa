import { fastify } from 'fastify';
import {
  serializerCompiler,
  validatorCompiler,
} from 'fastify-type-provider-zod';
import { expect, it } from 'vitest';

import { accountRoutes } from '@colanode/server/api/client/routes/accounts';
import { avatarRoutes } from '@colanode/server/api/client/routes/avatars';
import { workspaceRoutes } from '@colanode/server/api/client/routes/workspaces';

// Whether a session is still good is decided where its token is read. A route
// that is added without that would also skip the rules for signing in.
it('reads the token on every route for people who are signed in', async () => {
  const app = fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  const routes: { method: string; url: string }[] = [];
  app.addHook('onRoute', ({ method, url }) => {
    for (const name of [method].flat())
      if (name !== 'HEAD' && name !== 'OPTIONS')
        routes.push({ method: name, url });
  });
  app.register(accountRoutes, { prefix: '/accounts' });
  app.register(avatarRoutes, { prefix: '/avatars' });
  app.register(workspaceRoutes, { prefix: '/workspaces' });
  await app.ready();

  const open: string[] = [];
  for (const { method, url } of routes) {
    const response = await app.inject({
      method: method as 'GET',
      url: url.replace(/:\w+/g, 'x').replace('*', 'x'),
    });
    if (response.statusCode !== 401) open.push(`${method} ${url}`);
  }
  await app.close();
  expect(routes.length).toBeGreaterThan(100);
  expect(open).toEqual([]);
});
