import { Readable } from 'node:stream';

import { Server } from '@tus/server';
import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod/v4';

import {
  ApiErrorCode,
  FileStatus,
  extractFileSubtype,
  generateFractionalIndex,
  generateId,
  getNodeModel,
  IdType,
  richTextContentSchema,
  type FileAttributes,
  type FileNode,
  type RichTextContent,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { withUploadFileLock } from '@colanode/server/data/database';
import { redis } from '@colanode/server/data/redis';
import type {
  CreateUpload,
  DatabaseSchema,
  SelectNode,
} from '@colanode/server/data/schema';
import {
  agentId,
  authorizedAgentTree,
  readAgentCredential,
  recordAgentEvent,
  withAgentKey,
  refuseLockedPage,
} from '@colanode/server/lib/agent-keys';
import { config } from '@colanode/server/lib/config';
import { effectiveWorkspaceFileSizeLimit } from '@colanode/server/lib/config/workspace';
import { persistDocumentUpdate } from '@colanode/server/lib/documents';
import { eventBus } from '@colanode/server/lib/event-bus';
import { generateUrl } from '@colanode/server/lib/fastify';
import {
  mapNode,
  persistNodeCreation,
  publishNodeUpdate,
} from '@colanode/server/lib/nodes';
import {
  authorizePersonalUploadChunk,
  finalizeFixedUpload,
  readPersonalUpload,
  reserveFixedUpload,
  tusError,
  verifyStoredUploadDigest,
} from '@colanode/server/lib/personal-uploads';
import { isDeviceApiRateLimited } from '@colanode/server/lib/rate-limits';
import { storage } from '@colanode/server/lib/storage';
import { askToWaitForRoom } from '@colanode/server/lib/storage/external/room';
import { RedisLocker } from '@colanode/server/lib/storage/tus/redis-locker';
import { removeUploadWhileLocked } from '@colanode/server/lib/storage/upload-cleanup';

const workspaceParams = z.object({ workspaceId: agentId });
const nodeParams = workspaceParams.extend({ nodeId: agentId });
const denied = { message: 'Agent attachment or target unavailable.' };
// eslint-disable-next-line no-control-regex -- reject control characters in user-supplied filenames.
const invalidName = /[/\\:\u0000-\u001f\u007f]/;
const safeExtension = /^(?:\.[a-zA-Z0-9_-]{1,20})?$/;
const safeMime = /^[a-zA-Z0-9][a-zA-Z0-9.+_-]*\/[a-zA-Z0-9][a-zA-Z0-9.+_-]*$/;
const unavailableUpload = () =>
  tusError(403, ApiErrorCode.FileNoAccess, denied.message);
const invalidLength = () =>
  tusError(
    400,
    ApiErrorCode.FileSizeMismatch,
    'Upload length must match the file.'
  );
const headers = { 'Tus-Resumable': '1.0.0' };
type Tx = Transaction<DatabaseSchema>;

function extensionFor(name: string) {
  const lastDot = name.lastIndexOf('.');
  if (lastDot <= 0) return '';
  const extension = name.slice(lastDot);
  return safeExtension.test(extension) ? extension.toLowerCase() : '';
}

function hasPublication(tree: SelectNode[]) {
  return tree.some(
    (row) => 'publicationId' in row.attributes && !!row.attributes.publicationId
  );
}

type ScopedFile = {
  file: FileNode;
  allocation: CreateUpload;
  personal: boolean;
  maxFileSize: string | null;
  actor: string;
  keyId: string;
};

async function withScopedFile<T>(
  authorization: string | undefined,
  workspaceId: string,
  fileId: string,
  operation: (tx: Tx, context: ScopedFile) => Promise<T>,
  lockWorkspace = false
) {
  return withAgentKey(
    authorization,
    workspaceId,
    async (tx, workspace, scopes, keyId) => {
      const tree = await authorizedAgentTree(
        tx,
        workspace,
        scopes,
        fileId,
        true
      );
      if (!tree || hasPublication(tree)) return null;
      const node = tree.at(-1)!;
      const file = mapNode(node);
      const parent = tree.at(-2);
      if (
        file.type !== 'file' ||
        !parent ||
        !['page', 'record', 'folder', 'space'].includes(parent.type) ||
        node.created_by !== workspace.user.id ||
        !agentId.safeParse(file.version).success ||
        !safeExtension.test(file.extension) ||
        !safeMime.test(file.mimeType) ||
        !Number.isSafeInteger(file.size) ||
        file.size < 0
      )
        return null;
      const limits = await tx
        .selectFrom('workspaces')
        .select(['max_file_size', 'kind'])
        .where('id', '=', workspaceId)
        .executeTakeFirstOrThrow();
      const allocation: CreateUpload = {
        file_id: fileId,
        upload_id: generateId(IdType.Upload),
        workspace_id: workspaceId,
        root_id: file.rootId,
        mime_type: file.mimeType,
        size: file.size,
        path: `files/${workspaceId}/${fileId}_${file.version}${file.extension}`,
        version_id: file.version,
        created_at: new Date(),
        created_by: workspace.user.id,
      };
      return operation(tx, {
        file,
        allocation,
        personal: limits.kind === 'personal',
        maxFileSize: limits.max_file_size,
        actor: workspace.user.accountId,
        keyId,
      });
    },
    lockWorkspace
  );
}

function sameAllocation(left: CreateUpload, right: CreateUpload) {
  return (
    left.file_id === right.file_id &&
    left.workspace_id === right.workspace_id &&
    left.root_id === right.root_id &&
    left.version_id === right.version_id &&
    left.path === right.path &&
    left.mime_type === right.mime_type &&
    BigInt(left.size) === BigInt(right.size) &&
    left.created_by === right.created_by
  );
}

export const agentAttachmentRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (await isDeviceApiRateLimited('agent-ip:' + request.ip))
      return reply.code(429).send({ message: 'Too many Agent API requests.' });
  });
  instance.addContentTypeParser(
    'application/offset+octet-stream',
    (_request, _payload, done) => done(null)
  );

  instance.post(
    '/workspaces/:workspaceId/nodes/:nodeId/files',
    {
      schema: {
        params: nodeParams,
        body: z
          .object({
            name: z
              .string()
              .trim()
              .min(1)
              .max(255)
              .refine(
                (name) =>
                  !invalidName.test(name) && name !== '.' && name !== '..'
              ),
            mimeType: z.string().max(255).regex(safeMime),
            size: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
            fileId: z
              .string()
              .regex(/^[0-7][0-9a-hjkmnp-tv-z]{25}fi$/)
              .optional(),
            sha256: z
              .string()
              .regex(/^[a-f0-9]{64}$/)
              .optional(),
          })
          .refine((input) => !input.fileId || !!input.sha256, {
            message: 'A client-issued file ID requires a SHA-256 digest.',
          }),
      },
    },
    async (request, reply) => {
      const { workspaceId, nodeId } = request.params;
      const input = request.body;
      const fileId = input.fileId ?? generateId(IdType.File);
      const result = await withAgentKey(
        request.headers.authorization,
        workspaceId,
        async (tx, workspace, scopes, keyId) => {
          const tree = await authorizedAgentTree(
            tx,
            workspace,
            scopes,
            nodeId,
            true
          );
          if (!tree || hasPublication(tree)) return null;
          const leaf = tree.at(-1)!;
          if (!['page', 'record', 'folder', 'space'].includes(leaf.type))
            return null;
          const version = input.fileId
            ? fileId.slice(0, -2) + IdType.Version
            : generateId(IdType.Version);
          if (input.fileId) {
            // Serialize this client-issued ID globally. A conflicting caller
            // cannot overwrite or learn metadata from another account.
            await sql`select pg_advisory_xact_lock(hashtextextended(${'tsuzunowa:file-create:' + fileId},0))`.execute(
              tx
            );
            const existing = await tx
              .selectFrom('nodes')
              .selectAll()
              .where('id', '=', fileId)
              .forShare()
              .executeTakeFirst();
            if (existing) {
              if (
                existing.workspace_id !== workspaceId ||
                existing.created_by !== workspace.user.id ||
                existing.parent_id !== nodeId ||
                existing.root_id !== leaf.root_id ||
                existing.attributes.type !== 'file'
              )
                return null;
              const old = existing.attributes;
              if (
                old.parentId !== nodeId ||
                old.version !== version ||
                old.originalName !== input.name ||
                old.size !== input.size ||
                old.mimeType !== input.mimeType ||
                old.extension !== extensionFor(input.name) ||
                old.uploadSha256 !== input.sha256
              )
                return 'conflict' as const;
              return {
                kind: 'existing' as const,
                id: existing.id,
                revision: existing.revision,
              };
            }
          }
          const limits = await tx
            .selectFrom('workspaces')
            .select(['max_file_size', 'kind'])
            .where('id', '=', workspaceId)
            .executeTakeFirstOrThrow();
          const limit = effectiveWorkspaceFileSizeLimit(
            limits.max_file_size,
            limits.kind === 'personal'
              ? config.workspace.personal?.maxFileSize
              : undefined
          );
          if (limit !== undefined && BigInt(input.size) > BigInt(limit))
            return 'too-large' as const;
          const attributes: FileAttributes = {
            type: 'file',
            subtype: extractFileSubtype(input.mimeType),
            parentId: nodeId,
            name: input.name,
            originalName: input.name,
            extension: extensionFor(input.name),
            mimeType: input.mimeType,
            size: input.size,
            status: FileStatus.Pending,
            version,
            ...(input.sha256 ? { uploadSha256: input.sha256 } : {}),
          };
          if (
            !getNodeModel('file').canCreate({
              user: { ...workspace.user, workspaceId },
              tree: tree.map(mapNode),
              attributes,
            })
          )
            return null;
          const created = await persistNodeCreation(tx, {
            nodeId: fileId,
            workspaceId,
            rootId: tree[0]!.id,
            userId: workspace.user.id,
            attributes,
          });
          if (!created) throw new Error('File creation failed.');
          await recordAgentEvent(
            tx,
            keyId,
            workspaceId,
            workspace.user.accountId,
            'file.create'
          );
          return { kind: 'created' as const, created };
        }
      );
      if (!result) return reply.code(403).send(denied);
      if (result === 'too-large')
        return reply
          .code(413)
          .send({ message: 'File exceeds the Workspace size limit.' });
      if (result === 'conflict')
        return reply.code(409).send({
          message: 'File ID is already bound to a different attachment.',
        });
      if (result.kind === 'existing')
        return reply
          .code(200)
          .send({ id: result.id, revision: result.revision });
      const created = result.created;
      eventBus.publish({
        type: 'node.created',
        nodeId: created.createdNode.id,
        rootId: created.createdNode.root_id,
        workspaceId,
      });
      for (const collaboration of created.createdCollaborations)
        eventBus.publish({
          type: 'collaboration.created',
          collaboratorId: collaboration.collaborator_id,
          nodeId: created.createdNode.id,
          workspaceId,
        });
      return reply.code(201).send({
        id: created.createdNode.id,
        revision: created.createdNode.revision,
      });
    }
  );

  instance.route({
    method: ['HEAD', 'POST', 'PATCH', 'DELETE'],
    url: '/workspaces/:workspaceId/files/:fileId/tus',
    schema: { params: workspaceParams.extend({ fileId: agentId }) },
    async handler(request, reply) {
      const { workspaceId, fileId } = request.params;
      const authorization = request.headers.authorization;
      if (!readAgentCredential(authorization))
        return reply.header('Tus-Resumable', '1.0.0').code(403).send(denied);
      const waiting = askToWaitForRoom(request.method, reply);
      if (waiting) return waiting;
      const locked = await withUploadFileLock(fileId, async () => {
        // Do not keep the database transaction open while the client streams.
        // Every request starts with live authorization and final Ready is
        // committed atomically under a second live authorization transaction.
        const initial = await withScopedFile(
          authorization,
          workspaceId,
          fileId,
          async (_tx, context) => context
        );
        if (!initial) return Response.json(denied, { status: 403, headers });
        if (request.headers['tus-resumable'] !== '1.0.0')
          return new Response(null, { status: 412, headers });
        const { allocation, file } = initial;
        const checked = async <T>(
          operation: (tx: Tx, context: ScopedFile) => Promise<T | null>,
          exclusive = false
        ): Promise<T> => {
          const current = await withScopedFile(
            authorization,
            workspaceId,
            fileId,
            async (tx, context) => {
              if (
                !sameAllocation(allocation, context.allocation) ||
                file.uploadSha256 !== context.file.uploadSha256
              )
                return null;
              return operation(tx, context);
            },
            exclusive
          );
          if (current === null) throw unavailableUpload();
          return current;
        };
        if (request.method === 'HEAD' || request.method === 'DELETE') {
          const status = await withScopedFile(
            authorization,
            workspaceId,
            fileId,
            async (tx, context) => {
              if (!sameAllocation(allocation, context.allocation)) return null;
              const existing = await readPersonalUpload(context.allocation, tx);
              if (!existing) return { kind: 'missing' } as const;
              if (request.method === 'DELETE') {
                if (
                  existing.uploaded_at ||
                  context.file.status === FileStatus.Ready
                )
                  return { kind: 'saved' } as const;
                await removeUploadWhileLocked(existing);
                return { kind: 'deleted' } as const;
              }
              if (
                existing.uploaded_at &&
                context.file.status === FileStatus.Ready
              )
                return { kind: 'complete', size: existing.size } as const;
              return { kind: 'pending' } as const;
            }
          );
          if (!status) return Response.json(denied, { status: 403, headers });
          if (status.kind === 'missing')
            return new Response(null, { status: 404, headers });
          if (status.kind === 'saved')
            return Response.json(
              { message: 'Saved files cannot be cancelled.' },
              { status: 403, headers }
            );
          if (status.kind === 'deleted')
            return new Response(null, { status: 204, headers });
          if (status.kind === 'complete')
            return new Response(null, {
              status: 200,
              headers: {
                ...headers,
                'Upload-Offset': String(status.size),
                'Upload-Length': String(status.size),
                'Cache-Control': 'no-store',
              },
            });
        }
        if (
          request.headers['upload-defer-length'] !== undefined ||
          request.headers['upload-concat'] !== undefined
        )
          return Response.json(
            {
              message:
                'Only fixed-length non-concatenated uploads are supported.',
            },
            { status: 400, headers }
          );
        if (
          request.method === 'POST' &&
          String(request.headers['upload-length']) !== String(file.size)
        )
          return Response.json(
            { message: 'Upload length must match the file.' },
            { status: 400, headers }
          );
        const url = generateUrl(
          request,
          `/agent/v1/workspaces/${workspaceId}/files/${fileId}/tus`
        );
        const tusServer = new Server({
          path: '/tus',
          datastore: storage.tusStore,
          locker:
            config.storage.tus.locker.type === 'redis'
              ? new RedisLocker(redis, config.storage.tus.locker.prefix)
              : undefined,
          async onIncomingRequest(req) {
            if (req.method === 'PATCH' || req.method === 'HEAD')
              await checked(async (tx, context) => {
                if (context.file.status !== FileStatus.Pending)
                  throw unavailableUpload();
                return authorizePersonalUploadChunk(
                  context.allocation,
                  tx,
                  true
                );
              });
          },
          async onUploadCreate(_req, upload) {
            const reservation = await checked(
              (tx, context) =>
                reserveFixedUpload(
                  context.allocation,
                  context.file,
                  upload.size,
                  context.maxFileSize,
                  context.personal,
                  tx
                ),
              true
            );
            return {
              metadata: {
                uploadId: reservation.upload_id,
                contentType: reservation.mime_type,
              },
            };
          },
          async onUploadFinish(req, upload) {
            if (
              upload.size !== file.size ||
              upload.offset !== file.size ||
              !upload.metadata?.uploadId
            )
              throw invalidLength();
            let completed: NonNullable<
              Awaited<ReturnType<typeof finalizeFixedUpload>>
            >;
            try {
              if (file.uploadSha256)
                await verifyStoredUploadDigest(
                  allocation.path,
                  file.size,
                  file.uploadSha256
                );
              completed = await checked(async (tx, context) => {
                const updated = await finalizeFixedUpload(
                  tx,
                  context.allocation,
                  upload.metadata!.uploadId!,
                  file.uploadSha256
                );
                if (!updated) return null;
                await recordAgentEvent(
                  tx,
                  context.keyId,
                  workspaceId,
                  context.actor,
                  'file.upload.completed'
                );
                return updated;
              });
            } catch (error) {
              // A revoked/expired key or conflicting file version cannot
              // publish bytes. Remove its unfinished allocation when safe.
              try {
                const pending = await readPersonalUpload(allocation);
                if (
                  pending &&
                  !pending.uploaded_at &&
                  pending.upload_id === upload.metadata?.uploadId &&
                  pending.created_by === allocation.created_by
                )
                  await removeUploadWhileLocked(pending);
              } catch {
                /* stale pending uploads are removed by normal cleanup */
              }
              throw error;
            }
            if (completed !== 'deleted') publishNodeUpdate(completed);
            // TUS bookkeeping is not part of the saved attachment. Cleanup
            // failure cannot make a successful database commit appear failed.
            try {
              await storage.delete(allocation.path + '.info');
            } catch {
              /* best effort */
            }
            return { status_code: req.method === 'POST' ? 201 : 204 };
          },
          generateUrl() {
            return url;
          },
          getFileIdFromRequest() {
            return allocation.path;
          },
          namingFunction() {
            return allocation.path;
          },
        });
        const incomingHeaders = new Headers();
        for (const [key, value] of Object.entries(request.headers))
          if (value !== undefined)
            incomingHeaders.set(
              key,
              Array.isArray(value) ? value.join(', ') : value
            );
        const incoming = new Request(url, {
          method: request.method,
          headers: incomingHeaders,
          ...(request.method === 'PATCH' || request.method === 'POST'
            ? {
                body: Readable.toWeb(request.raw) as ReadableStream,
                duplex: 'half',
              }
            : {}),
        });
        return tusServer.handleWeb(incoming);
      });
      if (!locked)
        return reply
          .header('Tus-Resumable', '1.0.0')
          .code(423)
          .send({ message: 'Upload is busy. Retry shortly.' });
      const response = locked.result;
      response.headers.forEach((value, key) => reply.header(key, value));
      return reply
        .code(response.status)
        .send(response.body ? await response.text() : undefined);
    },
  });

  instance.post(
    '/workspaces/:workspaceId/nodes/:nodeId/body/files',
    {
      schema: {
        params: nodeParams,
        body: z.object({
          fileId: agentId,
          expectedRevision: z.string().regex(/^\d+$/).nullable(),
        }),
      },
    },
    async (request, reply) => {
      const { workspaceId, nodeId } = request.params;
      const { fileId, expectedRevision } = request.body;
      const result = await withAgentKey(
        request.headers.authorization,
        workspaceId,
        async (tx, workspace, scopes, keyId) => {
          const tree = await authorizedAgentTree(
            tx,
            workspace,
            scopes,
            nodeId,
            true
          );
          const fileTree = await authorizedAgentTree(
            tx,
            workspace,
            scopes,
            fileId,
            true
          );
          if (
            !tree ||
            !fileTree ||
            hasPublication(tree) ||
            hasPublication(fileTree)
          )
            return null;
          const leaf = tree.at(-1)!;
          const file = mapNode(fileTree.at(-1)!);
          if (
            (leaf.type !== 'page' && leaf.type !== 'record') ||
            file.type !== 'file' ||
            fileTree.at(-2)?.id !== nodeId ||
            file.parentId !== nodeId ||
            file.status !== FileStatus.Ready
          )
            return null;
          refuseLockedPage(leaf);
          if (
            !getNodeModel(leaf.type).canUpdateDocument({
              user: { ...workspace.user, workspaceId },
              node: mapNode(leaf),
              tree: tree.map(mapNode),
            })
          )
            return null;
          const upload = await tx
            .selectFrom('uploads')
            .select(['version_id', 'uploaded_at'])
            .where('file_id', '=', fileId)
            .where('workspace_id', '=', workspaceId)
            .forShare()
            .executeTakeFirst();
          if (!upload?.uploaded_at || upload.version_id !== file.version)
            return null;
          const doc = await tx
            .selectFrom('documents')
            .select('revision')
            .where('workspace_id', '=', workspaceId)
            .where('id', '=', nodeId)
            .forUpdate()
            .executeTakeFirst();
          if ((doc?.revision ?? null) !== expectedRevision)
            return 'conflict' as const;
          const updates = await tx
            .selectFrom('document_updates')
            .select('data')
            .where('workspace_id', '=', workspaceId)
            .where('document_id', '=', nodeId)
            .orderBy('revision')
            .execute();
          const ydoc = new YDoc(
            updates.map((row) => row.data),
            nodeId
          );
          const parsed = doc
            ? richTextContentSchema.safeParse(ydoc.getObject())
            : null;
          if (parsed && !parsed.success) return null;
          const content: RichTextContent = parsed?.data ?? {
            type: 'rich_text',
            blocks: {},
          };
          const existing = content.blocks[fileId];
          if (existing)
            return existing.type === 'file' &&
              existing.id === fileId &&
              existing.parentId === nodeId
              ? { revision: doc!.revision, rootId: tree[0]!.id, changed: false }
              : null;
          const last = Object.values(content.blocks)
            .filter((block) => block.parentId === nodeId)
            .map((block) => block.index)
            .sort()
            .at(-1);
          content.blocks[fileId] = {
            id: fileId,
            parentId: nodeId,
            type: 'file',
            index: generateFractionalIndex(last),
          };
          const delta = ydoc.update(richTextContentSchema, content);
          if (!delta) return null;
          const saved = await persistDocumentUpdate(
            tx,
            {
              documentId: nodeId,
              workspaceId,
              userId: workspace.user.id,
              expectedRevision,
              rootId: tree[0]!.id,
            },
            delta,
            content
          );
          await recordAgentEvent(
            tx,
            keyId,
            workspaceId,
            workspace.user.accountId,
            'body.file.append'
          );
          return {
            revision: saved.updatedDocument.revision,
            rootId: tree[0]!.id,
            changed: true,
          };
        }
      );
      if (result === 'conflict')
        return reply.code(409).send({ message: 'Document revision changed.' });
      if (!result) return reply.code(403).send(denied);
      if (result.changed) {
        eventBus.publish({
          type: 'document.updated',
          workspaceId,
          documentId: nodeId,
        });
        eventBus.publish({
          type: 'document.update.created',
          workspaceId,
          documentId: nodeId,
          rootId: result.rootId,
        });
      }
      return { revision: result.revision };
    }
  );
  done();
};
