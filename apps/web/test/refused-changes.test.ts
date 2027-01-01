import { createRequire } from 'node:module';
import type { SQLInputValue } from 'node:sqlite';

import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { Kysely, Migrator, SqliteDialect } from 'kysely';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { workspaceDatabaseMigrations } from '@colanode/client/databases/workspace/migrations';
import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace/schema';
import { buildMutationHandlerMap } from '@colanode/client/handlers/mutations';
import { buildQueryHandlerMap } from '@colanode/client/handlers/queries';
import { eventBus } from '@colanode/client/lib/event-bus';
import { keepUndoneChange } from '@colanode/client/lib/undone-changes';
import type { AppService } from '@colanode/client/services/app-service';
import { DocumentService } from '@colanode/client/services/workspaces/document-service';
import { KeptValueService } from '@colanode/client/services/workspaces/kept-value-service';
import { MutationService } from '@colanode/client/services/workspaces/mutation-service';
import { NodeReactionService } from '@colanode/client/services/workspaces/node-reaction-service';
import { NodeService } from '@colanode/client/services/workspaces/node-service';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import type { Event, LocalNode } from '@colanode/client/types';
import {
  BODY_FORM,
  type Block,
  generateId,
  getNodeModel,
  IdType,
  type Mutation,
  MutationStatus,
  type NodeAttributes,
  type PageAttributes,
  type RichTextContent,
  richTextContentSchema,
  type SpaceAttributes,
  type SyncDocumentUpdateData,
  type SyncNodeUpdateData,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';
import { useRefusedChanges } from '@colanode/ui/hooks/use-refused-changes';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

type Answer = (mutation: Mutation) => MutationStatus;
const accepts: Answer = () => MutationStatus.OK;
const refuses: Answer = () => MutationStatus.FORBIDDEN;

const paragraph = (page: string, id: string, text: string, index = 'a0') =>
  ({
    id,
    type: 'paragraph',
    parentId: page,
    index,
    content: [{ type: 'text', text }],
  }) as Block;
const body = (...blocks: Block[]): RichTextContent => ({
  type: 'rich_text',
  blocks: Object.fromEntries(blocks.map((block) => [block.id, block])),
});

/** This device: its database, its services and its notices are the real ones. */
const setup = async () => {
  const { DatabaseSync } = createRequire(import.meta.url)(
    'node:sqlite'
  ) as typeof import('node:sqlite');
  const sqlite = new DatabaseSync(':memory:');
  const database = new Kysely<WorkspaceDatabaseSchema>({
    dialect: new SqliteDialect({
      database: {
        prepare(sql) {
          const statement = sqlite.prepare(sql);
          return {
            reader: statement.columns().length > 0,
            run: (args) => statement.run(...(args as SQLInputValue[])),
            all: (args) => statement.all(...(args as SQLInputValue[])),
            iterate: (args) => statement.iterate(...(args as SQLInputValue[])),
          };
        },
        close: () => sqlite.close(),
      },
    }),
  });
  const migration = await new Migrator({
    db: database,
    provider: { getMigrations: async () => workspaceDatabaseMigrations },
  }).migrateToLatest();
  expect(migration.error).toBeUndefined();

  let answer = accepts;
  let isOnline = true;
  const taken: Mutation[] = [];
  const post = vi.fn(
    (_: string, { json }: { json: { mutations: Mutation[] } }) => ({
      json: async () => {
        // Changes that are sent without end would never let a test finish.
        if (!isOnline || post.mock.calls.length > 60)
          throw new Error('offline');
        return {
          results: json.mutations.map((mutation) => {
            const status = answer(mutation);
            if (status === MutationStatus.OK) taken.push(mutation);
            return { id: mutation.id, status };
          }),
        };
      },
    })
  );
  const workspace = {
    database,
    workspaceId: 'workspace',
    userId: 'member',
    accountId: 'account',
    role: 'owner',
    chatEnabled: true,
    syncOpenDocuments: false,
    fetchesNodeStates: false,
    canReadCachedNode: async () => true,
    account: {
      socket: { wake: () => undefined },
      id: 'account',
      token: 'token',
      server: { isAvailable: true, takesBodies: true },
      client: { post },
      app: { jobs: { addJob: vi.fn() } },
    },
    workspace: { name: 'Synthetic' },
    collaborations: { getGroupRoles: () => ({}) },
    files: { deleteFile: vi.fn() },
    nodeCounters: {
      checkCountersForCreatedNode: async () => {},
      checkCountersForDeletedNode: async () => {},
    },
  } as unknown as WorkspaceService;
  const nodes = new NodeService(workspace);
  const documents = new DocumentService(workspace);
  const mutations = new MutationService(workspace);
  const nodeReactions = new NodeReactionService(workspace);
  Object.assign(workspace, { nodes, documents, mutations, nodeReactions });

  const app = { getWorkspace: () => workspace } as unknown as AppService;
  const queries = buildQueryHandlerMap(app) as never as Record<
    string,
    { handleQuery: (input: unknown) => Promise<unknown> }
  >;
  const handlers = buildMutationHandlerMap(app) as never as Record<
    string,
    { handleMutation: (input: unknown) => Promise<unknown> }
  >;
  vi.stubGlobal('eventBus', eventBus);
  vi.stubGlobal('colanode', {
    executeQuery: (input: { type: string }) =>
      queries[input.type]!.handleQuery(input),
    executeMutation: async (input: { type: string }) => {
      try {
        return {
          success: true,
          output: await handlers[input.type]!.handleMutation(input),
        };
      } catch (error) {
        return { success: false, error };
      }
    },
  });

  const spaceId = generateId(IdType.Space);
  let revision = 0;
  /** A node as the server has it. */
  const arrive = async (id: string, attributes: NodeAttributes) =>
    nodes.syncServerNodeUpdate({
      id: generateId(IdType.Update),
      nodeId: id,
      rootId: spaceId,
      workspaceId: 'workspace',
      createdBy: 'member',
      createdAt: '2026-12-01T00:00:00.000Z',
      revision: `${++revision}`,
      data: encodeState(
        new YDoc().update(
          getNodeModel(attributes.type).attributesSchema,
          attributes
        )!
      ),
      mergedUpdates: null,
    } as SyncNodeUpdateData);
  const page = async (name: string) => {
    const id = generateId(IdType.Page);
    await arrive(id, { type: 'page', name, parentId: spaceId });
    return id;
  };
  await arrive(spaceId, {
    type: 'space',
    name: 'Space',
    collaborators: { member: 'admin' },
    visibility: 'private',
  } as SpaceAttributes);

  const readBody = async (id: string) => {
    const row = await database
      .selectFrom('documents')
      .select('content')
      .where('id', '=', id)
      .executeTakeFirst();
    return row && (JSON.parse(row.content) as RichTextContent);
  };
  const serverBodies = new Map<string, YDoc>();

  return {
    database,
    workspace,
    nodes,
    documents,
    nodeReactions,
    post,
    taken,
    spaceId,
    page,
    answer: (next: Answer) => {
      answer = next;
    },
    online: (next: boolean) => {
      isOnline = next;
    },
    sync: async () => {
      post.mockClear();
      return mutations.sync();
    },
    /** Another member's edit, or the body as it was before the test. */
    arriveBody: async (id: string, content: RichTextContent) => {
      const doc = serverBodies.get(id) ?? new YDoc();
      serverBodies.set(id, doc);
      const update = doc.update(richTextContentSchema, content)!;
      await documents.syncServerDocumentUpdate({
        id: generateId(IdType.Update),
        documentId: id,
        rootId: spaceId,
        workspaceId: 'workspace',
        createdBy: 'other',
        createdAt: '2026-12-01T00:00:00.000Z',
        revision: `${++revision}`,
        data: encodeState(update),
        mergedUpdates: null,
      } as SyncDocumentUpdateData);
    },
    /** What an editor that stays open sends for each edit. */
    openBody: async (id: string) => {
      const state = await database
        .selectFrom('document_states')
        .select('state')
        .where('id', '=', id)
        .executeTakeFirst();
      const doc = new YDoc(state?.state);
      return (content: RichTextContent) =>
        documents.updateDocument(
          id,
          doc.update(richTextContentSchema, content)!,
          BODY_FORM
        );
    },
    readBody,
    rename: (id: string, name: string) =>
      nodes.updateNode<PageAttributes>(id, (attributes) => ({
        ...attributes,
        name,
      })),
    name: async (id: string) => {
      const row = await database
        .selectFrom('nodes')
        .select('attributes')
        .where('id', '=', id)
        .executeTakeFirst();
      return row && (JSON.parse(row.attributes) as PageAttributes).name;
    },
    kept: async () =>
      (await database.selectFrom('undone_changes').selectAll().execute())
        .length,
    queued: async () =>
      (await database.selectFrom('mutations').selectAll().execute()).length,
  };
};

type Options = {
  action?: { label: string; onClick: () => void };
  cancel?: { props: { onClick: () => void } };
  onDismiss?: () => void;
};
const notice = () => {
  const [title, options] = vi.mocked(toast.error).mock.lastCall!;
  return { title, ...(options as Options) };
};
const tryAgain = () => notice().action!.onClick();
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

let device: Awaited<ReturnType<typeof setup>>;
beforeEach(async () => {
  device = await setup();
});
afterEach(async () => {
  // What was reported stays on offer until the notice is closed.
  for (const [, options] of vi.mocked(toast.error).mock.calls)
    (options as Options | undefined)?.onDismiss?.();
  await settle();
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  await device.database.destroy();
});

describe('what the server keeps refusing', () => {
  it('gives a new page back with its body', async () => {
    renderHook(() => useRefusedChanges('member'));
    const id = generateId(IdType.Page);
    await device.nodes.insertNode(id, {
      type: 'page',
      name: 'Plan',
      parentId: device.spaceId,
    });
    const write = await device.openBody(id);
    const written = body(paragraph(id, 'one', 'Written by hand'));
    await write(written);

    device.answer(refuses);
    await device.sync();
    expect(device.post).toHaveBeenCalledTimes(10);
    expect(await device.name(id)).toBeUndefined();
    await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
    expect(notice().title).toBe('Could not create the page “Plan”.');

    device.answer(accepts);
    tryAgain();
    await waitFor(async () => expect(await device.kept()).toBe(0));
    expect(await device.name(id)).toBe('Plan');
    expect(await device.readBody(id)).toEqual(written);
    expect(await device.sync()).toBe(true);
    expect(device.taken.map(({ type }) => type)).toEqual([
      'node.create',
      'document.update',
    ]);
    expect(toast.error).toHaveBeenCalledOnce();
  });

  it('gives a change back', async () => {
    renderHook(() => useRefusedChanges('member'));
    const id = await device.page('Before');
    await device.rename(id, 'Typed by hand');

    device.answer(refuses);
    await device.sync();
    expect(device.post).toHaveBeenCalledTimes(10);
    expect(await device.name(id)).toBe('Before');
    await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
    expect(notice().title).toBe(
      'The change to the page “Before” could not be saved and was undone.'
    );

    device.answer(accepts);
    tryAgain();
    await waitFor(async () => expect(await device.kept()).toBe(0));
    expect(await device.name(id)).toBe('Typed by hand');
    expect(await device.sync()).toBe(true);
    expect(device.taken).toHaveLength(1);
  });

  it('brings a deleted page back on screen and says so', async () => {
    renderHook(() => useRefusedChanges('member'));
    const id = await device.page('Minutes');
    await device.nodes.deleteNode(id);
    const events: Event[] = [];
    const subscription = eventBus.subscribe((event) => events.push(event));

    device.answer(refuses);
    await device.sync();
    eventBus.unsubscribe(subscription);
    expect(device.post).toHaveBeenCalledTimes(10);
    expect(await device.name(id)).toBe('Minutes');
    // The list on screen shows it again without a reload.
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'node.created',
        node: expect.objectContaining({ id, name: 'Minutes' }),
      })
    );
    await waitFor(() =>
      expect(notice().title).toBe('Could not delete the page “Minutes”.')
    );
    await waitFor(async () => expect(await device.kept()).toBe(0));
  });

  it('gives an edit of a body back, with what was typed after it', async () => {
    renderHook(() => useRefusedChanges('member'));
    const id = await device.page('Notes');
    const before = body(paragraph(id, 'one', 'As it was'));
    await device.arriveBody(id, before);
    const write = await device.openBody(id);
    await write(body(paragraph(id, 'one', 'As it was, and more')));
    const written = body(
      paragraph(id, 'one', 'As it was, and more'),
      paragraph(id, 'two', 'A second line', 'a1')
    );
    await write(written);
    // The row and the body count their changes apart from each other.
    await device.rename(id, 'Notes of today');

    device.answer(({ type }) =>
      type === 'document.update' ? MutationStatus.FORBIDDEN : MutationStatus.OK
    );
    await device.sync();
    expect(await device.readBody(id)).toEqual(before);
    expect(await device.queued()).toBe(0);
    await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());

    const writeText = vi.fn(async (_: string) => {});
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    notice().cancel!.props.onClick();
    expect(writeText.mock.calls[0]![0]).toContain('A second line');

    device.answer(accepts);
    device.taken.length = 0;
    tryAgain();
    await waitFor(async () => expect(await device.kept()).toBe(0));
    expect(await device.readBody(id)).toEqual(written);
    expect(await device.sync()).toBe(true);
    // The server can read it without the edits that it refused.
    const server = new YDoc(
      (
        await device.database
          .selectFrom('document_states')
          .select('state')
          .where('id', '=', id)
          .executeTakeFirstOrThrow()
      ).state
    );
    for (const mutation of device.taken)
      if (mutation.type === 'document.update')
        server.applyUpdate(mutation.data.data);
    expect(server.getObject()).toEqual(written);
  });

  it('takes the first body of a page back', async () => {
    renderHook(() => useRefusedChanges('member'));
    const id = await device.page('Empty');
    const write = await device.openBody(id);
    const written = body(paragraph(id, 'one', 'The first line'));
    await write(written);

    device.answer(refuses);
    await device.sync();
    expect(await device.readBody(id)).toBeUndefined();
    await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());

    device.answer(accepts);
    tryAgain();
    await waitFor(async () => expect(await device.kept()).toBe(0));
    expect(await device.readBody(id)).toEqual(written);
  });

  it('says where a page is that was gone when its deletion was undone', async () => {
    renderHook(() => useRefusedChanges('member'));
    const node = { id: 'page', type: 'page', name: 'Minutes' } as LocalNode;
    await keepUndoneChange(device.database, { type: 'node.undelete', node });
    eventBus.publish({ type: 'undone.changes.added', userId: 'member' });
    await waitFor(() =>
      expect(notice().title).toBe(
        'Could not undo deleting the page “Minutes”. The server had already deleted it. You can restore it from Trash.'
      )
    );
    await waitFor(async () => expect(await device.kept()).toBe(0));
  });

  it('takes a reaction back without a notice', async () => {
    renderHook(() => useRefusedChanges('member'));
    const channelId = generateId(IdType.Channel);
    const messageId = generateId(IdType.Message);
    await device.nodes.insertNode(channelId, {
      type: 'channel',
      name: 'Channel',
      parentId: device.spaceId,
    } as NodeAttributes);
    await device.nodes.insertNode(messageId, {
      type: 'message',
      subtype: 'standard',
      parentId: channelId,
      content: {},
    } as NodeAttributes);
    await device.sync();
    await device.nodeReactions.createNodeReaction(messageId, 'like');

    device.answer(refuses);
    await device.sync();
    expect(
      await device.database.selectFrom('node_reactions').selectAll().execute()
    ).toEqual([]);
    await waitFor(async () => expect(await device.kept()).toBe(0));
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('is one notice for a page and what is in it', async () => {
    renderHook(() => useRefusedChanges('member'));
    const parentId = generateId(IdType.Page);
    const childId = generateId(IdType.Page);
    for (const [id, parent, name] of [
      [parentId, device.spaceId, 'Parent'],
      [childId, parentId, 'Child'],
    ] as const)
      await device.nodes.insertNode(id, {
        type: 'page',
        name,
        parentId: parent,
      });

    device.answer(refuses);
    await device.sync();
    await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
    expect(notice().title).toBe(
      'Some changes could not be saved and were undone.'
    );

    device.answer(accepts);
    tryAgain();
    await waitFor(async () => expect(await device.kept()).toBe(0));
    expect(await device.name(parentId)).toBe('Parent');
    expect(await device.name(childId)).toBe('Child');
  });
});

