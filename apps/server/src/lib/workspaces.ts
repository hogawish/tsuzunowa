import {
  AccountStatus,
  IdType,
  generateId,
  WorkspaceCreateInput,
  WorkspaceOutput,
  WorkspaceStatus,
  UserStatus,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import {
  SelectAccount,
  type DatabaseSchema,
} from '@colanode/server/data/schema';
import type { Transaction } from 'kysely';
import {
  generateInitialMessageBlocks,
  generateWelcomePageBlocks,
} from '@colanode/server/lib/blocks';
import { config } from '@colanode/server/lib/config';
import {
  canCreateWorkspace,
  readPersonalWorkspaceAllowance,
} from '@colanode/server/lib/creation-policy';
import { createDocument } from '@colanode/server/lib/documents';
import { eventBus } from '@colanode/server/lib/event-bus';
import { createNode, persistNodeCreation } from '@colanode/server/lib/nodes';

export const createWorkspace = async (
  account: SelectAccount,
  input: WorkspaceCreateInput,
  {
    onSignIn = false,
    isApproved = false,
    authorize,
    onCreated,
  }: {
    onSignIn?: boolean;
    /** An administrator decided on this one, in `authorize`. */
    isApproved?: boolean;
    authorize?: (tx: Transaction<DatabaseSchema>) => Promise<boolean>;
    onCreated?: (
      tx: Transaction<DatabaseSchema>,
      ids: { workspaceId: string; userId: string; spaceId: string }
    ) => Promise<void>;
  } = {}
): Promise<WorkspaceOutput | 'personal-limit' | null> => {
  const kind = onSignIn ? 'personal' : (input.kind ?? 'team');
  const date = new Date();
  const workspaceId = generateId(IdType.Workspace);
  const userId = generateId(IdType.User);
  const spaceId = generateId(IdType.Space);
  const initialSpace = {
    nodeId: spaceId,
    rootId: spaceId,
    workspaceId,
    userId,
    attributes: {
      type: 'space' as const,
      name: 'Home',
      description: 'This is your home space.',
      visibility: 'private' as const,
      collaborators: { [userId]: 'admin' as const },
    },
  };
  let initialSpaceResult: Awaited<ReturnType<typeof persistNodeCreation>> =
    null;

  const membership = await database.transaction().execute(async (tx) => {
    if (authorize && !(await authorize(tx))) return null;
    if (kind === 'personal' || config.workspace.creation === 'managed') {
      const current = await tx
        .selectFrom('accounts')
        .select('status')
        .where('id', '=', account.id)
        .forUpdate()
        .executeTakeFirst();
      if (current?.status !== AccountStatus.Active) return null;
    }
    if (onSignIn) {
      const user = await tx
        .selectFrom('users')
        .where('account_id', '=', account.id)
        .where('status', '=', UserStatus.Active)
        .where('role', '!=', 'none')
        .selectAll()
        .executeTakeFirst();
      if (user) {
        const workspace = await tx
          .selectFrom('workspaces')
          .where('id', '=', user.workspace_id)
          .selectAll()
          .executeTakeFirst();
        if (workspace) return { workspace, user, created: false };
      }
    }
    const personal =
      kind === 'personal'
        ? await readPersonalWorkspaceAllowance(account.id, tx)
        : undefined;
    if (personal) {
      if (personal.used >= personal.limit) return 'personal-limit' as const;
    } else if (!isApproved && !(await canCreateWorkspace(account.id, tx))) {
      return null;
    }

    const workspace = await tx
      .insertInto('workspaces')
      .values({
        id: workspaceId,
        kind,
        name: input.name,
        description: input.description,
        avatar: input.avatar,
        created_at: date,
        created_by: account.id,
        status: WorkspaceStatus.Active,
        max_file_size: config.workspace.maxFileSize,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    const user = await tx
      .insertInto('users')
      .values({
        id: userId,
        account_id: account.id,
        workspace_id: workspaceId,
        role: 'owner',
        name: account.name,
        email: account.email,
        avatar: account.avatar,
        created_at: date,
        created_by: account.id,
        status: UserStatus.Active,
        max_file_size: '0',
        storage_limit: '0',
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    if (onCreated) {
      initialSpaceResult = await persistNodeCreation(tx, initialSpace);
      if (!initialSpaceResult)
        throw new Error('Could not initialize Workspace Home.');
      await onCreated(tx, { workspaceId, userId, spaceId });
    }
    return { workspace, user, created: true };
  });
  if (membership === null || typeof membership === 'string') return membership;
  const { workspace, user, created } = membership;
  const output: WorkspaceOutput = {
    id: workspace.id,
    kind: workspace.kind ?? undefined,
    name: workspace.name,
    description: workspace.description,
    avatar: workspace.avatar,
    status: workspace.status,
    user: {
      id: user.id,
      accountId: user.account_id,
      role: user.role,
    },
  };
  if (!created) return output;

  let createSpaceOutput: boolean;
  if (onCreated) {
    const result = initialSpaceResult as Awaited<
      ReturnType<typeof persistNodeCreation>
    >;
    if (!result) throw new Error('Missing initialized Home.');
    eventBus.publish({
      type: 'node.created',
      nodeId: spaceId,
      rootId: spaceId,
      workspaceId,
    });
    for (const collaboration of result.createdCollaborations) {
      eventBus.publish({
        type: 'collaboration.created',
        collaboratorId: collaboration.collaborator_id,
        nodeId: spaceId,
        workspaceId,
      });
    }
    createSpaceOutput = true;
  } else {
    createSpaceOutput = await createNode(initialSpace);
  }

  if (createSpaceOutput) {
    const pageId = generateId(IdType.Page);
    await createNode({
      nodeId: pageId,
      rootId: spaceId,
      attributes: {
        type: 'page',
        name: 'Welcome',
        parentId: spaceId,
      },
      userId: userId,
      workspaceId: workspaceId,
    });

    await createDocument({
      content: {
        type: 'rich_text',
        blocks: generateWelcomePageBlocks(pageId),
      },
      nodeId: pageId,
      userId: userId,
      workspaceId: workspaceId,
    });

    if (config.chat.enabled) {
      const channelId = generateId(IdType.Channel);
      await createNode({
        nodeId: channelId,
        rootId: spaceId,
        attributes: {
          type: 'channel',
          name: 'Discussions',
          parentId: spaceId,
        },
        userId: userId,
        workspaceId: workspaceId,
      });

      const messageId = generateId(IdType.Message);
      await createNode({
        nodeId: messageId,
        rootId: spaceId,
        attributes: {
          type: 'message',
          parentId: channelId,
          subtype: 'standard',
          content: generateInitialMessageBlocks(messageId),
        },
        userId: userId,
        workspaceId: workspaceId,
      });
    }
  }

  eventBus.publish({
    type: 'workspace.created',
    workspaceId: workspaceId,
  });

  eventBus.publish({
    type: 'user.created',
    userId: userId,
    workspaceId: workspaceId,
    accountId: account.id,
  });

  return output;
};

export const createDefaultWorkspace = async (
  account: SelectAccount
): Promise<WorkspaceOutput | null> => {
  const input: WorkspaceCreateInput = {
    name: `${account.name}'s Workspace`,
    description: 'This is your personal workspace.',
    avatar: '',
  };

  const result = await createWorkspace(account, input, { onSignIn: true });
  return result === 'personal-limit' ? null : result;
};
