import { sha256 } from 'js-sha256';
import { z } from 'zod/v4';

import { deviceWorkspace } from '@colanode/ui/lib/workspace-names';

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
  setReceiving: (receiving: boolean) => Promise<void>;
};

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
});
export type MoveProgress = z.infer<typeof progressSchema>;

export const readMoveProgress = async (
  moves: LibraryMoves,
  id: string
): Promise<MoveProgress | null> => {
  const text = await moves.readProgress(id);
  if (text === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = null;
  }
  const parsed = progressSchema.safeParse(value);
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
  move: LibraryMove,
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
