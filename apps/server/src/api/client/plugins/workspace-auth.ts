import { FastifyPluginCallback } from 'fastify';
import fp from 'fastify-plugin';

import {
  ApiErrorCode,
  UserStatus,
  WorkspaceRole,
  WorkspaceStatus,
  openWorkspaceStatuses,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { getUserSpaceGroupRoles } from '@colanode/server/lib/groups';
import { WorkspaceContext } from '@colanode/server/types/api';

declare module 'fastify' {
  interface FastifyContextConfig {
    deferWorkspaceGroupRoles?: boolean;
  }

  interface FastifyRequest {
    workspace: WorkspaceContext;
  }
}

interface WorkspaceParams {
  workspaceId: string;
}

/** Whether a member may enter the workspace at all. */
export const canEnterWorkspace = (member: {
  status: WorkspaceStatus;
  user_role: string;
  user_status: UserStatus;
}) =>
  openWorkspaceStatuses.includes(member.status) &&
  member.user_role !== 'none' &&
  member.user_status === UserStatus.Active;

/**
 * What a device sends while it moves a workspace in. Whatever else would change
 * something, such as an invitation, waits until the workspace is open.
 */
const moveWrites = [
  '/mutations',
  '/files',
  '/node-ahead',
  '/node-catch-up',
  '/node-states',
  '/database-ahead',
  '/file-ahead',
];
const belongsToMove = (method: string, url = '') => {
  if (method === 'GET' || method === 'HEAD') return true;
  const path = url.split('/:workspaceId')[1] ?? '';
  return moveWrites.some(
    (allowed) => path === allowed || path.startsWith(`${allowed}/`)
  );
};

const workspaceAuthenticatorCallback: FastifyPluginCallback = (
  fastify,
  _,
  done
) => {
  if (!fastify.hasRequestDecorator('user')) {
    fastify.decorateRequest('user');
  }

  fastify.addHook('onRequest', async (request, reply) => {
    const workspaceId = (request.params as WorkspaceParams).workspaceId;

    if (!workspaceId) {
      return reply.code(400).send({
        code: ApiErrorCode.WorkspaceNoAccess,
        message: 'Workspace ID is required',
      });
    }

    const workspace = await database
      .selectFrom('workspaces')
      .innerJoin('users', 'workspaces.id', 'users.workspace_id')
      .select([
        'workspaces.id as workspace_id',
        'workspaces.max_file_size as max_file_size',
        'workspaces.kind as kind',
        'workspaces.status as status',
        'users.id as user_id',
        'users.role as user_role',
        'users.status as user_status',
      ])
      .where('workspaces.id', '=', workspaceId)
      .where('users.account_id', '=', request.account.id)
      .executeTakeFirst();

    if (!workspace || !canEnterWorkspace(workspace)) {
      return reply.code(403).send({
        code: ApiErrorCode.WorkspaceNoAccess,
        message: 'You do not have access to this workspace.',
      });
    }

    if (
      workspace.status === WorkspaceStatus.Moving &&
      !belongsToMove(request.method, request.routeOptions.url)
    )
      return reply.code(409).send({
        code: ApiErrorCode.BadRequest,
        message: 'This workspace is still being moved here.',
      });

    const context: WorkspaceContext = {
      id: workspace.workspace_id,
      maxFileSize: workspace.max_file_size,
      kind: workspace.kind,
      status: workspace.status,
      user: {
        id: workspace.user_id,
        accountId: request.account.id,
        role: workspace.user_role as WorkspaceRole,
        groupRoles: request.routeOptions.config.deferWorkspaceGroupRoles
          ? {}
          : await getUserSpaceGroupRoles(workspaceId, workspace.user_id),
      },
    };

    request.workspace = context;
  });

  done();
};

export const workspaceAuthenticator = fp(workspaceAuthenticatorCallback);
