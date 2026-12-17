import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  generateId,
  IdType,
  notionLinkedRepairResultSchema,
  richTextContentSchema,
  type NodeAttributes,
  type RichTextContent,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import * as documents from '@colanode/server/lib/documents';
import { createNode, updateNode } from '@colanode/server/lib/nodes';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  createAccount,
  createDevice,
  createFileNode,
  createPageNode,
  createSpaceNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();
beforeAll(() => app.ready());
afterAll(() => app.close());

async function fixture() {
  const account = await createAccount();
  const workspace = await createWorkspace({ createdBy: account.id });
  const user = await createUser({
    account,
    workspaceId: workspace.id,
    role: 'owner',
  });
  const { token } = await createDevice({ accountId: account.id });
  const scope = { workspaceId: workspace.id, userId: user.id };
  const pageRoot = await createSpaceNode(scope);
  const sourceRoot = await createSpaceNode(scope);
  const pageId = await createPageNode({
    ...scope,
    rootId: pageRoot,
    parentId: pageRoot,
  });
  const oldCopyId = generateId(IdType.Database);
  const sourceDatabaseId = generateId(IdType.Database);
  const fieldId = generateId(IdType.Field);
  const hiddenFieldId = generateId(IdType.Field);
  const copiedFieldId = generateId(IdType.Field);
  const optionId = generateId(IdType.SelectOption);
  const oldRecordId = generateId(IdType.Record);
  const rowIds = [
    generateId(IdType.Record),
    generateId(IdType.Record),
    generateId(IdType.Record),
  ];
  const blockId = generateId(IdType.Block);
  const otherBlockId = generateId(IdType.Block);
  const node = async (
    nodeId: string,
    rootId: string,
    attributes: NodeAttributes
  ) => {
    expect(await createNode({ ...scope, nodeId, rootId, attributes })).toBe(
      true
    );
  };
  await node(oldCopyId, pageRoot, {
    type: 'database',
    name: 'Frozen ZIP copy',
    parentId: pageId,
    fields: {
      [copiedFieldId]: {
        id: copiedFieldId,
        type: 'text',
        name: 'Status',
        index: 'a0',
      },
    },
  });
  await node(sourceDatabaseId, sourceRoot, {
    type: 'database',
    name: 'Original typed database',
    parentId: sourceRoot,
    nameField: { name: 'Task' },
    fields: {
      [fieldId]: {
        id: fieldId,
        type: 'select',
        name: 'Status',
        index: 'a0',
        options: {
          [optionId]: {
            id: optionId,
            name: 'Ready',
            index: 'a0',
            color: 'blue',
          },
        },
      },
      [hiddenFieldId]: {
        id: hiddenFieldId,
        type: 'text',
        name: 'Note',
        index: 'a1',
      },
    },
  });
  for (const [index, id] of rowIds.entries()) {
    await node(id, sourceRoot, {
      type: 'record',
      name: 'Task ' + index,
      parentId: sourceDatabaseId,
      databaseId: sourceDatabaseId,
      fields: { [fieldId]: { type: 'string', value: optionId } },
    });
  }
  await node(oldRecordId, pageRoot, {
    type: 'record',
    name: 'Task 0',
    parentId: oldCopyId,
    databaseId: oldCopyId,
    fields: { [copiedFieldId]: { type: 'text', value: 'Ready' } },
  });
  const fileId = await createFileNode({
    ...scope,
    parentId: pageId,
    rootId: pageRoot,
    size: 24,
    name: 'unaltered-attachment.txt',
  });
  const attachmentBlockId = generateId(IdType.Block);
  const content: RichTextContent = {
    type: 'rich_text',
    blocks: {
      [attachmentBlockId]: {
        type: 'file',
        id: attachmentBlockId,
        parentId: pageId,
        index: 'a2',
        attrs: { id: fileId },
      },
      [blockId]: {
        type: 'database',
        id: blockId,
        parentId: pageId,
        index: 'a1',
        attrs: { id: oldCopyId, inline: true },
      },
      [otherBlockId]: {
        type: 'paragraph',
        id: otherBlockId,
        parentId: pageId,
        index: 'a0',
        content: [{ type: 'text', text: 'Keep this paragraph' }],
      },
    },
  };
  await documents.createDocument({ ...scope, nodeId: pageId, content });
  const unrelated = await createPageNode({
    ...scope,
    rootId: pageRoot,
    parentId: pageRoot,
    name: 'Unrelated',
  });
  const candidate = {
    pageId,
    blockId,
    oldCopyId,
    sourceDatabaseId,
    name: 'ZIP selection',
    selection: 'exported-row-snapshot',
    rows: [
      { id: rowIds[1]!, name: 'Task 1' },
      { id: rowIds[0]!, name: 'Task 0' },
    ],
    columns: [
      { id: 'name', name: 'Task', width: 220 },
      { id: fieldId, name: 'Status', type: 'select', width: 125 },
    ],
  };
  const send = (
    operation: 'preview' | 'apply',
    payload: object,
    credential = token
  ) =>
    app.inject({
      method: 'POST',
      url:
        '/client/v1/workspaces/' +
        workspace.id +
        '/notion-repairs/linked-view/' +
        operation,
      headers: buildAuthHeader(credential),
      payload,
    });
  const savedPage = () =>
    database
      .selectFrom('documents')
      .selectAll()
      .where('id', '=', pageId)
      .executeTakeFirstOrThrow();
  const savedViews = () =>
    database
      .selectFrom('nodes')
      .selectAll()
      .where('type', '=', 'database_view')
      .where('parent_id', '=', sourceDatabaseId)
      .execute();
  const originalNodes = () =>
    database
      .selectFrom('nodes')
      .selectAll()
      .where('id', 'in', [
        unrelated,
        fileId,
        oldCopyId,
        oldRecordId,
        sourceDatabaseId,
        ...rowIds,
      ])
      .orderBy('id')
      .execute();
  const counts = async () => ({
    views: (await savedViews()).length,
    updates: (
      await database
        .selectFrom('document_updates')
        .select(({ fn }) => fn.countAll<number>().as('count'))
        .where('document_id', '=', pageId)
        .executeTakeFirstOrThrow()
    ).count,
  });

  const readersDevice = await createDevice({ accountId: account.id });
  const readFromOtherDevice = () =>
    app.inject({
      method: 'GET',
      url:
        '/client/v1/workspaces/' +
        workspace.id +
        '/bodies/' +
        pageId +
        '/snapshot?view=content',
      headers: buildAuthHeader(readersDevice.token),
    });

  return {
    ...scope,
    readFromOtherDevice,
    token,
    pageRoot,
    sourceRoot,
    savedPage,
    savedViews,
    candidate,
    send,
    counts,
    content,
    originalNodes,
    otherBlockId,
  };
}

