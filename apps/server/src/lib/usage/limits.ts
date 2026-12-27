import type { UsageLimit } from '@colanode/core';
import { config } from '@colanode/server/lib/config';

export const checkLevel = (usedPercent: number): UsageLimit['level'] => {
  const { warnPercent, criticalPercent } = config.usage;
  if (usedPercent >= criticalPercent) return 'critical';
  return usedPercent >= warnPercent ? 'warning' : 'ok';
};

export const checkLimit = <Id extends string>(
  id: Id,
  usedBytes: number,
  limitBytes: number
): Omit<UsageLimit, 'id'> & { id: Id } => {
  const usedPercent = (usedBytes / limitBytes) * 100;
  return {
    id,
    usedBytes,
    limitBytes,
    usedPercent,
    level: checkLevel(usedPercent),
  };
};
