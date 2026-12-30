import { readFile } from 'node:fs/promises';

import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import {
  SITE_LIST_LIMIT,
  type KeptStaticSite,
  type StaticSiteProgress,
  type StaticSiteSummary,
} from '@colanode/core';
import {
  agentId,
  authorizedAgentTree,
  recordAgentEvent,
  withAgentKey,
} from '@colanode/server/lib/agent-keys';
import {
  agentNodeParams,
  guardAgentRequests,
} from '@colanode/server/lib/agent-requests';
import { readAsAgent } from '@colanode/server/lib/static-site/access';
import {
  deleteKeptSite,
  openKeptSite,
  readKeptSite,
  startKeptSite,
} from '@colanode/server/lib/static-site/kept';
import {
  type SiteOwner,
  SiteRefusedError,
} from '@colanode/server/lib/static-site/run';
import { sendKeptSite } from '@colanode/server/lib/static-site/send';

const siteParams = z.object({ workspaceId: agentId, exportId: agentId });
// Kept below the time after which a proxy gives up on an answer.
const wait = z.coerce.number().int().min(0).max(50).default(0);

/** The same choices as in the export dialog. */
const attachmentSizes = {
  all: null,
  '100mb': 100_000_000,
  '10mb': 10_000_000,
  none: 0,
};
const createSchema = z
  .strictObject({
    attachments: z.enum(['all', '100mb', '10mb', 'none']).default('all'),
    everything: z.boolean().default(false),
    wait,
    download: z.boolean().default(false),
    /** The content of export.json in an earlier export. */
    previous: z.unknown().optional(),
  })
  .prefault({});

const unavailable = { message: 'Agent key or target is unavailable.' };
const unknown = {
  message:
    'This export is not here. It may have expired or been deleted, or the server restarted while writing it. Ask for a new one.',
};
const refusals = { busy: 429, full: 409, room: 507 } as const;

const describeMissing = (
  { problemCount }: StaticSiteProgress,
  summary: StaticSiteSummary
) => ({
  complete:
    problemCount === 0 &&
    summary.leftOutFiles === 0 &&
    summary.unreadableDatabases === 0 &&
    !summary.peopleHidden,
  unreadableAttachments: problemCount,
  attachmentsOverSize: summary.leftOutFiles,
  attachmentBytesOverSize: summary.leftOutBytes,
  unreadableDatabases: summary.unreadableDatabases,
  namesOfPeople: summary.peopleHidden,
});

const wholeBecause = {
  damaged: 'The list of the earlier export is damaged.',
  'other-page': 'The list belongs to the export of another page.',
  'other-format': 'The earlier export is from another version.',
};
const describeUpdate = (update: NonNullable<StaticSiteProgress['update']>) =>
  'reason' in update
    ? {
        applied: false,
        reason: update.reason,
        message: `${wholeBecause[update.reason]} The file is a whole export.`,
      }
    : { applied: true, ...update };

const describeProgress = (progress: StaticSiteProgress) => {
  const { summary, problems, archive } = progress;
  if (progress.state === 'failed') return { error: progress.error };
  if (progress.state !== 'done' || !summary)
    return {
      progress: {
        writtenPages: progress.pages,
        totalPages: progress.totalPages,
        writtenAttachments: progress.files,
        totalAttachments: progress.totalFiles,
        writtenBytes: progress.bytes,
        totalBytes: progress.totalBytes,
      },
    };
  return {
    contents: {
      pages: summary.pages,
      databases: summary.databases,
      rows: summary.rows,
      attachments: summary.files,
      attachmentBytes: summary.fileBytes,
      /** People whose name is written on a page. */
      namesOfPeople: summary.namedPeople,
    },
    missing: {
      ...describeMissing(progress, summary),
      /** The first of them. The archive lists all in missing-files.html. */
      attachments: problems,
    },
    ...(progress.update && { update: describeUpdate(progress.update) }),
    ...(archive && {
      file: {
        name: `${archive.name}.zip`,
        size: archive.size,
        sha256: archive.sha256,
        expiresAt: archive.expiresAt,
      },
    }),
  };
};

const describeSite = ({ id, startedAt, progress }: KeptStaticSite) => ({
  id,
  state: progress.state,
  startedAt,
  ...describeProgress(progress),
});

const whenGone = (reply: FastifyReply) => {
  const gone = new AbortController();
  reply.raw.on('close', () => gone.abort());
  return gone.signal;
};

/**
 * Exports a page as static web pages for an Agent key. The key asks for it,
 * looks how far it is, and fetches it; a small one comes with the first answer.
 */
