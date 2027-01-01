import { Readable } from 'node:stream';

import { Server } from '@tus/server';
import { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import {
  ApiErrorCode,
  FileStatus,
  generateId,
  IdType,
  WorkspaceStatus,
  extractNodeRole,
  hasNodeRole,
} from '@colanode/core';
import { database, withUploadFileLock } from '@colanode/server/data/database';
import { redis } from '@colanode/server/data/redis';
import type { CreateUpload } from '@colanode/server/data/schema';
import { canReadChatNode } from '@colanode/server/lib/chat-policy';
import { config } from '@colanode/server/lib/config';
import {
  isBeingDeleted,
  readDeletedFilePath,
  setDeletedFileReady,
} from '@colanode/server/lib/deleted-node-edits';
import { generateUrl } from '@colanode/server/lib/fastify';
import {
  fetchNodeTree,
  mapNode,
  publishNodeUpdate,
  updateNode,
} from '@colanode/server/lib/nodes';
import {
  authorizePersonalUploadChunk,
  finalizeFixedUpload,
  readPersonalUpload,
  reserveFixedUpload,
  reservePersonalUpload,
  verifyStoredUploadDigest,
} from '@colanode/server/lib/personal-uploads';
import { storage } from '@colanode/server/lib/storage';
import { askToWaitForRoom } from '@colanode/server/lib/storage/external/room';
import { buildFileStoragePath } from '@colanode/server/lib/storage/paths';
import { RedisLocker } from '@colanode/server/lib/storage/tus/redis-locker';
import { removeUploadWhileLocked } from '@colanode/server/lib/storage/upload-cleanup';
import {
  captureTusResponse,
  getFileTrafficSpace,
  meterRawTusResponse,
  setHttpTrafficTarget,
} from '@colanode/server/lib/usage/traffic';

const tryDeleteFile = async (path: string): Promise<void> => {
  try {
    await storage.delete(path);
  } catch {
    // Best effort cleanup - ignore errors if file doesn't exist or can't be deleted
  }
};

export const fileUploadTusRoute: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.addContentTypeParser(
    'application/offset+octet-stream',
    (_request, _payload, done) => done(null)
  );

  instance.route({
    method: ['HEAD', 'POST', 'PATCH', 'DELETE'],
    url: '/:fileId/tus',
    schema: {
      params: z.object({
        workspaceId: z.string(),
        fileId: z.string(),
      }),
    },
    handler: async (request, reply) => {
      const { workspaceId, fileId } = request.params;
      const user = request.workspace.user;

      if (request.workspace.status === WorkspaceStatus.Readonly) {
        return reply.code(403).send({
          code: ApiErrorCode.WorkspaceReadonly,
          message: 'Workspace is readonly and you cannot upload files.',
        });
      }

      const live = await fetchNodeTree(fileId);
      // Deleted while it was being sent, it is kept with all of it.
      const deleted =
        live.length === 0
          ? await readDeletedFilePath(request.workspace, fileId)
          : null;
      const nodeTree = deleted?.tree ?? live;
      const node = nodeTree.at(-1);

      if (
        !node ||
        node.id !== fileId ||
        node.workspace_id !== workspaceId ||
        (!deleted && !(await canReadChatNode(workspaceId, fileId)))
      ) {
        return reply.code(404).send({
          code: ApiErrorCode.FileNotFound,
          message: 'File not found.',
        });
      }

      if (await isBeingDeleted(live))
        return reply.code(503).send({
          code: ApiErrorCode.FileUploadFailed,
          message: 'This file is being deleted. Try again in a moment.',
        });

      const tree = nodeTree.map(mapNode);
      const role = extractNodeRole(
        tree,
        user.id,
        deleted ? deleted.groupRoles : user.groupRoles
      );
      const requiredRole =
        tree.at(-2)?.type === 'message' ? 'collaborator' : 'editor';
      if (
        !role ||
        !hasNodeRole(role, requiredRole) ||
        node.created_by !== user.id
      ) {
        return reply.code(403).send({
          code: ApiErrorCode.FileOwnerMismatch,
          message: 'You do not have permission to upload to this file.',
        });
      }

      const file = mapNode(node);
      if (file.type !== 'file') {
        return reply.code(400).send({
          code: ApiErrorCode.FileNotFound,
          message: 'This node is not a file.',
        });
      }

      const personal = request.workspace.kind === 'personal';
      const fixed = personal || !!file.uploadSha256;
      const path = buildFileStoragePath({
        workspaceId,
        fileId,
        version: file.version,
        extension: file.extension,
      });
      if (path === null || !Number.isSafeInteger(file.size) || file.size < 0) {
        return reply.code(400).send({
          code: ApiErrorCode.ValidationError,
          message: 'The file has invalid upload attributes.',
        });
      }

      const url = generateUrl(
        request,
        `/client/v1/workspaces/${workspaceId}/files/${fileId}/tus`
      );

      const allocation: CreateUpload = {
        file_id: fileId,
        upload_id: generateId(IdType.Upload),
        workspace_id: workspaceId,
        root_id: file.rootId,
        mime_type: file.mimeType,
        size: file.size,
        path,
        version_id: file.version,
        created_at: new Date(),
        created_by: user.id,
      };
      if (request.usageTraffic) {
        setHttpTrafficTarget(request, getFileTrafficSpace(nodeTree, node.id));
      }

      const serveTus = async () => {
        if (
          fixed &&
          (request.method === 'HEAD' || request.method === 'DELETE')
        ) {
          const headers = { 'Tus-Resumable': '1.0.0' };
          if (request.headers['tus-resumable'] !== '1.0.0')
            return new Response(null, { status: 412, headers });

          const reservation = await readPersonalUpload(allocation);
          if (!reservation) return new Response(null, { status: 404, headers });

          if (request.method === 'DELETE') {
            if (reservation.uploaded_at)
              return Response.json(
                {
                  code: ApiErrorCode.FileAlreadyUploaded,
                  message:
                    'Delete the attachment from the workspace to remove a saved file.',
                },
                { status: 403, headers }
              );
            await removeUploadWhileLocked(reservation);
            return new Response(null, { status: 204, headers });
          }
          if (reservation.uploaded_at && file.status === FileStatus.Ready) {
            return new Response(null, {
              headers: {
                ...headers,
                'Cache-Control': 'no-store',
                'Access-Control-Expose-Headers':
                  'Tus-Resumable, Upload-Offset, Upload-Length',
                'Upload-Offset': String(reservation.size),
                'Upload-Length': String(reservation.size),
              },
            });
          }
        }

        const tusServer = new Server({
          path: '/tus',
          datastore: storage.tusStore,
          locker:
            config.storage.tus.locker.type === 'redis'
              ? new RedisLocker(redis, config.storage.tus.locker.prefix)
              : undefined,
          async onIncomingRequest(req) {
            if (fixed && (req.method === 'PATCH' || req.method === 'HEAD')) {
              await authorizePersonalUploadChunk(allocation);
            }
          },
          async onUploadCreate(_req, uploadInfo) {
            if (fixed) {
              const reservation = personal
                ? await reservePersonalUpload(
                    allocation,
                    file,
                    uploadInfo.size,
                    request.workspace.maxFileSize
                  )
                : await reserveFixedUpload(
                    allocation,
                    file,
                    uploadInfo.size,
                    request.workspace.maxFileSize,
                    false
                  );
              return {
                metadata: {
                  uploadId: reservation.upload_id,
                  contentType: reservation.mime_type,
                },
              };
            }

            if (uploadInfo.size !== file.size) {
              throw {
                status_code: 400,
                body: JSON.stringify({
                  code: ApiErrorCode.FileSizeMismatch,
                  message:
                    'The upload must have the same fixed length as the file.',
                }),
              };
            }

            const upload = await database
              .selectFrom('uploads')
              .selectAll()
              .where('file_id', '=', fileId)
              .executeTakeFirst();

            if (upload && upload.uploaded_at) {
              throw {
                status_code: 400,
                body: JSON.stringify({
                  code: ApiErrorCode.FileAlreadyUploaded,
                  message: 'This file is already uploaded.',
                }),
              };
            }

            if (request.workspace.maxFileSize) {
              if (file.size > BigInt(request.workspace.maxFileSize)) {
                throw {
                  status_code: 400,
                  body: JSON.stringify({
                    code: ApiErrorCode.WorkspaceMaxFileSizeExceeded,
                    message:
                      'The file size exceeds the maximum allowed size for this workspace.',
                  }),
                };
              }
            }

            const createdUpload = await database
              .insertInto('uploads')
              .returningAll()
              .values(allocation)
              .onConflict((oc) =>
                oc.columns(['file_id']).doUpdateSet({
                  mime_type: file.mimeType,
                  size: file.size,
                  path: path,
                  version_id: file.version,
                })
              )
              .executeTakeFirst();

            if (!createdUpload) {
              throw {
                status_code: 500,
                body: JSON.stringify({
                  code: ApiErrorCode.FileUploadFailed,
                  message: 'Failed to create upload record.',
                }),
              };
            }

            return {
              metadata: {
                uploadId: createdUpload.upload_id,
                contentType: file.mimeType,
              },
            };
          },
          async onUploadFinish(req, upload) {
            const uploadId = upload.metadata?.uploadId;
            if (!uploadId) {
              throw {
                status_code: 500,
                body: JSON.stringify({
                  code: ApiErrorCode.FileUploadCompleteFailed,
                  message: 'Failed to get upload id from metadata.',
                }),
              };
            }

            if (upload.size !== file.size) {
              const pending = await database
                .selectFrom('uploads')
                .selectAll()
                .where('file_id', '=', fileId)
                .where('upload_id', '=', uploadId)
                .where('uploaded_at', 'is', null)
                .executeTakeFirst();
              if (pending) await removeUploadWhileLocked(pending);
              throw {
                status_code: 400,
                body: JSON.stringify({
                  code: ApiErrorCode.FileSizeMismatch,
                  message: 'The upload length no longer matches the file.',
                }),
              };
            }

            // An attachment initialized with a content digest retains the
            // same integrity contract when the owner uses normal TUS.
            if (file.uploadSha256) {
              try {
                await verifyStoredUploadDigest(
                  path,
                  file.size,
                  file.uploadSha256
                );
                const completed = await database
                  .transaction()
                  .execute((tx) =>
                    finalizeFixedUpload(
                      tx,
                      allocation,
                      uploadId,
                      file.uploadSha256
                    )
                  );
                if (!completed)
                  throw {
                    status_code: 409,
                    body: JSON.stringify({
                      code: ApiErrorCode.FileUploadCompleteFailed,
                      message: 'File version or upload changed.',
                    }),
                  };
                if (completed !== 'deleted') publishNodeUpdate(completed);
              } catch (error) {
                const pending = await readPersonalUpload(allocation);
                if (
                  pending &&
                  !pending.uploaded_at &&
                  pending.upload_id === uploadId
                )
                  await removeUploadWhileLocked(pending);
                throw error;
              }
              await tryDeleteFile(`${path}.info`);
              return req.method === 'POST'
                ? { status_code: 201 }
                : { status_code: 200, body: JSON.stringify({ uploadId }) };
            }

            const updatedUpload = await database
              .updateTable('uploads')
              .returningAll()
              .set({
                uploaded_at: new Date(),
              })
              .where('file_id', '=', fileId)
              .where('upload_id', '=', uploadId)
              .executeTakeFirst();

            if (!updatedUpload) {
              throw {
                status_code: 500,
                body: JSON.stringify({
                  code: ApiErrorCode.FileUploadCompleteFailed,
                  message: 'Failed to record file upload.',
                }),
              };
            }

            let result = await updateNode({
              nodeId: fileId,
              userId: request.workspace.user.id,
              workspaceId: workspaceId,
              updater(attributes) {
                if (attributes.type !== 'file') {
                  throw new Error('Node is not a file');
                }
                attributes.status = FileStatus.Ready;
                return attributes;
              },
            });

            if (!result)
              result = await database
                .transaction()
                .execute((trx) =>
                  setDeletedFileReady(trx, workspaceId, fileId, user.id)
                );
            if (personal ? !result : result === null) {
              throw {
                status_code: 500,
                body: JSON.stringify({
                  code: ApiErrorCode.FileUploadCompleteFailed,
                  message: 'Failed to complete file upload.',
                }),
              };
            }

            const tusInfoPath = `${path}.info`;
            await tryDeleteFile(tusInfoPath);

            return personal && req.method === 'POST'
              ? { status_code: 201 }
              : { status_code: 200, body: JSON.stringify({ uploadId }) };
          },
          generateUrl() {
            return url;
          },
          getFileIdFromRequest() {
            return path;
          },
          namingFunction() {
            return path;
          },
        });

        if (!fixed) {
          meterRawTusResponse(request, reply.raw);
          await tusServer.handle(request.raw, reply.raw);
          return;
        }

        const headers = new Headers();
        for (const [key, value] of Object.entries(request.headers)) {
          if (value !== undefined)
            headers.set(key, Array.isArray(value) ? value.join(', ') : value);
        }
        const incoming = new Request(url, {
          method: request.method,
          headers,
          ...(request.method === 'PATCH' || request.method === 'POST'
            ? {
                body: Readable.toWeb(request.raw) as ReadableStream,
                duplex: 'half',
              }
            : {}),
        });
        const response = await tusServer.handleWeb(incoming);
        captureTusResponse(
          request,
          response.status,
          response.headers.get('upload-offset'),
          response.headers.get('content-length')
        );
        return response;
      };

      const waiting = askToWaitForRoom(request.method, reply);
      if (waiting) return waiting;
      const locked = await withUploadFileLock(fileId, serveTus);
      if (!locked) {
        return reply.header('Tus-Resumable', '1.0.0').code(423).send({
          code: ApiErrorCode.FileUploadFailed,
          message: 'This upload is busy. Try again shortly.',
        });
      }
      if (!fixed) return;
      const response = locked.result;
      if (!response)
        throw new Error('Personal upload did not return a response.');
      response.headers.forEach((value, key) => reply.header(key, value));
      return reply
        .code(response.status)
        .send(response.body ? await response.text() : undefined);
    },
  });

  done();
};
