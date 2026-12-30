import * as Y from 'yjs';

type Container = 'map' | 'array' | 'text';

const make = {
  map: () => new Y.Map(),
  array: () => new Y.Array(),
  text: () => new Y.Text(),
};

export const isContainer = (value: unknown, kind: Container) =>
  kind === 'map'
    ? value instanceof Y.Map
    : kind === 'array'
      ? value instanceof Y.Array
      : value instanceof Y.Text;

/**
 * A 64-bit FNV-1a hash folded to 52 bits, above the 32-bit ids that Yjs gives
 * to devices and below what a number holds exactly.
 */
const toClientId = (text: string) => {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(text))
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  return 2 ** 32 + Number((hash ^ (hash >> 52n)) & 0xfffffffffffffn);
};

const place = (item: Y.Item | null | undefined) =>
  item ? [item.lastId.client, item.lastId.clock] : null;

/**
 * Puts an empty container under a key, in the same way on every device.
 *
 * Yjs keeps one value for a key. When two devices each make a container before
 * they hear of each other, one goes, with all that was written in it. Here the
 * id of the container follows from its place, so both make the same one, which
 * Yjs takes in once.
 *
 * One id must never stand for two different things. It is made of all that
 * decides what is stored: the kind, what holds it, the key and what was there
 * before. What goes into the container is written under the id of the device.
 * So this must not change, and nothing else may be written here.
 */
export const makeContainer = (
  doc: Y.Doc,
  parent: Y.Map<unknown>,
  key: string,
  kind: Container
) => {
  const own = doc.clientID;
  const id = toClientId(
    JSON.stringify([
      kind,
      place(parent._item),
      key,
      place(parent._map.get(key)),
    ])
  );
  // Never taken, unless two places come to the same number.
  if (Y.getState(doc.store, id) === 0) doc.clientID = id;
  try {
    parent.set(key, make[kind]());
  } finally {
    doc.clientID = own;
  }
};