export const agentStaticSiteRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  guardAgentRequests(instance);

  // A program for whoever has a key: it applies updates to a folder. It is the
  // same for everyone, and in the public source, so it needs no key.
  instance.get('/static-site-folder.mjs', async (_request, reply) => {
    try {
      const program = await readFile(
        new URL('./static-site-folder.js', import.meta.url)
      );
      return reply.type('text/javascript').send(program);
    } catch {
      // Only a built server has it.
      return reply.code(404).send(unavailable);
    }
  });

  /** Runs with the current access of the key, not with that at the start. */
  const asKey = <T>(
    request: FastifyRequest,
    workspaceId: string,
    work: (
      owner: SiteOwner,
      reader: ReturnType<typeof readAsAgent>,
      record: (action: string) => Promise<unknown>
    ) => Promise<T | null>
  ) =>
    withAgentKey(
      request.headers.authorization,
      workspaceId,
      (tx, workspace, scopes, keyId) =>
        work(
          { workspaceId, userId: workspace.user.id, keyId },
          readAsAgent(workspace, scopes),
          (action) =>
            recordAgentEvent(
              tx,
              keyId,
              workspaceId,
              workspace.user.accountId,
              action
            )
        )
    );

  const sendFile = async (
    request: FastifyRequest,
    reply: FastifyReply,
    workspaceId: string,
    exportId: string
  ) => {
    const access = await asKey(request, workspaceId, async (owner, reader) => ({
      owner,
      reader,
    }));
    // Reads the tree with a connection of its own. While the key was held, many
    // downloads at once would wait for each other's connections.
    const archive =
      access && (await openKeptSite(exportId, access.owner, access.reader));
    if (!archive) return reply.code(404).send(unknown);
    if (archive === 'changed')
      return reply.code(403).send({
        message:
          'This key may not read everything in this export any more. Ask for a new one.',
      });
    const isRecorded = await asKey(
      request,
      workspaceId,
      async (_owner, _reader, record) => {
        await record('static-site.download');
        return true;
      }
    ).catch(async (error: unknown) => {
      await archive.close();
      throw error;
    });
    if (!isRecorded) {
      await archive.close();
      return reply.code(404).send(unknown);
    }
    return sendKeptSite(reply, archive, request.headers.range);
  };

  instance.post(
    '/workspaces/:workspaceId/nodes/:nodeId/static-site',
    {
      bodyLimit: SITE_LIST_LIMIT,
      schema: { params: agentNodeParams, body: createSchema },
    },
    async (request, reply) => {
      const { workspaceId, nodeId } = request.params;
      const {
        attachments,
        everything,
        previous,
        wait: seconds,
        download,
      } = request.body;
      const allowed = await withAgentKey(
        request.headers.authorization,
        workspaceId,
        async (tx, workspace, scopes, keyId) => {
          const tree = await authorizedAgentTree(tx, workspace, scopes, nodeId);
          const type = tree?.at(-1)?.type;
          if (!type || !['page', 'folder', 'database', 'record'].includes(type))
            return null;
          await recordAgentEvent(
            tx,
            keyId,
            workspaceId,
            workspace.user.accountId,
            'static-site.request'
          );
          return {
            owner: { workspaceId, userId: workspace.user.id, keyId },
            reader: readAsAgent(workspace, scopes),
          };
        }
      );
      if (!allowed) return reply.code(404).send(unavailable);
      const { owner, reader } = allowed;
      let id;
      try {
        id = await startKeptSite(
          {
            ...owner,
            rootId: nodeId,
            options: { everything, maxFileSize: attachmentSizes[attachments] },
            previous,
          },
          reader
        );
      } catch (error) {
        if (!(error instanceof SiteRefusedError)) throw error;
        if (error.reason === 'busy') reply.header('Retry-After', 30);
        return reply
          .code(refusals[error.reason])
          .send({ message: error.message });
      }
      const site = await readKeptSite(id, owner, seconds, whenGone(reply));
      if (!site) return reply.code(404).send(unknown);
      const { summary } = site.progress;
      if (download && site.progress.state === 'done' && summary) {
        // The list itself is too long for a header. Asking for the export by
        // its id gives it.
        reply
          .header('X-Export-Id', id)
          .header(
            'X-Export-Missing',
            JSON.stringify(describeMissing(site.progress, summary))
          );
        return sendFile(request, reply, workspaceId, id);
      }
      return reply
        .code(site.progress.state === 'done' ? 200 : 202)
        .send(describeSite(site));
    }
  );

  instance.get(
    '/workspaces/:workspaceId/static-sites/:exportId',
    { schema: { params: siteParams, querystring: z.object({ wait }) } },
    async (request, reply) => {
      const { workspaceId, exportId } = request.params;
      // The key is let go before waiting, so that its other requests go on.
      const owner = await asKey(request, workspaceId, async (current) =>
        (await readKeptSite(exportId, current)) ? current : null
      );
      const site =
        owner &&
        (await readKeptSite(
          exportId,
          owner,
          request.query.wait,
          whenGone(reply)
        ));
      return site ? describeSite(site) : reply.code(404).send(unknown);
    }
  );

  instance.get(
    '/workspaces/:workspaceId/static-sites/:exportId/file',
    { exposeHeadRoute: false, schema: { params: siteParams } },
    (request, reply) =>
      sendFile(
        request,
        reply,
        request.params.workspaceId,
        request.params.exportId
      )
  );

  instance.delete(
    '/workspaces/:workspaceId/static-sites/:exportId',
    { schema: { params: siteParams } },
    async (request, reply) => {
      const { workspaceId, exportId } = request.params;
      const deleted = await asKey(
        request,
        workspaceId,
        async (owner, _reader, record) => {
          if (!(await deleteKeptSite(exportId, owner))) return null;
          await record('static-site.delete');
          return true;
        }
      );
      return deleted ? reply.code(204).send() : reply.code(404).send(unknown);
    }
  );

  done();
};
