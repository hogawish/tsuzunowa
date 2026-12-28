import { z } from 'zod/v4';

import { type BrowserStoragePolicy } from '@colanode/core';

const MB = 1024 * 1024;

export type TextStorageLimits = {
  bytes: number;
  /** Only the standard also counts pages. A chosen amount is an amount. */
  pages: number | null;
};

export type FileStorageLimits = {
  /** Whether attachments stay on this device after they were viewed. */
  keep: boolean;
  /** Null is no limit on the total. */
  bytes: number | null;
  days: number;
};

/** What each workspace may keep on this device. */
export type StorageLimits = {
  text: TextStorageLimits;
  files: FileStorageLimits;
};

export const STANDARD_STORAGE_LIMITS: StorageLimits = {
  text: { bytes: 32 * MB, pages: 128 },
  files: { keep: true, bytes: null, days: 7 },
};

/**
 * What a person chose on this device, per server: the server decides what may
 * be chosen. Kept as chosen, so a maximum that is lowered and raised again
 * brings the choice back.
 */
export const STORAGE_CHOICE_NAMESPACE = 'storage';

const amount = z.number().int().nonnegative().optional().catch(undefined);
const storageChoiceSchema = z.object({
  textBytes: amount,
  /** Zero is not to keep attachments. */
  fileBytes: amount,
});
export type StorageChoice = z.infer<typeof storageChoiceSchema>;

export const parseStorageChoice = (value: unknown): StorageChoice =>
  storageChoiceSchema.safeParse(value).data ?? {};

const within = (bytes: number, max: number | null) =>
  max === null ? bytes : Math.min(bytes, max);

/** A server without a policy cannot say what is allowed, so nothing changes. */
export const resolveStorageLimits = (
  policy: BrowserStoragePolicy | undefined,
  choice: StorageChoice
): StorageLimits => {
  if (!policy) return STANDARD_STORAGE_LIMITS;
  const { text, files } = policy;
  const standard = STANDARD_STORAGE_LIMITS;
  const textBytes = choice.textBytes || text.default;
  const fileBytes = choice.fileBytes ?? files.default;
  return {
    text: textBytes
      ? { bytes: within(textBytes, text.max), pages: null }
      : {
          bytes: within(standard.text.bytes, text.max),
          pages: standard.text.pages,
        },
    files: {
      keep: files.keep && fileBytes !== 0,
      bytes: fileBytes === null ? files.max : within(fileBytes, files.max),
      days: files.days ?? standard.files.days,
    },
  };
};
