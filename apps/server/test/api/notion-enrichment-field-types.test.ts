import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  generateId,
  IdType,
  type FieldAttributes,
  type NodeAttributes,
} from '@colanode/core';
import { createNode } from '@colanode/server/lib/nodes';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  createAccount,
  createDevice,
  createSpaceNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();
beforeAll(() => app.ready());
afterAll(() => app.close());

// The ZIP import guesses a column's type from its values, so a column that was
// empty in every row arrived as text. These routes give such a column the type
// Notion says it has — and refuse once a value has been written as text,
// because reading that value back in the new shape is nobody's job yet.
async function fixture(withValue: boolean) {
  const account = await createAccount();
  const workspace = await createWorkspace({ createdBy: account.id });
  const user = await createUser({
    account,
    workspaceId: workspace.id,
    role: 'owner',
  });
  const { token } = await createDevice({ accountId: account.id });
  const scope = { workspaceId: workspace.id, userId: user.id };
  const rootId = await createSpaceNode(scope);
  const node = async (type: IdType, attributes: NodeAttributes) => {
    const nodeId = generateId(type);
    expect(await createNode({ ...scope, nodeId, rootId, attributes })).toBe(
      true
    );
    return nodeId;
  };
  const stage: FieldAttributes = {
    id: generateId(IdType.Field),
    name: 'Stage',
    type: 'text',
    index: 'a1',
  };
  const databaseId = await node(IdType.Database, {
    type: 'database',
    name: 'Imported',
    parentId: rootId,
    fields: { [stage.id]: stage },
    nameField: { name: 'Name' },
  });
  await node(IdType.Record, {
    type: 'record',
    name: 'Row',
    parentId: databaseId,
    databaseId,
    fields: withValue ? { [stage.id]: { type: 'text', value: 'To do' } } : {},
  });
  const base =
    '/client/v1/workspaces/' +
    workspace.id +
    '/notion-enrichment/' +
    databaseId;
  return {
    stage,
    read: () =>
      app.inject({
        method: 'GET',
        url: base,
        headers: buildAuthHeader(token),
      }),
    retype: (payload: object) =>
      app.inject({
        method: 'PUT',
        url: base + '/fields/' + stage.id + '/type',
        headers: buildAuthHeader(token),
        payload,
      }),
  };
}

const asSelect = (stage: FieldAttributes): FieldAttributes => ({
  id: stage.id,
  name: stage.name,
  index: stage.index,
  type: 'select',
  options: {
    'so-1': { id: 'so-1', name: 'To do', color: 'gray', index: 'a0' },
  },
});

describe('notion enrichment field types', () => {
  it('reports which columns hold a value', async () => {
    const empty = await fixture(false);
    expect(empty.read().then((r) => r.json().usedFields)).resolves.toEqual([]);
    const filled = await fixture(true);
    const used = (await filled.read()).json().usedFields;
    expect(used).toEqual([filled.stage.id]);
  });

  it('gives an empty text column the type Notion says it has', async () => {
    const { stage, read, retype } = await fixture(false);
    const next = asSelect(stage);
    expect((await retype(next)).statusCode).toBe(204);
    const saved = (await read()).json().fields[stage.id];
    expect(saved).toEqual(next);
    // Running it twice has to leave the same database behind.
    expect((await retype(next)).statusCode).toBe(204);
    expect((await read()).json().fields[stage.id]).toEqual(next);
  });

  it('refuses once a value is written as text', async () => {
    const { stage, read, retype } = await fixture(true);
    expect((await retype(asSelect(stage))).statusCode).toBe(409);
    // The column is untouched, so the value is still readable.
    expect((await read()).json().fields[stage.id]).toEqual(stage);
  });

  it('refuses a rename, a move, and a type that reads the row itself', async () => {
    const { stage, read, retype } = await fixture(false);
    const next = asSelect(stage);
    expect((await retype({ ...next, name: 'Status' })).statusCode).toBe(409);
    expect((await retype({ ...next, index: 'a5' })).statusCode).toBe(409);
    // created_at reads when the row was made here, not the column, so a Notion
    // date moved into one would read as the day of the import.
    expect(
      (
        await retype({
          id: stage.id,
          name: stage.name,
          index: stage.index,
          type: 'created_at',
        })
      ).statusCode
    ).toBe(404);
    expect((await read()).json().fields[stage.id]).toEqual(stage);
  });
});
