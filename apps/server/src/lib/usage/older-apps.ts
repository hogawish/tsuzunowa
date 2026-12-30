import type { UsageLimit, UsageOverview } from '@colanode/core';
import { config } from '@colanode/server/lib/config';

import { checkLimit } from './limits';
import { readAttachmentDisk } from './storage-use';

/**
 * Apps from before this Tsuzunowa was measured reject an overview without
 * these. They then show use and limits, but no date and no cost estimate.
 */
export const describeForOlderApps = async (
  storage: UsageOverview['storage'],
  chosenLimits: UsageLimit[]
) => {
  const { attachments, external, copyBytes, database } = storage;
  const { warnPercent, criticalPercent } = config.usage;
  const disk = await readAttachmentDisk();
  const limits = [
    ...(disk
      ? [checkLimit('disk', disk.totalBytes - disk.freeBytes, disk.totalBytes)]
      : []),
    ...chosenLimits,
  ];
  return {
    storage: { ...storage, disk },
    attachments: external
      ? {
          serverFiles: attachments.files,
          serverBytes: attachments.bytes,
          movedFiles: external.files,
          movedBytes: external.bytes,
          keptCopyBytes: copyBytes,
        }
      : undefined,
    database,
    warnPercent,
    criticalPercent,
    limits: limits.map((limit) => ({ ...limit, reach: null })),
    activeAccounts: 0,
    recentTraffic: null,
    growth: { week: null, month: null },
    plans: [],
  };
};
