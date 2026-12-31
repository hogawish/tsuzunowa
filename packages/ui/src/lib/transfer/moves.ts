import { sha256 } from 'js-sha256';
import { z } from 'zod/v4';

import { deviceWorkspace } from '@colanode/ui/lib/workspace-names';

/** The library on this computer, on its way here as a whole. */
export type WorkspaceMove = {
  id: string;
  /** The library. An approval holds for every move of the same one. */
  source: string;
  name: string;
  /** Spaces, pages, folders, databases and rows. */
  nodes: number;
  files: number;
  fileBytes: number;
  /**
   * asking: nothing was begun. preparing: the library writes the file.
   * received: it is all here, and has to be opened.
   */
  state: 'asking' | 'preparing' | 'ready' | 'received' | 'cancelled';
  /** Once it is ready. */
  file: { size: number; sha256: string } | null;
};

/** A page of the library on this computer that waits to be moved here. */
export type LibraryMove = {
  id: string;
  name: string;
  size: number;
  sha256: string;
};

/**
 * What the app that opens a server offers a page of that server. A browser
 * does not have it. See docs/tsuzunowa-transfer.md.
 */
export type LibraryMoves = {
  /** Moves to this server that are not over, or still have to be cleaned up. */
  list: () => Promise<LibraryMove[]>;
  /** Calls when there is a new one, until the returned function is called. */
  onArrive: (call: () => void) => () => void;
  readFile: (
    id: string,
    offset: number,
    length: number
  ) => Promise<ArrayBuffer>;
  readProgress: (id: string) => Promise<string | null>;
  writeProgress: (id: string, text: string) => Promise<void>;
  isCancelled: (id: string) => Promise<boolean>;
  finish: (
    id: string,
    received: {
      sha256: string;
      workspaceId: string;
      nodes: Record<string, string>;
    }
  ) => Promise<'received' | 'cancelled'>;
  cancel: (id: string) => Promise<'received' | 'cancelled'>;
  clean: (id: string) => Promise<void>;
  /**
   * Whether pages can be moved to this server. The library asks before it
   * makes a page read-only, and one that waits is given back when they cannot.
   */
  setReceiving: (receiving: boolean, workspaces?: boolean) => Promise<void>;
  /** Missing in an app that only moves pages. */
  listWorkspaces?: () => Promise<WorkspaceMove[]>;
  /** The library makes itself read-only and writes the file. */
  prepare?: (id: string) => Promise<void>;
  /** The workspace is open here, and nothing is left to do. */
  opened?: (id: string) => Promise<void>;
};
export type WorkspaceMoves = LibraryMoves &
  Required<Pick<LibraryMoves, 'listWorkspaces' | 'prepare' | 'opened'>>;

/**
 * What was decided before the first page was written. Going on after a cut-off
 * has to come to the same result, so nothing here is worked out again.
 */
const progressSchema = z.object({
  version: z.literal(1),
  userId: z.string(),
  workspaceId: z.string(),
  parentId: z.string(),
  /** The person here for each person in the file. */
  people: z.record(z.string(), z.string().nullable()),
  /** Uploaded icons, by the id they have in the file. */
  icons: z.record(z.string(), z.string()),
  /** What the pages are in, once they are here. */
  root: z.object({ id: z.string(), name: z.string() }),
  /**
   * Everything the move creates. The library drops the file as soon as a move
   * is cancelled, and what was written has to be found without it.
   */
  ids: z.array(z.string()),
  /** Of the pages and rows after this many, none was begun. */
  begun: z.number().int().nonnegative(),
  /** This many were found on the server as they are in the file. */
  checked: z.number().int().nonnegative().optional(),
});
export type MoveProgress = z.infer<typeof progressSchema>;

/**
 * The same for a whole workspace. It is noted before the server makes the
 * workspace, and so the ids of that come in later.
 */
const workspaceProgressSchema = z.object({
  version: z.literal(1),
  kind: z.literal('workspace'),
  accountId: z.string(),
  requestId: z.string().nullable(),
  workspaceId: z.string().nullable(),
  userId: z.string().nullable(),
  people: z.record(z.string(), z.string().nullable()).nullable(),
  icons: z.record(z.string(), z.string()),
  begun: z.number().int().nonnegative(),
  checked: z.number().int().nonnegative().optional(),
});
export type WorkspaceMoveProgress = z.infer<typeof workspaceProgressSchema>;

export const readMoveProgress = (moves: LibraryMoves, id: string) =>
  readProgress(moves, id, progressSchema);
export const readWorkspaceMoveProgress = (moves: LibraryMoves, id: string) =>
  readProgress(moves, id, workspaceProgressSchema);

const readProgress = async <T>(
  moves: LibraryMoves,
  id: string,
  schema: z.ZodType<T>
): Promise<T | null> => {
  const text = await moves.readProgress(id);
  if (text === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = null;
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success)
    throw new Error(
      'What was noted about this move cannot be read. Update the app, or cancel the move.'
    );
  return parsed.data;
};

const PART_SIZE = 8 * 1024 * 1024;

/** Reads the file of a move, and checks that it is the one the library wrote. */
export const readMoveFile = async (
  moves: LibraryMoves,
  move: Pick<LibraryMove, 'id' | 'size' | 'sha256'>,
  signal?: AbortSignal
): Promise<Uint8Array> => {
  const bytes = new Uint8Array(move.size);
  const hash = sha256.create();
  for (let offset = 0; offset < move.size; ) {
    signal?.throwIfAborted();
    const part = new Uint8Array(
      await moves.readFile(
        move.id,
        offset,
        Math.min(PART_SIZE, move.size - offset)
      )
    );
    if (part.length === 0 || offset + part.length > move.size) break;
    bytes.set(part, offset);
    hash.update(part);
    offset += part.length;
  }
  if (hash.hex() !== move.sha256)
    throw new Error(
      `The file with the pages is not complete. Cancel the move and start it again in the ${deviceWorkspace.inText}.`
    );
  return bytes;
};
