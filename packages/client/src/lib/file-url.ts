const inertType = /^(?:image|audio|video)\/(?!.*xml)/;

/**
 * A URL that shows or saves a file. A browser that opens such a URL on its own
 * treats a `blob:` one as a page of this site, so only pictures, sound and
 * video keep their type there. An SVG picture can hold a page of its own; as a
 * `data:` URL it still draws, and belongs to no site. Everything else is plain
 * data to save.
 *
 * The server names only the types that are safe to open, so a caller that knows
 * the file passes the type it was uploaded with.
 */
export const createFileUrl = async (
  file: Blob,
  mimeType: string = file.type
): Promise<string> => {
  const type = mimeType.split(';')[0]!.trim().toLowerCase();
  if (type === 'image/svg+xml') return readDataUrl(retype(file, type));
  return URL.createObjectURL(
    file.type === type && inertType.test(type)
      ? file
      : retype(file, inertType.test(type) ? type : 'application/octet-stream')
  );
};

const retype = (file: Blob, type: string) => file.slice(0, file.size, type);

// Both are multiples of three bytes, so the encoded parts join without padding.
const readSize = 3 * 256 * 1024;
const encodeSize = 3 * 8 * 1024;

/** Reads a part at a time, so a large picture does not hold up the thread. */
const readDataUrl = async (file: Blob) => {
  const parts = [`data:${file.type};base64,`];
  for (let start = 0; start < file.size; start += readSize) {
    const bytes = new Uint8Array(
      await file.slice(start, start + readSize).arrayBuffer()
    );
    for (let at = 0; at < bytes.length; at += encodeSize) {
      parts.push(
        btoa(String.fromCharCode(...bytes.subarray(at, at + encodeSize)))
      );
    }
  }
  return parts.join('');
};

/** The same for an SVG picture that is already at hand as text. */
export const createSvgUrl = (svg: string) =>
  'data:image/svg+xml;charset=utf-8,' +
  encodeURIComponent(svg.replace(/\p{Surrogate}/gu, '\uFFFD'));