it('keeps what was refused until somebody sees it', async () => {
  const id = await device.page('Before');
  await device.rename(id, 'Typed by hand');
  device.answer(refuses);
  await device.sync();
  expect(toast.error).not.toHaveBeenCalled();
  expect(await device.kept()).toBe(1);

  renderHook(() => useRefusedChanges('member'));
  await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
  expect(await device.kept()).toBe(1);
  notice().onDismiss!();
  await waitFor(async () => expect(await device.kept()).toBe(0));
});

it('offers it again when trying again fails', async () => {
  renderHook(() => useRefusedChanges('member'));
  const id = await device.page('Notes');
  await device.arriveBody(id, body(paragraph(id, 'one', 'As it was')));
  const write = await device.openBody(id);
  await write(body(paragraph(id, 'one', 'Written by hand')));
  device.answer(refuses);
  await device.sync();
  await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());

  // By now this device knows as well that the person may not edit.
  const collaborations = device.workspace.collaborations;
  Object.assign(device.workspace, { userId: 'stranger' });
  tryAgain();
  await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(2));
  expect(await device.kept()).toBe(1);

  Object.assign(device.workspace, { userId: 'member', collaborations });
  device.answer(accepts);
  tryAgain();
  await waitFor(async () => expect(await device.kept()).toBe(0));
  expect(await device.readBody(id)).toEqual(
    body(paragraph(id, 'one', 'Written by hand'))
  );
});

