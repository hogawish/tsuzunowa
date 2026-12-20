import { decodeState, encodeState } from '@colanode/crdt';

import type { BodyMutation } from './checkpoint';

/**
 * A plan says what the export contains. Where it is going is a separate
 * question, answered at apply time.
 *
 * Two things in a plan used to carry the destination. The root node's parent
 * is one, and it is only a field in a row. The other is the page-to-page
 * links, which live inside the document bodies: a link's href is
 * '/<workspace>/<node>', and that string is encoded into a Yjs update long
 * before anything is sent. Rebuilding those updates for a new destination
 * means planning the whole archive again, which is an hour's work on the real
 * export, so instead a plan writes a placeholder workspace and apply binds it.
 *
 * Both placeholders look like a real identifier, so nothing downstream has to
 * treat them specially, and the workspace one is the same 28 bytes that a
 * generated identifier takes, so a bound update is the same size as one
 * planned for a named workspace.
 */
export const PLACEHOLDER_WORKSPACE_ID = 'importplaceholderworkspacewc';
export const PLACEHOLDER_PARENT_ID = 'importplaceholderparentpagepg';

/** ULID plus a two-character type, which `generateId` always produces. */
const ID_LENGTH = 28;

const MARKER = Buffer.from('/' + PLACEHOLDER_WORKSPACE_ID + '/', 'utf8');

/** '/' + workspace + '/' + node, as a planned href always measures. */
const HREF_LENGTH = MARKER.length + ID_LENGTH;

export function plannedHref(nodeId: string) {
  return '/' + PLACEHOLDER_WORKSPACE_ID + '/' + nodeId;
}

function isIdByte(code: number) {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x61 && code <= 0x7a);
}

/** lib0 writes a length as seven bits a byte, low group first. */
function varUint(value: number) {
  const bytes: number[] = [];
  let rest = value;
  while (rest > 0x7f) {
    bytes.push(0x80 | (rest & 0x7f));
    rest >>>= 7;
  }
  bytes.push(rest);
  return Buffer.from(bytes);
}

/**
 * Every placeholder href in one encoded update.
 *
 * Yjs stores a string as its length and then its UTF-8 bytes, with no offsets
 * anywhere else that would have to agree, so a href can be found by its bytes
 * and rewritten in place. A planned href is always 58 bytes, which is a
 * single-byte length, and only an identifier may follow the marker: a byte
 * sequence that fails either test is somebody's text and is left alone.
 */
function placeholders(bytes: Buffer) {
  const found: { start: number; end: number; node: string }[] = [];
  let at = bytes.indexOf(MARKER);
  while (at !== -1) {
    const end = at + HREF_LENGTH;
    let node: string | undefined;
    if (at > 0 && bytes[at - 1] === HREF_LENGTH && end <= bytes.length) {
      node = bytes.toString('utf8', at + MARKER.length, end);
      for (let index = at + MARKER.length; index < end; index++)
        if (!isIdByte(bytes[index]!)) node = undefined;
    }
    if (node === undefined) {
      at = bytes.indexOf(MARKER, at + 1);
      continue;
    }
    found.push({ start: at - 1, end, node });
    at = bytes.indexOf(MARKER, end);
  }
  return found;
}

/**
 * Point every placeholder href in one encoded update at a workspace.
 *
 * The update is returned unchanged when it holds no placeholder, which is
 * every update of a plan drawn before plans became portable and most updates
 * of one drawn since.
 */
export function bindUpdate(state: Uint8Array, workspaceId: string) {
  const bytes = Buffer.from(state.buffer, state.byteOffset, state.byteLength);
  const found = placeholders(bytes);
  if (!found.length) return state;
  const pieces: Buffer[] = [];
  let read = 0;
  for (const link of found) {
    const href = '/' + workspaceId + '/' + link.node;
    pieces.push(
      bytes.subarray(read, link.start),
      varUint(Buffer.byteLength(href, 'utf8')),
      Buffer.from(href, 'utf8')
    );
    read = link.end;
  }
  pieces.push(bytes.subarray(read));
  return new Uint8Array(Buffer.concat(pieces));
}

/** The same, for an update as the checkpoint stores it. */
export function bindBodyMutation(
  mutation: BodyMutation,
  workspaceId: string
): BodyMutation {
  const planned = decodeState(mutation.data.data);
  const bound = bindUpdate(planned, workspaceId);
  if (bound === planned) return mutation;
  return {
    ...mutation,
    data: { ...mutation.data, data: encodeState(bound) },
  };
}

/** The destination parent a planned node belongs under. */
export function bindParentId(plannedParentId: string, parentId: string) {
  return plannedParentId === PLACEHOLDER_PARENT_ID ? parentId : plannedParentId;
}
