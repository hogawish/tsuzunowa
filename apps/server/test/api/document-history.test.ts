import { sql } from 'kysely';
import { afterAll, expect, it } from 'vitest';

import { generateId, IdType, type DocumentContent } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { expireDocumentHistory } from '@colanode/server/lib/document-history-retention';
import { createDocument, updateDocument } from '@colanode/server/lib/documents';
import { createNode } from '@colanode/server/lib/nodes';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  createAccount,
  createDevice,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();
afterAll(() => app.close());

it('captures, authorizes and expires document history after 30 days', async () => {
  const ownerAccount = await createAccount();
  const editorAccount = await createAccount();
  const workspace = await createWorkspace({ createdBy: ownerAccount.id });
  const owner = await createUser({
    account: ownerAccount,
    role: 'owner',
    workspaceId: workspace.id,
  });
  const editor = await createUser({
    account: editorAccount,
    role: 'collaborator',
    workspaceId: workspace.id,
  });
  const headers = buildAuthHeader(
    (await createDevice({ accountId: editorAccount.id })).token
  );
  const rootId = generateId(IdType.Space);
  const nodeId = generateId(IdType.Page);
  const base = { rootId, userId: owner.id, workspaceId: workspace.id };
  const space = {
    type: 'space',
    name: 'Drafts',
    visibility: 'private',
    collaborators: { [owner.id]: 'admin', [editor.id]: 'editor' },
  } as const;

  expect(await createNode({ ...base, nodeId: rootId, attributes: space })).toBe(
    true
  );
  expect(
    await createNode({
      ...base,
      nodeId,
      attributes: { type: 'page', name: 'Draft', parentId: rootId },
    })
  ).toBe(true);
  const content = (text: string): DocumentContent => ({
    type: 'rich_text',
    blocks: {
      paragraph: {
        id: 'paragraph',
        index: 'a0',
        parentId: nodeId,
        type: 'paragraph',
        content: [{ type: 'text', text }],
      },
    },
  });
  await createDocument({ ...base, nodeId, content: content('before') });
  await updateDocument({
    ...base,
    documentId: nodeId,
    updater: () => content('after'),
  });

  const url = `/client/v1/workspaces/${workspace.id}/document-history/${nodeId}`;
  const listing = await app.inject({ url, headers });
  expect(listing.statusCode).toBe(200);
  expect(listing.headers['cache-control']).toBe('private, no-store');
  const versions = listing.json().versions;
  expect(versions).toHaveLength(1);
  const liveRevision = versions[0].revision as string;
  const expiredRevision = (BigInt(liveRevision) + 1n).toString();
  await database
    .updateTable('document_history')
    .set({
      captured_at: sql<Date>`statement_timestamp() - interval '719 hours'`,
    })
    .where('document_id', '=', nodeId)
    .where('revision', '=', liveRevision)
    .execute();
  await database
    .insertInto('document_history')
    .values({
      document_id: nodeId,
      revision: expiredRevision,
      captured_at: sql<Date>`statement_timestamp() - interval '720 hours'`,
      content: JSON.stringify(content('expired')),
    })
    .execute();

  const currentListing = await app.inject({ url, headers });
  expect(currentListing.statusCode).toBe(200);
  expect(
    currentListing
      .json()
      .versions.map((row: { revision: string }) => row.revision)
  ).toEqual([liveRevision]);
  for (const query of [
    `from=${expiredRevision}&to=current`,
    `from=${liveRevision}&to=${expiredRevision}`,
  ]) {
    expect(
      (await app.inject({ url: `${url}?${query}`, headers })).statusCode
    ).toBe(404);
  }

  await expireDocumentHistory();
  const stored = await database
    .selectFrom('document_history')
    .select('revision')
    .where('document_id', '=', nodeId)
    .execute();
  expect(stored).toEqual([{ revision: liveRevision }]);

  const compareUrl = `${url}?from=${liveRevision}&to=current`;
  const response = await app.inject({ url: compareUrl, headers });
  expect(response.statusCode).toBe(200);
  expect(response.json().comparison).toEqual([
    {
      id: 'paragraph',
      kind: 'changed',
      before: { type: 'paragraph', text: 'before' },
      after: { type: 'paragraph', text: 'after' },
    },
  ]);

  await database
    .updateTable('nodes')
    .set({
      attributes: JSON.stringify({
        ...space,
        collaborators: { [owner.id]: 'admin', [editor.id]: 'viewer' },
      }),
    })
    .where('id', '=', rootId)
    .execute();
  expect((await app.inject({ url, headers })).statusCode).toBe(404);
  expect((await app.inject({ url: compareUrl, headers })).statusCode).toBe(404);

  await database
    .updateTable('nodes')
    .set({ attributes: JSON.stringify(space) })
    .where('id', '=', rootId)
    .execute();
  expect((await app.inject({ url: compareUrl, headers })).statusCode).toBe(200);
});
