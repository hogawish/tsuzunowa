import { readFile } from 'node:fs/promises';

import dotenv from 'dotenv';

import { AccountStatus } from '@colanode/core';
import { database, migrate } from '@colanode/server/data/database';
import { initRedis, redis } from '@colanode/server/data/redis';
import {
  retiredAccountIds,
  suspendAccount,
} from '@colanode/server/lib/account-suspension';
import { runAsActor } from '@colanode/server/lib/change-actor';
import { config } from '@colanode/server/lib/config';
import { eventBus } from '@colanode/server/lib/event-bus';

const USAGE = `Usage:
  account-suspensions export          Print the address of every suspended account.
  account-suspensions apply <file|->  Suspend every account in the list, one address per line.
`;

const print = (line: string) => process.stdout.write(`${line}\n`);

const readList = async (path: string) => {
  let text = '';
  if (path === '-') {
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) text += chunk;
  } else {
    text = await readFile(path, 'utf8');
  }
  const lines = text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((line) => line.trim().toLowerCase())
    .filter((line) => line !== '' && !line.startsWith('#'));
  return [...new Set(lines)];
};

const exportList = async () => {
  const accounts = await database
    .selectFrom('accounts')
    .select('email')
    .where('status', '=', AccountStatus.Suspended)
    .where('id', 'not in', retiredAccountIds(database))
    .orderBy('email')
    .execute();
  for (const { email } of accounts) print(email);
};

const applyList = async (path: string) => {
  const emails = await readList(path);
  if (emails.length === 0) throw new Error('The list is empty.');
  // A restored database can be older than this version of the server.
  await migrate();
  // In a cluster, running servers hear about closed sessions through Redis.
  const clustered = config.mode !== 'standalone';
  if (clustered) await initRedis();

  let missed = 0;
  for (const email of emails) {
    const accounts = await database
      .selectFrom('accounts')
      .select('id')
      .where((eb) => eb(eb.fn<string>('lower', ['email']), '=', email))
      .execute();
    if (accounts.length === 0) {
      missed++;
      print(`not found: ${email}`);
    }
    for (const account of accounts) {
      const result = await runAsActor(
        { type: 'server', source: 'account-suspensions' },
        () =>
          suspendAccount({
            accountId: account.id,
            actorId: null,
            // Whoever suspended them first has already been told.
            confirmOnlyOwner: true,
          })
      );
      if (result.type === 'success') {
        print(
          `${result.alreadySuspended ? 'already suspended' : 'suspended'}: ${email}`
        );
      } else {
        missed++;
        print(`not suspended (${result.type}): ${email}`);
      }
    }
  }
  if (clustered) {
    if (!(await eventBus.flush(10_000)))
      print(
        'The running servers could not be told. Restart them to end the open sessions.'
      );
    if (redis.isOpen) redis.destroy();
  }
  print(`${emails.length - missed} of ${emails.length} are suspended.`);
  if (missed > 0) process.exitCode = 2;
};

const run = async () => {
  dotenv.config({ quiet: true });
  const [command, path, ...rest] = process.argv.slice(2);
  if (command === 'export' && path === undefined) return exportList();
  if (command === 'apply' && path !== undefined && rest.length === 0)
    return applyList(path);
  process.stderr.write(USAGE);
  process.exitCode = 1;
};

run()
  .catch((error: unknown) => {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`
    );
    process.exitCode = 1;
  })
  .finally(() => process.exit());
