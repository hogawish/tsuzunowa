import { z } from 'zod/v4';

const count = z.number().int().nonnegative();

export const backupRunSchema = z.object({
  finishedAt: z.iso.datetime(),
  result: z.enum(['success', 'failure']),
  /** Why it failed, without names of files or anything about the remote. */
  error: z.string().nullable(),
  warnings: z.array(z.string()),
  /** The day this run made. Null, like the numbers below, if it failed. */
  day: z.string().nullable(),
  attachments: count.nullable(),
  sentFiles: count.nullable(),
  sentBytes: count.nullable(),
  pausedSeconds: z.number().nonnegative().nullable(),
  seconds: z.number().nonnegative().nullable(),
});
export type BackupRun = z.infer<typeof backupRunSchema>;

export const backupStatusSchema = z.object({
  /** Unreadable: there is a record, but the server cannot use it. */
  state: z.enum(['recorded', 'none', 'unreadable']),
  /**
   * True unless a complete backup is known to be recent enough, so also
   * without any backup and with an unreadable record.
   */
  overdue: z.boolean(),
  lastSuccessAt: z.iso.datetime().nullable(),
  maxAgeHours: z.number().nonnegative().nullable(),
  checkedAt: z.iso.datetime(),
  /** The newest first. */
  runs: z.array(backupRunSchema),
  /**
   * The days on the remote after the last complete backup, the newest first.
   * Null if they are not known.
   */
  days: z.array(z.string()).nullable(),
});
export type BackupStatus = z.infer<typeof backupStatusSchema>;
