import { sha256 } from 'js-sha256';

import { generateId, IdType } from '@colanode/core';

/**
 * Makes the id for something of a file. The key says what it is for, and is
 * unique among the ids of one type. Things that are listed by their id also
 * give their position in the file.
 */
export type NewId = (type: IdType, key: string, position?: number) => string;

export const createRandomId: NewId = (type) => generateId(type);

// The last moment ten characters can hold.
const LATEST = 2 ** 48 - 1;
const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
const encode = (value: number, length: number) => {
  let text = '';
  for (let rest = value; text.length < length; rest = Math.floor(rest / 32))
    text = ALPHABET[rest % 32]! + text;
  return text;
};

/**
 * Makes the same id for the same thing each time, so that a move which was cut
 * off finds what it wrote before. The server and this device both hold an id
 * only once. The ids look and sort like the others: a time, the place in the
 * file, and 60 bits that depend on the seed and on what the id is for.
 */
export const createFixedId = (seed: string, madeAt: string): NewId => {
  const time = Date.parse(madeAt);
  const start = encode(
    Number.isFinite(time) ? Math.min(Math.max(time, 0), LATEST) : 0,
    10
  );
  return (type, key, position = 0) =>
    start +
    encode(position, 4) +
    sha256
      .array(JSON.stringify([seed, type, key]))
      .slice(0, 12)
      .map((byte) => ALPHABET[byte % 32])
      .join('') +
    type;
};
