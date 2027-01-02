import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

import { z } from 'zod/v4';

import type { BackupStatus } from '@colanode/core';
import { createLogger } from '@colanode/server/lib/logger';

const logger = createLogger('server:backup-status');

// About three times what the backup writes at most.
const maxBytes = 1024 * 1024;

const count = z.number().int().nonnegative();
const time = count
  .max(8_640_000_000_000)
  .transform((seconds) => new Date(seconds * 1000).toISOString());
const text = z.string().max(300);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}_\d{6}$/);
const common = { finished: time, warnings: z.array(text).max(10) };

/** What hosting/backup/daily.py writes, see write_status there. */
const recordSchema = z.object({
  version: z.literal(1),
  max_age_seconds: count,
  last_success: time.nullable(),
  days: z.array(day).max(10_000).nullable(),
  runs: z
    .array(
      z.discriminatedUnion('result', [
        z.object({
          ...common,
          result: z.literal('success'),
          generation: day,
          attachments: count,
          sent_files: count,
          sent_bytes: count,
          paused_seconds: z.number().nonnegative(),
          seconds: z.number().nonnegative(),
        }),
        z.object({ ...common, result: z.literal('failure'), error: text }),
      ])
    )
    .max(100),
});

const readRecord = async (path: string) => {
  // Does not wait for a pipe, and never reads more than it accepts.
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > maxBytes)
      throw new Error('Not a file of the expected size.');
    const buffer = Buffer.alloc(info.size);
    const { bytesRead } = await file.read(buffer, 0, info.size, 0);
    return recordSchema.parse(
      JSON.parse(buffer.toString('utf8', 0, bytesRead))
    );
  } finally {
    await file.close();
  }
};

const recordPath = () => process.env.TSUZUNOWA_BACKUP_STATUS_FILE || null;

/** Whether this server was told where its backup leaves a record. */
export const isBackupStatusConfigured = () => recordPath() !== null;

/** Null on a server that was not told about a backup. */
export const readBackupStatus = async (): Promise<BackupStatus | null> => {
  const path = recordPath();
  if (!path) return null;
  const now = Date.now();
  const unknown = {
    overdue: true,
    lastSuccessAt: null,
    maxAgeHours: null,
    checkedAt: new Date(now).toISOString(),
    runs: [],
    days: null,
  };
  try {
    const record = await readRecord(path);
    return {
      state: record.runs.length ? 'recorded' : 'none',
      overdue:
        !record.last_success ||
        now - Date.parse(record.last_success) > record.max_age_seconds * 1000,
      lastSuccessAt: record.last_success,
      maxAgeHours: record.max_age_seconds / 3600,
      checkedAt: unknown.checkedAt,
      runs: record.runs.toReversed().map((run) => {
        const done = run.result === 'success' ? run : null;
        return {
          finishedAt: run.finished,
          result: run.result,
          error: run.result === 'failure' ? run.error : null,
          warnings: run.warnings,
          day: done?.generation ?? null,
          attachments: done?.attachments ?? null,
          sentFiles: done?.sent_files ?? null,
          sentBytes: done?.sent_bytes ?? null,
          pausedSeconds: done?.paused_seconds ?? null,
          seconds: done?.seconds ?? null,
        };
      }),
      days: record.days?.toSorted().toReversed() ?? null,
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { ...unknown, state: 'none' };
    logger.warn(
      { code, reason: code ? undefined : (error as Error).name },
      'The record of the backup cannot be read'
    );
    return { ...unknown, state: 'unreadable' };
  }
};
