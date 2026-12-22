import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import ky from 'ky';
import { ApiHeader } from '@colanode/core';

import { seedAccounts, sendMutations } from './api';
import { NodeGenerator } from './node-generator';
import type { FakerAccount } from './types';

const api = ky.create({
  prefixUrl: 'http://localhost:3000/client/v1',
  headers: {
    [ApiHeader.ClientType]: 'seed',
    [ApiHeader.ClientPlatform]: 'seed',
    [ApiHeader.ClientVersion]: '0.0.1',
  },
});

const seed = async () => {
  const directory = path.dirname(fileURLToPath(import.meta.url));
  const accounts: FakerAccount[] = JSON.parse(
    fs.readFileSync(path.join(directory, 'accounts.json'), 'utf8')
  );
  const { users, workspaceId } = await seedAccounts(
    api,
    accounts,
    path.join(directory, 'avatars')
  );
  console.log('Generating nodes in', workspaceId);
  new NodeGenerator(workspaceId, users).generate();
  for (const user of users) {
    await sendMutations(api, user, workspaceId);
  }
  console.log('Done');
};

await seed();
