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
