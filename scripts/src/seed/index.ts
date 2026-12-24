import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import ky from 'ky';
import { ApiHeader } from '@colanode/core';

import { seedAccounts, sendMutations } from './api';
import { NodeGenerator } from './node-generator';
import { generateStudio, samples } from './studio';
import type { FakerAccount } from './types';

const api = ky.create({
  prefixUrl: 'http://localhost:3000/client/v1',
  headers: {
    [ApiHeader.ClientType]: 'seed',
    [ApiHeader.ClientPlatform]: 'seed',
    [ApiHeader.ClientVersion]: '0.0.1',
  },
});

const seed = async (name?: string) => {
  const sample = name ? samples[name] : undefined;
  if (name && !sample) {
    throw new Error(
      `No sample "${name}". There are: ${Object.keys(samples).join(', ')}`
    );
  }
  const directory = path.dirname(fileURLToPath(import.meta.url));
  const accounts: FakerAccount[] = sample
    ? sample.people
    : JSON.parse(
        fs.readFileSync(path.join(directory, 'accounts.json'), 'utf8')
      );
  const { users, workspaceId } = await seedAccounts(
    api,
    accounts,
    path.join(directory, 'avatars'),
    sample?.workspace
  );
  console.log('Generating nodes in', workspaceId);
  if (sample) generateStudio(sample, workspaceId, users);
  else new NodeGenerator(workspaceId, users).generate();
  for (const user of users) {
    await sendMutations(api, user, workspaceId);
  }
  console.log('Done');
  if (sample) {
    const [owner] = accounts;
    console.log(`Sign in as ${owner!.email} / ${owner!.password}`);
  }
};

await seed(process.argv[2]);
