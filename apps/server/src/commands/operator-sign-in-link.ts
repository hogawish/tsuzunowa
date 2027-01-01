import dotenv from 'dotenv';

import { webOrigin } from '@colanode/server/lib/sign-in-provider/address';
import {
  createOperatorLink,
  LINK_MINUTES,
} from '@colanode/server/lib/sign-in-provider/operator-link';

const USAGE = `Usage:
  operator-sign-in-link --email <address>  Create a link that signs this server operator in once.
`;

const refusals = {
  'not-connected':
    'No sign-in provider is connected. Sign in as usual, or reset the password.',
  'not-found': 'No active account has this email address.',
  'not-operator': 'This account is not a server operator.',
};

const run = async () => {
  dotenv.config({ quiet: true });
  const [option, address, ...rest] = process.argv.slice(2);
  if (option !== '--email' || !address || rest.length > 0) {
    process.stderr.write(USAGE);
    process.exitCode = 1;
    return;
  }
  const result = await createOperatorLink(address);
  if (typeof result === 'string') {
    process.stderr.write(`${refusals[result]}\n`);
    process.exitCode = 1;
    return;
  }
  // Browsers keep the part after "#" to themselves.
  process.stdout.write(
    `Open this link within ${LINK_MINUTES} minutes. It works once, and the session ends after an hour:\n\n  ${webOrigin()}/auth/operator#token=${result.token}\n\n`
  );
};

run()
  .catch((error: unknown) => {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`
    );
    process.exitCode = 1;
  })
  .finally(() => process.exit());
