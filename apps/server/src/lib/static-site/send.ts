import type { FastifyReply } from 'fastify';

import type { KeptArchive } from '@colanode/server/lib/static-site/kept';

const toDownloadName = (title: string) =>
  [...title.replace(/[<>:"/\\|?*\p{Cc}]/gu, '_')]
    .slice(0, 80)
    .join('')
    .replace(/[. ]+$/, '') || 'page';

export const setDownloadHeaders = (reply: FastifyReply, title: string) =>
  reply
    .header('Cache-Control', 'private, no-store')
    .header('X-Content-Type-Options', 'nosniff')
    .header('Content-Type', 'application/zip')
    .header(
      'Content-Disposition',
      `attachment; filename="page.zip"; filename*=UTF-8''${encodeURIComponent(
        `${toDownloadName(title)}.zip`
      ).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16)}`)}`
    );

/** Sends a kept export, or the rest of one after a broken download. */
export const sendKeptSite = async (
  reply: FastifyReply,
  archive: KeptArchive,
  range?: string
) => {
  const { name, size } = archive;
  reply.header('Accept-Ranges', 'bytes');
  const asked = /^bytes=(\d+)-(\d*)$/.exec(range ?? '');
  const start = asked ? Number(asked[1]) : 0;
  const end = asked?.[2] ? Math.min(Number(asked[2]), size - 1) : size - 1;
  if (start > end) {
    await archive.close();
    return reply
      .code(416)
      .header('Content-Range', `bytes */${size}`)
      .send({ message: 'The export is shorter than that.' });
  }
  setDownloadHeaders(reply, name).header('Content-Length', end - start + 1);
  if (asked)
    reply.code(206).header('Content-Range', `bytes ${start}-${end}/${size}`);
  return reply.send(archive.read(start, end));
};
