import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';

import {
  generateId,
  getNodeModel,
  IdType,
  TRANSFER_ORIGIN_KEY,
} from '@colanode/core';
import { createExportReader } from '@colanode/ui/lib/transfer/client';
import {
  collectWorkspace,
  type SpaceSource,
  writeTransfer,
} from '@colanode/ui/lib/transfer/collect';
import type { TransferManifest } from '@colanode/ui/lib/transfer/format';
import { createFixedId } from '@colanode/ui/lib/transfer/ids';
import { planTransfer } from '@colanode/ui/lib/transfer/plan';
import { readTransfer } from '@colanode/ui/lib/transfer/read';

import { alice, block, setContent, text } from '../helpers/transfer-source';
import { TransferWorkspace } from '../helpers/transfer-workspace';

const buildSpaces = () => {
  const source = new TransferWorkspace(
    generateId(IdType.Workspace),
    'https://old.example.test',
    [alice]
  );
  const [home, work, empty] = [1, 2, 3].map(() => generateId(IdType.Space));
  const page = (parentId: string, name: string) =>
    source.create(IdType.Page, { type: 'page', parentId, name });
  const first = page(home!, 'First');
  const second = page(home!, 'Second');
  const shared = page(work!, 'Shared');
  const inner = page(first, 'Inner');
  const people = source.create(IdType.Database, {
    type: 'database',
    parentId: work!,
    name: 'People',
    fields: {},
  });
  const person = source.create(IdType.Record, {
    type: 'record',
    parentId: people,
    databaseId: people,
    name: 'Somebody',
    fields: {},
  });
  const field = generateId(IdType.Field);
  const tasks = source.create(IdType.Database, {
    type: 'database',
    parentId: home!,
    name: 'Tasks',
    fields: {
      [field]: {
        id: field,
        type: 'relation',
        name: 'Who',
        index: 'a0',
        databaseId: people,
      },
    },
  });
  source.create(IdType.Record, {
    type: 'record',
    parentId: tasks,
    databaseId: tasks,
    name: 'Task',
    fields: { [field]: { type: 'string_array', value: [person] } },
  });
  const named = (id: string) => ({
    id,
    name: (source.nodes.get(id) as { name: string }).name,
    kind: source.nodes.get(id)!.type as 'page' | 'database',
  });
  const spaces: SpaceSource[] = [
    {
      id: home!,
      name: 'Home',
      description: 'What I write down',
      tags: ['mine'],
      children: [
        { id: second, index: 'a0' },
        { id: first, index: 'a1' },
        { id: tasks, index: 'a2', archived: true },
        { id: generateId(IdType.Page), index: 'a3' },
      ],
      pageReferences: [shared],
      pages: [first, second, tasks].map(named),
    },
    {
      id: work!,
      name: 'Work',
      children: [],
      pages: [shared, people].map(named),
    },
    { id: empty!, name: 'Empty', children: [], pages: [] },
  ];
  return { source, spaces, first, second, shared, inner, tasks, people, field };
};
type Source = ReturnType<typeof buildSpaces>;

const write = async (
  { source }: Source,
  spaces: SpaceSource[],
  limits?: { nodes: number }
) => {
  source.connect();
  const reader = createExportReader('me', 'account');
  const draft = await collectWorkspace(spaces, {
    ...reader,
    limits,
    source: { origin: source.origin, workspaceId: source.id },
  });
  const { blob } = await writeTransfer(draft, {
    includeEmails: false,
    readFile: async () => new Blob(),
    readIcon: async () => null,
  });
  return new Uint8Array(await blob.arrayBuffer());
};
const plan = (manifest: TransferManifest) =>
  planTransfer(manifest, {
    parentId: '',
    ownerId: 'owner',
    workspaceId: 'target',
    people: new Map(),
    existing: new Set(),
    newId: createFixedId('seed', manifest.exportedAt),
    sourceHasNoAddress: true,
  });

