import { inflateRawSync } from 'node:zlib';

/** Everything in an archive, as one text for each file. */
export const unpack = (zip: Buffer) => {
  let at = zip.readUInt32LE(
    zip.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6])) + 16
  );
  const files = new Map<string, string>();
  while (zip.readUInt32LE(at) === 0x02014b50) {
    const nameLength = zip.readUInt16LE(at + 28);
    const local = zip.readUInt32LE(at + 42);
    const start =
      local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    files.set(
      zip.toString('utf8', at + 46, at + 46 + nameLength),
      inflateRawSync(
        zip.subarray(start, start + zip.readUInt32LE(at + 20))
      ).toString('utf8')
    );
    at += 46 + nameLength + zip.readUInt16LE(at + 30);
  }
  return files;
};
export const textOf = (zip: Buffer) =>
  [...unpack(zip)].map((file) => file.join('\n')).join('\n');
