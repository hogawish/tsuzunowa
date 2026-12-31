import { generateId, IdType, type NodeAttributes } from '@colanode/core';
import { createExportReader } from '@colanode/ui/lib/transfer/client';
import {
  collectWorkspace,
  type SpaceSource,
  writeTransfer,
} from '@colanode/ui/lib/transfer/collect';

import { FakeWorkspaceMoves } from './library-moves';
import { TransferWorkspace } from './transfer-workspace';

/** A small library: two spaces, one of them empty, and an attachment. */
export const buildLibrary = async () => {
  const owner = { id: generateId(IdType.User), name: 'Me', email: 'l@x.test' };
  const source = new TransferWorkspace(
    generateId(IdType.Workspace),
    'http://tauri.localhost',
    [owner]
  );
  const [home, empty] = [generateId(IdType.Space), generateId(IdType.Space)];
  const page = source.create(IdType.Page, {
    type: 'page',
    parentId: home!,
    name: 'Plans',
  });
  const photo = source.addFile(page, 'photo.bin', 'photo bytes');
  const line = generateId(IdType.Block);
  source.setBody(page, {
    [line]: {
      id: line,
      type: 'paragraph',
      parentId: page,
      index: 'a0',
      content: [{ type: 'text', text: 'Hello' }],
    },
    [photo]: { id: photo, type: 'file', parentId: page, index: 'a1' },
  });
  const field = generateId(IdType.Field);
  const database = source.create(IdType.Database, {
    type: 'database',
    parentId: home!,
    name: 'Tasks',
    fields: {
      [field]: { id: field, type: 'collaborator', name: 'Who', index: 'a0' },
    },
  } as NodeAttributes);
  source.create(IdType.Record, {
    type: 'record',
    parentId: database,
    databaseId: database,
    name: 'Paint',
    fields: { [field]: { type: 'string_array', value: [owner.id] } },
  });
  const spaces: SpaceSource[] = [
    {
      id: home!,
      name: 'Home',
      description: 'What I write down',
      children: [{ id: page, index: 'a0' }],
      pages: [
        { id: page, name: 'Plans', kind: 'page' },
        { id: database, name: 'Tasks', kind: 'database' },
      ],
    },
    { id: empty!, name: 'Empty', children: [], pages: [] },
  ];
  source.connect();
  const draft = await collectWorkspace(spaces, {
    ...createExportReader('me', 'account'),
    source: { origin: source.origin, workspaceId: source.id },
  });
  const { blob } = await writeTransfer(draft, {
    includeEmails: false,
    readFile: async (id) =>
      new Blob([source.bytes.get(id) as Uint8Array<ArrayBuffer>]),
    readIcon: async () => null,
  });
  const moves = new FakeWorkspaceMoves(
    new Uint8Array(await blob.arrayBuffer()),
    { source: 'library', nodes: 5, files: 1, fileBytes: 11 }
  );
  return { source, moves, home: home!, empty: empty!, page, field };
};
