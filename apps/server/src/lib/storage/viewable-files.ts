import { Readable } from 'node:stream';

type Family = 'image' | 'media';

// What browsers show in the app. Other types starting with "image/", such as
// Photoshop files, TIFF and HEIC, cannot be viewed there.
const viewableTypes: Record<Family, readonly string[]> = {
  image: [
    'image/jpeg',
    'image/jpg',
    'image/png',
    'image/apng',
    'image/gif',
    'image/webp',
    'image/avif',
    'image/bmp',
    'image/svg+xml',
  ],
  // A container such as MP4 or Ogg holds video or audio alike.
  media: [
    'video/mp4',
    'video/x-m4v',
    'video/webm',
    'video/quicktime',
    'video/ogg',
    'audio/mpeg',
    'audio/mp3',
    'audio/mp4',
    'audio/x-m4a',
    'audio/m4a',
    'audio/aac',
    'audio/wav',
    'audio/x-wav',
    'audio/wave',
    'audio/ogg',
    'audio/opus',
    'audio/webm',
    'audio/flac',
    'audio/x-flac',
  ],
};

const familyOfType = (mimeType: string): Family | null => {
  const type = mimeType.split(';')[0]!.trim().toLowerCase();
  if (viewableTypes.image.includes(type)) return 'image';
  return viewableTypes.media.includes(type) ? 'media' : null;
};

// Enough to find the first tag of an SVG behind a license comment.
const HEAD_BYTES = 4096;

const familyOfBytes = (head: Buffer): Family | null => {
  const text = (start: number, end: number) =>
    head.toString('latin1', start, end);
  const hex = (length: number) => head.toString('hex', 0, length);

  if (
    hex(3) === 'ffd8ff' ||
    hex(8) === '89504e470d0a1a0a' ||
    ['GIF87a', 'GIF89a'].includes(text(0, 6)) ||
    text(0, 2) === 'BM'
  )
    return 'image';
  if (text(0, 4) === 'RIFF') {
    if (text(8, 12) === 'WEBP') return 'image';
    return text(8, 12) === 'WAVE' ? 'media' : null;
  }
  if (text(4, 8) === 'ftyp') {
    const brand = text(8, 12);
    if (brand === 'avif' || brand === 'avis') return 'image';
    // HEIC and camera raw files use the container of MP4.
    return /^(hei|hev|mif1|msf1|crx )/.test(brand) ? null : 'media';
  }
  if (
    // Older QuickTime files start without "ftyp".
    ['moov', 'mdat', 'wide', 'free', 'skip'].includes(text(4, 8)) ||
    hex(4) === '1a45dfa3' ||
    ['OggS', 'fLaC'].includes(text(0, 4)) ||
    text(0, 3) === 'ID3' ||
    // An MPEG audio frame, or AAC
    (head[0] === 0xff && (head[1]! & 0xe0) === 0xe0)
  )
    return 'media';
  const markup = head
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .trimStart();
  return markup.startsWith('<') && /<svg[\s>]/i.test(markup) ? 'image' : null;
};

/** Whether a file of this type can be shown at all, before it is read. */
export const isViewableType = (mimeType: string) =>
  familyOfType(mimeType) !== null;

/**
 * Passes on a file that the app can show, or returns null for any other.
 *
 * Both the type given at the upload and the first bytes have to say so. A file
 * put together to look like an image and something else is not recognised.
 */
export const passViewableFile = async (
  source: Readable,
  mimeType: string
): Promise<Readable | null> => {
  const family = familyOfType(mimeType);
  if (!family) {
    source.destroy();
    return null;
  }
  const rest = source[Symbol.asyncIterator]() as AsyncIterator<Buffer | string>;
  const chunks: Buffer[] = [];
  let length = 0;
  while (length < HEAD_BYTES) {
    const { done, value } = await rest.next();
    if (done) break;
    const chunk = Buffer.from(value);
    chunks.push(chunk);
    length += chunk.length;
  }
  const head = Buffer.concat(chunks);
  if (familyOfBytes(head.subarray(0, HEAD_BYTES)) !== family) {
    source.destroy();
    return null;
  }
  const passed = Readable.from(
    (async function* () {
      yield head;
      for (;;) {
        const { done, value } = await rest.next();
        if (done) return;
        yield value;
      }
    })(),
    { objectMode: false }
  );
  // Whoever stops reading early also closes the file underneath.
  passed.once('close', () => source.destroy());
  return passed;
};
