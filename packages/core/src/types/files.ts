import { z } from 'zod/v4';

export const fileSubtypeSchema = z.enum([
  'image',
  'video',
  'audio',
  'pdf',
  'other',
]);

export type FileSubtype = z.infer<typeof fileSubtypeSchema>;

/**
 * What an app reads a file for. It says so itself. `copy` puts the file in
 * another place, `copy-in-space` stays in the space it is in.
 */
export const fileReadPurposeSchema = z.enum([
  'view',
  'save',
  'export',
  'copy',
  'copy-in-space',
]);

export type FileReadPurpose = z.infer<typeof fileReadPurposeSchema>;

/** Who may download attachments in a space, among those who can see them. */
export const spaceDownloadsSchema = z.enum(['everyone', 'editors', 'admins']);

export type SpaceDownloads = z.infer<typeof spaceDownloadsSchema>;

export const spaceDownloadsInputSchema = z.object({
  downloads: spaceDownloadsSchema,
});

const downloadPeopleSchema = z.object({
  total: z.number(),
  /** Those among them who are only given pages of the space. */
  throughPages: z.number(),
});

/** For administrators of the space. People are counted for each choice. */
export const spaceDownloadsSettingsSchema = z.object({
  downloads: spaceDownloadsSchema,
  people: z.object({
    everyone: downloadPeopleSchema,
    editors: downloadPeopleSchema,
    admins: downloadPeopleSchema,
  }),
});

export type SpaceDownloadsSettings = z.infer<
  typeof spaceDownloadsSettingsSchema
>;

/** The spaces of a workspace that do not let everyone download. */
export const spaceDownloadLimitsOutputSchema = z.object({
  spaces: z.array(
    z.object({ spaceId: z.string(), downloads: spaceDownloadsSchema })
  ),
});

export type SpaceDownloadLimitsOutput = z.infer<
  typeof spaceDownloadLimitsOutputSchema
>;

export const fileDownloadPermissionOutputSchema = z.object({
  canDownload: z.boolean(),
});

export enum FileStatus {
  Pending = 0,
  Ready = 1,
  Error = 2,
}

export const FILE_UPLOAD_PART_SIZE = 20 * 1024 * 1024; // 20MB