it('does not overwrite what someone else wrote in the meantime', async () => {
  renderHook(() => useRefusedChanges('member'));
  const id = await device.page('Notes');
  await device.arriveBody(id, body(paragraph(id, 'one', 'As it was')));
  const write = await device.openBody(id);
  await write(
    body(
      paragraph(id, 'one', 'Mine'),
      paragraph(id, 'two', 'My second line', 'a1')
    )
  );
  device.answer(refuses);
  await device.sync();
  await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());

  await device.arriveBody(id, body(paragraph(id, 'one', 'Theirs')));
  device.answer(accepts);
  tryAgain();
  await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(2));
  expect(await device.readBody(id)).toEqual(
    body(
      paragraph(id, 'one', 'Theirs'),
      paragraph(id, 'two', 'My second line', 'a1')
    )
  );
  // What was left out can still be had.
  expect(notice().action!.label).toBe('Copy text');
});

it('gives the text back when the page went away under it', async () => {
  renderHook(() => useRefusedChanges('member'));
  const id = await device.page('Notes');
  const untouched = await device.page('Untouched');
  await device.arriveBody(id, body(paragraph(id, 'one', 'As it was')));
  const write = await device.openBody(id);
  await write(body(paragraph(id, 'one', 'Written by hand')));

  for (const gone of [id, untouched])
    await device.nodes.syncServerNodeDelete({
      id: gone,
      rootId: device.spaceId,
      workspaceId: 'workspace',
      deletedBy: 'other',
      deletedAt: '2026-12-02T00:00:00.000Z',
      revision: '99',
    });
  expect(await device.queued()).toBe(0);
  await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
  expect(notice().title).toContain('Your changes to the page “Notes”');
  expect(notice().action).toBeUndefined();
  const writeText = vi.fn(async (_: string) => {});
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  notice().cancel!.props.onClick();
  expect(writeText.mock.calls[0]![0]).toContain('Written by hand');
});

