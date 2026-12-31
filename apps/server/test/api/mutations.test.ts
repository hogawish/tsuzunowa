import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';

import {
  IdType,
  MutationStatus,
  generateId,
  richTextContentSchema,
  type RichTextContent,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import { createDocument, updateDocument } from '@colanode/server/lib/documents';
import { jobService } from '@colanode/server/services/job-service';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  buildCreateNodeMutation,
  createAccount,
  createDevice,
  createPageNode,
  createSpaceNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();

beforeAll(async () => {
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

describe('mutation idempotency', () => {
  it('returns CREATED then OK for repeated node.create', async () => {
    const account = await createAccount({
      email: 'mutations@example.com',
      password: 'Password123!',
    });

    const workspace = await createWorkspace({
      createdBy: account.id,
    });

    const user = await createUser({
      workspaceId: workspace.id,
      account,
      role: 'owner',
    });

    const { token } = await createDevice({ accountId: account.id });

    const nodeId = generateId(IdType.Space);
    const mutation = buildCreateNodeMutation({
      nodeId,
      attributes: {
        type: 'space',
        name: 'Idempotent Space',
        visibility: 'private',
        collaborators: {
          [user.id]: 'admin',
        },
      },
    });

    const secondMutation = {
      ...mutation,
      id: generateId(IdType.Mutation),
    };

    const response = await app.inject({
      method: 'POST',
      url: `/client/v1/workspaces/${workspace.id}/mutations`,
      headers: buildAuthHeader(token),
      payload: {
        mutations: [mutation, secondMutation],
      },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { results: { status: number }[] };

    expect(body.results[0]?.status).toBe(MutationStatus.CREATED);
    expect(body.results[1]?.status).toBe(MutationStatus.OK);
  });

  it('discards rejected edits and preserves independent writes when reusing a document state', async () => {
    const account = await createAccount({
      email: 'document-cache@example.com',
    });
    const workspace = await createWorkspace({ createdBy: account.id });
    const user = await createUser({
      workspaceId: workspace.id,
      account,
      role: 'owner',
    });
    const { token } = await createDevice({ accountId: account.id });
    const rootId = await createSpaceNode({
      workspaceId: workspace.id,
      userId: user.id,
    });
    const pageId = await createPageNode({
      workspaceId: workspace.id,
      userId: user.id,
      parentId: rootId,
      rootId,
    });
    const client = new YDoc();
    const append = (
      content: RichTextContent,
      text: string,
      index: string
    ): RichTextContent => {
      const id = generateId(IdType.Block);
      return {
        type: 'rich_text',
        blocks: {
          ...content.blocks,
          [id]: {
            id,
            parentId: pageId,
            index,
            type: 'paragraph',
            content: [{ type: 'text', text }],
          },
        },
      };
    };
    const createMutation = (text: string, index: string, source = client) => {
      const createdAt = new Date().toISOString();
      const delta = source.update(
        richTextContentSchema,
        append(source.getObject<RichTextContent>(), text, index)
      );
      expect(delta).not.toBeNull();
      return {
        id: generateId(IdType.Mutation),
        createdAt,
        type: 'document.update',
        data: {
          documentId: pageId,
          updateId: generateId(IdType.Update),
          createdAt,
          data: encodeState(delta!),
        },
      };
    };
    const submit = async (
      mutation: ReturnType<typeof createMutation>,
      expected = MutationStatus.OK
    ) => {
      const result = await app.inject({
        method: 'POST',
        url: `/client/v1/workspaces/${workspace.id}/mutations`,
        headers: buildAuthHeader(token),
        payload: { mutations: [mutation] },
      });
      expect(result.statusCode).toBe(200);
      expect(result.json().results[0].status).toBe(expected);
    };

    await submit(createMutation('first', 'a0'));
    await submit(createMutation('second', 'a1'));

    const rejected = createMutation(
      'never committed',
      'a2',
      new YDoc(client.getState())
    );
    const invalid = new YDoc(client.getState()).update(
      z.object({ type: z.string() }),
      { type: 'invalid-document-type' }
    );
    expect(invalid).not.toBeNull();
    await submit(
      { ...rejected, data: { ...rejected.data, data: encodeState(invalid!) } },
      MutationStatus.BAD_REQUEST
    );
    await submit(createMutation('after schema rejection', 'a2'));

    const otherPage = await createPageNode({
      workspaceId: workspace.id,
      userId: user.id,
      parentId: rootId,
      rootId,
    });
    await createDocument({
      nodeId: otherPage,
      workspaceId: workspace.id,
      userId: user.id,
      content: { type: 'rich_text', blocks: {} },
    });
    const conflicting = await database
      .selectFrom('document_updates')
      .select('id')
      .where('document_id', '=', otherPage)
      .executeTakeFirstOrThrow();
    await submit(
      { ...rejected, data: { ...rejected.data, updateId: conflicting.id } },
      MutationStatus.INTERNAL_SERVER_ERROR
    );
    await submit(createMutation('after database rollback', 'a3'));

    const before = await database
      .selectFrom('documents')
      .select('revision')
      .where('id', '=', pageId)
      .executeTakeFirstOrThrow();
    expect(
      await updateDocument({
        documentId: pageId,
        userId: user.id,
        workspaceId: workspace.id,
        expectedRevision: before.revision,
        updater: (body) => append(body, 'independent API write', 'a4'),
      })
    ).not.toBeNull();

    const third = createMutation('offline client write', 'a5');
    await submit(third);
    await submit({ ...third, id: generateId(IdType.Mutation) });

    const stored = await database
      .selectFrom('documents')
      .select('content')
      .where('id', '=', pageId)
      .executeTakeFirstOrThrow();
    const blocks = Object.values(
      richTextContentSchema.parse(stored.content).blocks
    );
    expect(blocks.map((block) => block.content?.[0]?.text).sort()).toEqual([
      'after database rollback',
      'after schema rejection',
      'first',
      'independent API write',
      'offline client write',
      'second',
    ]);
    const updates = await database
      .selectFrom('document_updates')
      .select('id')
      .where('document_id', '=', pageId)
      .execute();
    expect(updates).toHaveLength(6);
  });
});

describe('delete cascade', () => {
  it('creates a tombstone and schedules cleanup on node.delete', async () => {
    const account = await createAccount({
      email: 'delete@example.com',
    });

    const workspace = await createWorkspace({
      createdBy: account.id,
    });

    const user = await createUser({
      workspaceId: workspace.id,
      account,
      role: 'owner',
    });

    const { token } = await createDevice({ accountId: account.id });

    const rootId = await createSpaceNode({
      workspaceId: workspace.id,
      userId: user.id,
    });

    const pageId = await createPageNode({
      workspaceId: workspace.id,
      userId: user.id,
      parentId: rootId,
      rootId,
    });

    const addJobSpy = vi
      .spyOn(jobService, 'addJob')
      .mockResolvedValue(undefined);

    const deletedAt = new Date().toISOString();
    const response = await app.inject({
      method: 'POST',
      url: `/client/v1/workspaces/${workspace.id}/mutations`,
      headers: buildAuthHeader(token),
      payload: {
        mutations: [
          {
            id: generateId(IdType.Mutation),
            createdAt: deletedAt,
            type: 'node.delete',
            data: {
              nodeId: pageId,
              rootId,
              deletedAt,
            },
          },
        ],
      },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { results: { status: number }[] };
    expect(body.results[0]?.status).toBe(MutationStatus.OK);

    const deletedNode = await database
      .selectFrom('nodes')
      .selectAll()
      .where('id', '=', pageId)
      .executeTakeFirst();

    expect(deletedNode).toBeUndefined();

    const tombstone = await database
      .selectFrom('node_tombstones')
      .selectAll()
      .where('id', '=', pageId)
      .executeTakeFirst();

    expect(tombstone).not.toBeNull();
    expect(tombstone?.root_id).toBe(rootId);

    expect(addJobSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'node.clean',
        nodeId: pageId,
        parentId: rootId,
        workspaceId: workspace.id,
        userId: user.id,
      }),
      // An upload that is still running makes it fail.
      expect.objectContaining({ attempts: 12 })
    );

    addJobSpy.mockRestore();
  });
});
