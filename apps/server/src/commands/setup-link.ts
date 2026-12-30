import dotenv from 'dotenv';

import {
  describeSetupLink,
  renewSetupToken,
} from '@colanode/server/lib/server-setup';
import { setupLinkEnabled } from '@colanode/server/lib/server-setup-state';

const run = async () => {
  dotenv.config({ quiet: true });
  const token = await renewSetupToken();
  if (token) {
    process.stdout.write(describeSetupLink(token));
    return;
  }
  process.stderr.write(
    setupLinkEnabled()
      ? 'This server is already set up. There is no link to show.\n'
      : 'The setup link is turned off on this server.\n'
  );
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
