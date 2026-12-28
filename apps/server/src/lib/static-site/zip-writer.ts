import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { crc32, createDeflateRaw, deflateRawSync } from 'node:zlib';

import { createTurns } from '@colanode/server/lib/static-site/turns';

const LIMIT_32 = 0xffffffff;
const LIMIT_16 = 0xffff;
/** From this size on, a file says in advance that it may pass 4 GiB. */
const LARGE_FILE = 0xf0000000;
const STORED_BLOCK = 0xffff;
/** A text up to this length is packed at once, and a longer one bit by bit. */
const TEXT_AT_ONCE = 64 * 1024;
// A name in UTF-8, and sizes that follow the bytes of the file.
const FLAGS = 0x0808;
const DEFLATED = 8;

type Entry = {
  name: Buffer;
  crc: number;
  size: number;
  packed: number;
  offset: number;
};

const fields = (...parts: [bytes: 2 | 4 | 8, value: number][]): Buffer => {
  const buffer = Buffer.alloc(parts.reduce((sum, [bytes]) => sum + bytes, 0));
  let at = 0;
  for (const [bytes, value] of parts) {
    if (bytes === 2) buffer.writeUInt16LE(value, at);
    else if (bytes === 4) buffer.writeUInt32LE(value, at);
    else buffer.writeBigUInt64LE(BigInt(value), at);
    at += bytes;
  }
  return buffer;
};

const dosTime = (date: Date): [time: number, day: number] => [
  (date.getUTCHours() << 11) |
    (date.getUTCMinutes() << 5) |
    (date.getUTCSeconds() >> 1),
  ((date.getUTCFullYear() - 1980) << 9) |
    ((date.getUTCMonth() + 1) << 5) |
    date.getUTCDate(),
];

/** The same text in parts no longer than what is packed at once. */
function* gather(pieces: Iterable<string>): Generator<Buffer> {
  const cut = function* (text: string) {
    const bytes = Buffer.from(text, 'utf8');
    for (let start = 0; start < bytes.length; start += TEXT_AT_ONCE)
      yield bytes.subarray(start, start + TEXT_AT_ONCE);
  };
  let text = '';
  for (const piece of pieces) {
    text += piece;
    if (text.length < TEXT_AT_ONCE) continue;
    yield* cut(text);
    text = '';
  }
  yield* cut(text);
}

/** The bytes as they are, in the blocks that deflate has for such data. */
function* storedBlocks(chunk: Uint8Array): Generator<Uint8Array> {
  for (let start = 0; start < chunk.length; start += STORED_BLOCK) {
    const part = chunk.subarray(start, start + STORED_BLOCK);
    const head = Buffer.alloc(5);
    head.writeUInt16LE(part.length, 1);
    head.writeUInt16LE(~part.length & 0xffff, 3);
    yield head;
    yield part;
  }
}
const LAST_BLOCK = Buffer.from([1, 0, 0, 0xff, 0xff]);

/**
 * Writes a ZIP while its content is still being read, so that nothing larger
 * than one chunk is ever held. Archives and files may pass 4 GiB (Zip64).
 *
 * Attachments are deflated without being compressed: unlike a stored file,
 * such a file shows where it ends, which programs that unpack a ZIP from
 * front to back depend on.
 */
export class ZipWriter {
  private readonly entries: Entry[] = [];
  private readonly time: [number, number];
  private readonly turns = createTurns();
  private offset = 0;

  constructor(
    /** Resolves once there is room for more. */
    private readonly write: (chunk: Uint8Array) => Promise<void>,
    now = new Date()
  ) {
    this.time = dosTime(now);
  }

  private async put(chunk: Uint8Array) {
    this.offset += chunk.length;
    await this.write(chunk);
    // An output that has room for all of it never makes anybody wait.
    if (this.turns.isOver()) await this.turns.next();
  }

  private async begin(name: string, isLarge: boolean): Promise<Entry> {
    const entry: Entry = {
      name: Buffer.from(name, 'utf8'),
      crc: 0,
      size: 0,
      packed: 0,
      offset: this.offset,
    };
    const [time, day] = this.time;
    const size = isLarge ? LIMIT_32 : 0;
    await this.put(
      Buffer.concat([
        fields(
          [4, 0x04034b50],
          [2, isLarge ? 45 : 20],
          [2, FLAGS],
          [2, DEFLATED],
          [2, time],
          [2, day],
          [4, 0],
          [4, size],
          [4, size],
          [2, entry.name.length],
          [2, isLarge ? 20 : 0]
        ),
        entry.name,
        isLarge ? fields([2, 1], [2, 16], [8, 0], [8, 0]) : Buffer.alloc(0),
      ])
    );
    return entry;
  }

  private async finish(entry: Entry, isLarge: boolean) {
    const width = isLarge ? 8 : 4;
    if (!isLarge && Math.max(entry.size, entry.packed) >= LIMIT_32)
      throw new Error('A file is larger than its record says.');
    await this.put(
      fields(
        [4, 0x08074b50],
        [4, entry.crc],
        [width, entry.packed],
        [width, entry.size]
      )
    );
    this.entries.push(entry);
  }