it('gives a value back that was still to be chosen when the page went away', async () => {
  renderHook(() => useRefusedChanges('member'));
  const id = await device.page('Theirs');
  const keptValues = new KeptValueService(device.workspace);
  await device.database.transaction().execute((trx) =>
    keptValues.keep(trx, {
      nodeId: id,
      place: 'name',
      base: 'Before',
      mine: 'Written by hand',
    })
  );
  await device.nodes.syncServerNodeDelete({
    id,
    rootId: device.spaceId,
    workspaceId: 'workspace',
    deletedBy: 'other',
    deletedAt: '2026-12-02T00:00:00.000Z',
    revision: '99',
  });
  await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
  const writeText = vi.fn(async (_: string) => {});
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  notice().cancel!.props.onClick();
  expect(writeText.mock.calls[0]![0]).toContain('Written by hand');
  expect(await keptValues.list()).toEqual([]);
});

it('takes a page away that was deleted before its creation was answered', async () => {
  renderHook(() => useRefusedChanges('member'));
  const id = generateId(IdType.Page);
  const deletion = (revision: string) =>
    device.nodes.syncServerNodeDelete({
      id,
      rootId: device.spaceId,
      workspaceId: 'workspace',
      deletedBy: 'other',
      deletedAt: '2026-12-02T00:00:00.000Z',
      revision,
    });
  // Read before the page is here, so only the second one can take it away.
  await deletion('98');
  await device.nodes.insertNode(id, {
    type: 'page',
    name: 'Notes',
    parentId: device.spaceId,
  });
  const write = await device.openBody(id);
  await write(body(paragraph(id, 'one', 'Written by hand')));
  device.answer(({ type }) =>
    type === 'node.create' ? MutationStatus.OK : MutationStatus.NOT_FOUND
  );
  const syncing = device.sync();
  await deletion('99');
  await syncing;

  expect(await device.name(id)).toBeUndefined();
  expect(await device.queued()).toBe(0);
  expect(await device.kept()).toBe(1);
  await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
  expect(notice().title).toContain('Your changes to the page “Notes”');
});

