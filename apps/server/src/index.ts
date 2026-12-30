import dotenv from 'dotenv';

import { initApp } from '@colanode/server/app';
import { migrate } from '@colanode/server/data/database';
import { initRedis } from '@colanode/server/data/redis';
import { eventBus } from '@colanode/server/lib/event-bus';
import { createLogger } from '@colanode/server/lib/logger';
import { announceSetup } from '@colanode/server/lib/server-setup';
import { warnAboutUnreadableFiles } from '@colanode/server/lib/storage/stored-files';
import { emailService } from '@colanode/server/services/email-service';
import { jobService } from '@colanode/server/services/job-service';
import { resultService } from '@colanode/server/services/result-service';

dotenv.config({
  quiet: true,
});

const init = async () => {
  await migrate();
  await warnAboutUnreadableFiles();
  await initRedis();
  await announceSetup();

  initApp();

  await jobService.initQueue();
  await jobService.initWorker();

  await eventBus.init();
  resultService.start();
  await emailService.init();
};

init().catch((error) => {
  // A failure here used to reject silently and leave a half-started server.
  createLogger('server:index').fatal(error, 'Server failed to start');
  process.exit(1);
});
