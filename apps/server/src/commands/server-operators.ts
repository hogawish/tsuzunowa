import dotenv from 'dotenv';

import { addServerOperatorByEmail } from '@colanode/server/lib/server-operator-changes';

const USAGE = `Usage:
  server-operators add <address>  Make the account with this email address a server operator.
`;

const outcomes = {
  added: 'is a server operator now.',
  already: 'is already a server operator.',
  'not-found': 'has no account here. Register it first.',
  ambiguous: 'belongs to more than one account.',
  'not-active':
    'cannot sign in: the account is suspended, or is not verified or approved yet.',
  denied: 'was refused.',
};

const run = async () => {
  dotenv.config({ quiet: true });
  const [command, address, ...rest] = process.argv.slice(2);
  if (command !== 'add' || !address || rest.length > 0) {
    process.stderr.write(USAGE);
    process.exitCode = 1;
    return;
  }
  const result = await addServerOperatorByEmail(address);
  const line = `${address} ${outcomes[result]}\n`;
  if (result === 'added' || result === 'already') {
    process.stdout.write(line);
    return;
  }
  process.stderr.write(line);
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