describe('Notion Linked DB partial repair', () => {
  it('previews read-only, atomically saves one selection, and reads back concurrent replays', async () => {
    const f = await fixture();
    const before = await f.savedPage();
    const initialCounts = await f.counts();
    const nodes = await f.originalNodes();
    const preview = await f.send('preview', f.candidate);
    expect(preview.statusCode, preview.body).toBe(200);
    const ready = notionLinkedRepairResultSchema.parse(preview.json());
    expect(ready.status).toBe('ready');
    expect(ready.documentRevision).toBe(before.revision);
    expect(ready.view.recordIds).toEqual(f.candidate.rows.map(({ id }) => id));
    expect(ready.view.manualRowOrder).toEqual(ready.view.recordIds);
    expect(await f.savedPage()).toEqual(before);
    expect(await f.counts()).toEqual(initialCounts);

    const approved = { candidate: f.candidate, approval: ready.approval };
    const writes = await Promise.all([
      f.send('apply', approved),
      f.send('apply', approved),
    ]);
    expect(
      writes.map((response) => response.statusCode),
      writes.map((response) => response.body).join('\n')
    ).toEqual([200, 200]);
    expect(writes.map((response) => response.json().status).sort()).toEqual([
      'already-applied',
      'applied',
    ]);

    const after = await f.savedPage();
    const state = richTextContentSchema.parse(after.content);
    expect(after.revision).not.toBe(before.revision);
    expect(state.blocks).toEqual({
      ...f.content.blocks,
      [f.candidate.blockId]: {
        ...f.content.blocks[f.candidate.blockId],
        attrs: {
          id: f.candidate.oldCopyId,
          inline: true,
          sourceDatabaseId: f.candidate.sourceDatabaseId,
          sourceViewId: ready.viewId,
        },
      },
    });
    expect(
      (await f.savedViews()).map(({ id, attributes }) => ({ id, attributes }))
    ).toEqual([{ id: ready.viewId, attributes: ready.view }]);
    expect(await f.originalNodes()).toEqual(nodes);
    const secondDevice = await f.readFromOtherDevice();
    expect(secondDevice.statusCode, secondDevice.body).toBe(200);
    expect(secondDevice.json()).toMatchObject({
      revision: after.revision,
      content: state,
    });
    expect(Number((await f.counts()).updates)).toBe(
      Number(initialCounts.updates) + 1
    );

    const readback = await f.send('preview', f.candidate);
    expect(readback.statusCode, readback.body).toBe(200);
    expect(readback.json()).toMatchObject({
      status: 'already-applied',
      documentRevision: after.revision,
      viewId: ready.viewId,
    });
    expect((await f.send('apply', approved)).json().status).toBe(
      'already-applied'
    );
    expect(await f.savedPage()).toEqual(after);
    expect((await f.savedViews()).length).toBe(1);
  });

  it('refuses approval when the document changes after the preview', async () => {
    const f = await fixture();
    const preview = await f.send('preview', f.candidate);
    expect(preview.statusCode, preview.body).toBe(200);
    await documents.updateDocument({
      workspaceId: f.workspaceId,
      userId: f.userId,
      documentId: f.candidate.pageId,
      updater: (current) => {
        const data = richTextContentSchema.parse(current);
        data.blocks[f.otherBlockId]!.content = [
          { type: 'text', text: 'Concurrent edit' },
        ];
        return data;
      },
    });
    const edited = await f.savedPage();
    const counts = await f.counts();
    const response = await f.send('apply', {
      candidate: f.candidate,
      approval: preview.json().approval,
    });
    expect(response.statusCode, response.body).toBe(409);
    expect(await f.savedPage()).toEqual(edited);
    expect(await f.counts()).toEqual(counts);
    expect(counts.views).toBe(0);
  });

  it('rolls back the staged view if saving the document fails', async () => {
    const f = await fixture();
    const preview = await f.send('preview', f.candidate);
    expect(preview.statusCode, preview.body).toBe(200);
    const before = await f.savedPage();
    const counts = await f.counts();
    const approved = {
      candidate: f.candidate,
      approval: preview.json().approval,
    };
    const failSave = vi
      .spyOn(documents, 'persistDocumentUpdate')
      .mockRejectedValueOnce(new Error('Synthetic document write failure'));
    try {
      expect((await f.send('apply', approved)).statusCode).toBe(500);
    } finally {
      failSave.mockRestore();
    }
    expect(await f.savedPage()).toEqual(before);
    expect(await f.counts()).toEqual(counts);
    expect((await f.send('apply', approved)).json().status).toBe('applied');
    expect((await f.savedViews()).length).toBe(1);
  });

  it.each(['pageRoot', 'sourceRoot'] as const)(
    'refuses approval when the edit grant on %s is removed',
    async (root) => {
      const f = await fixture();
      const other = await createAccount();
      const editor = await createUser({
        account: other,
        workspaceId: f.workspaceId,
        role: 'collaborator',
      });
      const { token } = await createDevice({ accountId: other.id });
      const grant = async (nodeId: string, role: 'editor' | 'viewer') =>
        updateNode({
          nodeId,
          workspaceId: f.workspaceId,
          userId: f.userId,
          updater: (node) =>
            node.type === 'space'
              ? {
                  ...node,
                  collaborators: { ...node.collaborators, [editor.id]: role },
                }
              : null,
        });
      expect(await grant(f.pageRoot, 'editor')).toBe(true);
      expect(await grant(f.sourceRoot, 'editor')).toBe(true);
      const preview = await f.send('preview', f.candidate, token);
      expect(preview.statusCode, preview.body).toBe(200);
      expect(await grant(f[root], 'viewer')).toBe(true);
      const before = await f.savedPage();
      const counts = await f.counts();
      const response = await f.send(
        'apply',
        { candidate: f.candidate, approval: preview.json().approval },
        token
      );
      expect(response.statusCode, response.body).toBe(403);
      expect(await f.savedPage()).toEqual(before);
      expect(await f.counts()).toEqual(counts);
    }
  );
});