it.each([
  ['the server is out of reach', undefined],
  ['the server has a problem', MutationStatus.INTERNAL_SERVER_ERROR],
])('keeps a change and says nothing while %s', async (_, status) => {
  renderHook(() => useRefusedChanges('member'));
  const id = await device.page('Before');
  await device.rename(id, 'Typed by hand');
  if (status) device.answer(() => status);
  else device.online(false);

  for (let attempt = 0; attempt < 15; attempt++) {
    expect(await device.sync()).toBe(false);
    expect(device.post).toHaveBeenCalledOnce();
  }
  await settle();
  expect(await device.name(id)).toBe('Typed by hand');
  expect(toast.error).not.toHaveBeenCalled();

  device.online(true);
  device.answer(accepts);
  expect(await device.sync()).toBe(true);
  expect(device.taken).toHaveLength(1);
});

it('saves the others when one is refused', async () => {
  const refused = await device.page('Refused');
  const fine = await device.page('Fine');
  await device.rename(refused, 'One');
  await device.rename(fine, 'Two');
  device.answer((mutation) =>
    mutation.type === 'node.update' && mutation.data.nodeId === refused
      ? MutationStatus.FORBIDDEN
      : MutationStatus.OK
  );
  expect(await device.sync()).toBe(true);
  expect(await device.name(refused)).toBe('Refused');
  expect(await device.name(fine)).toBe('Two');
  expect(await device.queued()).toBe(0);
});
