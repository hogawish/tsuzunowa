import { z } from 'zod/v4';

/** The version of the folder and manifest. The database has its own. */
export const LIBRARY_FORMAT = 1;

/**
 * A library is a workspace that lives on this device only. No server holds a
 * second copy of it, so its files are never treated as a cache.
 */
export const libraryManifestSchema = z.object({
  format: z.literal(LIBRARY_FORMAT),
  id: z.string().regex(/^[a-z0-9]+$/),
  name: z.string().min(1),
  userId: z.string(),
  accountId: z.string(),
  createdAt: z.string(),
  /** When the library was last written to a file, and how far it had come. */
  exportedAt: z.string().nullable(),
  exportedRevision: z.string().nullable(),
});

export type LibraryManifest = z.infer<typeof libraryManifestSchema>;

export type LibraryErrorCode =
  | 'already_exists'
  | 'damaged'
  | 'in_use'
  | 'invalid_archive'
  | 'no_space'
  | 'not_found'
  | 'too_new'
  | 'upgrade_failed';

export class LibraryError extends Error {
  constructor(
    public readonly code: LibraryErrorCode,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'LibraryError';
  }
}
