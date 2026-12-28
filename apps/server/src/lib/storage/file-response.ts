import type { FastifyReply } from 'fastify';

/**
 * Pictures, sound and video that a browser may show by itself. Each is named:
 * a type that can hold a page of its own, such as SVG, is left out, and so is
 * everything not known here.
 */
const displayableTypes = new Set([
  'image/apng',
  'image/avif',
  'image/bmp',
  'image/gif',
  'image/heic',
  'image/heif',
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/tiff',
  'image/vnd.microsoft.icon',
  'image/webp',
  'image/x-icon',
  'audio/aac',
  'audio/aiff',
  'audio/flac',
  'audio/m4a',
  'audio/mp3',
  'audio/mp4',
  'audio/mpeg',
  'audio/ogg',
  'audio/opus',
  'audio/wav',
  'audio/wave',
  'audio/webm',
  'audio/x-aiff',
  'audio/x-flac',
  'audio/x-m4a',
  'audio/x-wav',
  'video/3gpp',
  'video/mp4',
  'video/mpeg',
  'video/ogg',
  'video/quicktime',
  'video/webm',
  'video/x-m4v',
  'video/x-matroska',
  'video/x-msvideo',
]);

// Long enough for any real name, short enough for a proxy's header buffer.
const maxNameLength = 255;

/** A download under the given name, in the forms of RFC 6266 and RFC 8187. */
const buildAttachment = (name: string): string => {
  const safe = name
    .slice(0, maxNameLength)
    .toWellFormed()
    // eslint-disable-next-line no-control-regex -- control characters do not belong in a file name.
    .replace(/[\u0000-\u001f\u007f]/g, '_');
  if (!safe) return 'attachment';

  const plain = safe.replace(/[^\x20-\x7e]|["\\%]/g, '_');
  const encoded = encodeURIComponent(safe).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `attachment; filename="${plain}"; filename*=UTF-8''${encoded}`;
};

/**
 * Describes a stored file to the browser. The type comes from whoever uploaded
 * the file, so it is passed on only when showing it is harmless. Any other file
 * is plain data to save.
 */
export const setFileHeaders = (
  reply: FastifyReply,
  file: { name?: unknown; type?: string | null }
) => {
  reply.header('X-Content-Type-Options', 'nosniff');

  const type = file.type?.split(';')[0]!.trim().toLowerCase();
  if (type && displayableTypes.has(type)) {
    reply.header('Content-Type', type);
    return;
  }

  reply.header('Content-Type', 'application/octet-stream');
  reply.header(
    'Content-Disposition',
    buildAttachment(typeof file.name === 'string' ? file.name : '')
  );
};