  /**
   * Adds a text. One that comes in pieces is made while it is written, so that
   * a page with a very long table is never held as a whole.
   */
  async addText(name: string, text: string | Iterable<string>): Promise<void> {
    const parts = gather(typeof text === 'string' ? [text] : text);
    const first = parts.next().value ?? Buffer.alloc(0);
    const second = parts.next().value;
    const entry = await this.begin(name, false);
    const count = (part: Buffer) => {
      entry.crc = crc32(part, entry.crc);
      entry.size += part.length;
      return part;
    };
    if (!second) {
      const packed = deflateRawSync(count(first));
      entry.packed = packed.length;
      await this.put(packed);
      return this.finish(entry, false);
    }

    const source = function* () {
      yield count(first);
      yield count(second);
      for (const part of parts) yield count(part);
    };
    const packer = createDeflateRaw();
    // The packing is done beside the event loop, which is free meanwhile.
    const feeding = pipeline(
      Readable.from(source(), { highWaterMark: 1 }),
      packer
    );
    // Whatever ends it also ends the loop below, which tells of it.
    feeding.catch(() => {});
    for await (const packed of packer as AsyncIterable<Buffer>) {
      entry.packed += packed.length;
      await this.put(packed);
    }
    await feeding;
    await this.finish(entry, false);
  }

  /**
   * Adds a file from its source. Nothing is written until the first bytes are
   * here, so a file that cannot be opened leaves no trace. One that breaks off
   * later stays in the archive as far as it came. Either way the source's
   * error is returned, while a failure to write is thrown.
   */
  async addStream(
    name: string,
    source: AsyncIterable<Uint8Array>,
    expectedSize: number
  ): Promise<{ size: number; error: unknown }> {
    const chunks = source[Symbol.asyncIterator]();
    const read = async () => {
      try {
        const { done, value } = await chunks.next();
        return { chunk: done ? null : value, error: null };
      } catch (error) {
        return { chunk: null, error: error ?? new Error('Unreadable') };
      }
    };
    let next = await read();
    if (next.error) return { size: 0, error: next.error };
    try {
      const isLarge = expectedSize >= LARGE_FILE;
      const entry = await this.begin(name, isLarge);
      while (next.chunk) {
        entry.crc = crc32(next.chunk, entry.crc);
        entry.size += next.chunk.length;
        for (const part of storedBlocks(next.chunk)) {
          entry.packed += part.length;
          await this.put(part);
        }
        next = await read();
      }
      entry.packed += LAST_BLOCK.length;
      await this.put(LAST_BLOCK);
      await this.finish(entry, isLarge);
      return { size: entry.size, error: next.error };
    } finally {
      // Lets go of the source when writing failed halfway.
      await chunks.return?.();
    }
  }

  async end(): Promise<void> {
    const start = this.offset;
    const [time, day] = this.time;
    for (const entry of this.entries) {
      const large = [entry.size, entry.packed, entry.offset].filter(
        (value) => value >= LIMIT_32
      );
      const extra = large.length
        ? fields(
            [2, 1],
            [2, large.length * 8],
            ...large.map((value): [8, number] => [8, value])
          )
        : Buffer.alloc(0);
      await this.put(
        Buffer.concat([
          fields(
            [4, 0x02014b50],
            [2, 45],
            [2, large.length ? 45 : 20],
            [2, FLAGS],
            [2, DEFLATED],
            [2, time],
            [2, day],
            [4, entry.crc],
            [4, Math.min(entry.packed, LIMIT_32)],
            [4, Math.min(entry.size, LIMIT_32)],
            [2, entry.name.length],
            [2, extra.length],
            [2, 0],
            [2, 0],
            [2, 0],
            [4, 0],
            [4, Math.min(entry.offset, LIMIT_32)]
          ),
          entry.name,
          extra,
        ])
      );
    }
    const size = this.offset - start;
    const count = this.entries.length;
    if (count >= LIMIT_16 || start >= LIMIT_32 || size >= LIMIT_32) {
      const at = this.offset;
      await this.put(
        fields(
          [4, 0x06064b50],
          [8, 44],
          [2, 45],
          [2, 45],
          [4, 0],
          [4, 0],
          [8, count],
          [8, count],
          [8, size],
          [8, start],
          [4, 0x07064b50],
          [4, 0],
          [8, at],
          [4, 1]
        )
      );
    }
    await this.put(
      fields(
        [4, 0x06054b50],
        [2, 0],
        [2, 0],
        [2, Math.min(count, LIMIT_16)],
        [2, Math.min(count, LIMIT_16)],
        [4, Math.min(size, LIMIT_32)],
        [4, Math.min(start, LIMIT_32)],
        [2, 0]
      )
    );
  }
}