describe('a file with a whole workspace', () => {
  it('brings its spaces, what is in them and what joins them', async () => {
    const made = buildSpaces();
    const { source, spaces, first, second, shared, inner, people, field } =
      made;
    setContent(source, first, [
      block('page', undefined, { id: inner }),
      block('paragraph', [
        text('there', {
          type: 'link',
          attrs: { href: `${source.origin}/${source.id}/${shared}` },
        }),
      ]),
    ]);
    const { manifest } = readTransfer(await write(made, spaces), {
      isWorkspace: true,
    });
    expect(manifest.version).toBe(2);
    expect(manifest.nodes.map(({ name }) => name)).toEqual([
      'Second',
      'First',
      'Inner',
      'Tasks',
      'Task',
      'Shared',
      'People',
      'Somebody',
    ]);
    expect(manifest.outside).toEqual([]);

    const planned = plan(manifest);
    expect(planned.notes).toEqual([]);
    const idOf = new Map(
      [...planned.spaces, ...planned.items].map(({ id, source }) => [
        source.id,
        id,
      ])
    );
    const [home, work, empty] = planned.spaces;
    expect(home!.attributes).toEqual({
      type: 'space',
      name: 'Home',
      description: 'What I write down',
      tags: ['mine'],
      metadata: { [TRANSFER_ORIGIN_KEY]: spaces[0]!.id },
      visibility: 'private',
      collaborators: { owner: 'admin' },
      children: Object.fromEntries(
        [
          { id: idOf.get(second)!, index: 'a0' },
          { id: idOf.get(first)!, index: 'a1' },
          { id: idOf.get(made.tasks)!, index: 'a2', archived: true },
        ].map((child) => [child.id, child])
      ),
      pageReferences: { [idOf.get(shared)!]: true },
    });
    expect(empty!.attributes).not.toHaveProperty('children');
    for (const { attributes } of planned.spaces)
      expect(
        getNodeModel('space').attributesSchema.safeParse(attributes).success
      ).toBe(true);
    const parentOf = (id: string) =>
      planned.items.find((item) => item.source.id === id)!.parentId;
    expect(parentOf(first)).toBe(home!.id);
    expect(parentOf(shared)).toBe(work!.id);
    expect(parentOf(inner)).toBe(idOf.get(first));

    const relation = planned.items.find(
      ({ source }) => source.id === made.tasks
    )!.attributes;
    expect(
      Object.values((relation as { fields: object }).fields)
    ).toMatchObject([{ type: 'relation', databaseId: idOf.get(people) }]);
    expect(field).toBeTruthy();
    const body = planned.items.find(({ source }) => source.id === first)!
      .buildBody!(new Map());
    expect(body.notes).toEqual([]);
    expect(JSON.stringify(body.blocks)).toContain(idOf.get(shared));

    // The same file gives the same ids, or a move could not go on.
    expect(plan(manifest).spaces).toEqual(planned.spaces);
  });

  it('can hold nothing but spaces', async () => {
    const made = buildSpaces();
    const bytes = await write(made, [made.spaces[2]!]);
    const { manifest } = readTransfer(bytes, { isWorkspace: true });
    expect(plan(manifest)).toMatchObject({ items: [], notes: [] });
    expect(() =>
      planTransfer(manifest, {
        parentId: '',
        workspaceId: 'target',
        people: new Map(),
        existing: new Set(),
      })
    ).toThrow('Nobody');
  });

  it('counts the spaces as well', async () => {
    const made = buildSpaces();
    await write(made, made.spaces, { nodes: 11 });
    await expect(write(made, made.spaces, { nodes: 10 })).rejects.toThrow(
      'more than'
    );
  });

  it('is read only by what asked for one, and only when it is whole', async () => {
    const made = buildSpaces();
    const bytes = await write(made, made.spaces);
    expect(() => readTransfer(bytes)).toThrow('holds a whole workspace');
    const page = (await made.source.export(made.first)).bytes;
    expect(() => readTransfer(page, { isWorkspace: true })).toThrow('format 1');

    const change = (work: (manifest: TransferManifest) => void) => {
      const files = unzipSync(bytes);
      const manifest = JSON.parse(strFromU8(files['tsuzunowa.json']!));
      work(manifest);
      files['tsuzunowa.json'] = strToU8(JSON.stringify(manifest));
      return () => readTransfer(zipSync(files), { isWorkspace: true });
    };
    expect(change(() => {})).not.toThrow();
    expect(change((m) => void delete m.spaces)).toThrow('damaged');
    expect(change((m) => void m.spaces!.push(m.spaces![0]!))).toThrow(
      'the same id'
    );
    expect(change((m) => void (m.nodes[0]!.parentId = null))).toThrow(
      'before the one it is in'
    );
    expect(
      change((m) => {
        const row = m.nodes.find(({ kind }) => kind === 'record')!;
        row.parentId = m.spaces![0]!.id;
      })
    ).toThrow('not in a database');
  });
});
