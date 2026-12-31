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

/**
 * Lies in the folder of a library that is in the trash, and nothing else says
 * so. A library gets there only when all of it is on a server.
 */
export const libraryMovedSchema = z.object({
  format: z.literal(LIBRARY_FORMAT),
  id: z.string(),
  movedAt: z.string(),
  origin: z.string(),
  workspaceId: z.string(),
});

export type LibraryMoved = {
  id: string;
  name: string;
  movedAt: string;
  /** When it is removed for good. */
  expiresAt: string;
  /** Where it is now. */
  origin: string;
  url: string;
};

/**
 * The automatic copies of a library, as this device makes them. It is not kept
 * in the library, so that one restored elsewhere does not write to the folder
 * of another PC.
 */
export const libraryCopiesSchema = z.object({
  isOn: z.boolean(),
  folder: z.string().nullable(),
  /** The files made in that folder, the oldest first. */
  names: z.array(z.string()),
  /** The one being made. It is there after a start when that was cut off. */
  pending: z.string().nullable(),
  copiedAt: z.string().nullable(),
  /** How far the library had come in the last copy. */
  revision: z.string().nullable(),
  failure: z.object({ since: z.string(), message: z.string() }).nullable(),
});

export type LibraryCopies = z.infer<typeof libraryCopiesSchema>;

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
