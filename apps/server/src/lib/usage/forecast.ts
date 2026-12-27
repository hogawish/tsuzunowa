import type { UsageLimit } from '@colanode/core';

const dayMs = 86_400_000;
const farthestDays = 3650;

/** Average change in bytes a day. */
export type UsageGrowth = {
  attachmentBytesPerDay: number;
  /** The growth of what stays on the server. */
  serverAttachmentBytesPerDay: number;
  databaseBytesPerDay: number;
};

export type DailySample = {
  at: Date;
  attachmentBytes: number;
  /** The part of the attachments that is in an external storage. */
  movedBytes: number;
  contentBytes: number;
};

/**
 * Average daily growth within the window. Content counts stored rows only, so
 * it is scaled to the size of the database that holds them, indexes included.
 */
export const measureGrowth = (
  samples: DailySample[],
  windowDays: number,
  databaseBytes: number
): UsageGrowth | null => {
  const last = samples.at(-1);
  if (!last) return null;
  const first = samples.find(
    (sample) => sample.at.getTime() >= last.at.getTime() - windowDays * dayMs
  )!;
  const days = (last.at.getTime() - first.at.getTime()) / dayMs;
  if (days < 2) return null;
  const attachments = last.attachmentBytes - first.attachmentBytes;
  const scale =
    last.contentBytes > 0 ? Math.max(1, databaseBytes / last.contentBytes) : 1;
  return {
    attachmentBytesPerDay: attachments / days,
    serverAttachmentBytesPerDay:
      (attachments - (last.movedBytes - first.movedBytes)) / days,
    databaseBytesPerDay:
      ((last.contentBytes - first.contentBytes) / days) * scale,
  };
};

export const checkLimit = (
  input: Pick<UsageLimit, 'id' | 'usedBytes' | 'limitBytes'>,
  /** Growth in bytes a day, measured over different windows. */
  rates: number[],
  thresholds: { warnPercent: number; criticalPercent: number },
  now: Date
): UsageLimit => {
  const usedPercent =
    input.limitBytes > 0 ? (input.usedBytes / input.limitBytes) * 100 : 100;
  const reachAt = (rate: number) => {
    if (rate <= 0) return null;
    const days = Math.max(0, input.limitBytes - input.usedBytes) / rate;
    return days > farthestDays
      ? null
      : new Date(now.getTime() + days * dayMs).toISOString();
  };
  return {
    ...input,
    usedPercent,
    level:
      usedPercent >= thresholds.criticalPercent
        ? 'critical'
        : usedPercent >= thresholds.warnPercent
          ? 'warning'
          : 'ok',
    reach: rates.length
      ? {
          earliest: reachAt(Math.max(...rates)),
          latest: reachAt(Math.min(...rates)),
        }
      : null,
  };
};
