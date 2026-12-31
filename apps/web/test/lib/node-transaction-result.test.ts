import { createPacedMutations, debounceStrategy } from '@tanstack/react-db';
import { toast } from 'sonner';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { LocalNode } from '@colanode/client/types';
import { createNodeReactionsCollection } from '@colanode/ui/collections/node-reactions';
import { createNodesCollection } from '@colanode/ui/collections/nodes';
import {
  applyNodeTransaction,
  callerReportsUnsaved,
} from '@colanode/ui/lib/nodes';

vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));

const make = (type: string, id: string, more = {}) =>
  ({
    id,
    type,
    parentId: 'parent',
    rootId: 'space',
    name: id,
    index: 'a0',
    layout: 'table',
    fields: {},
    localRevision: '0',
    serverRevision: '0',
    ...more,
  }) as unknown as LocalNode;

type Input = { type: string; nodeId: string; attributes: object };
type Answer = (input: Input) => unknown;

const saves = () => ({ success: true, output: { success: true } });
const refuses = () => ({ success: true, output: { success: false } });
const fails = () => ({ success: false, error: { message: 'No' } });
const breaks = () => Promise.reject(new Error('The result is unknown.'));

/** The collection as the app builds it, over a worker that answers as told. */
const setup = async (
  first: Answer,
  stored = [make('page', 'stored'), make('record', 'row')]
) => {
  let publish!: (event: unknown) => void;
  let answer = first;
  const saved = new Map(stored.map((node) => [node.id, node]));
  const mutate = vi.fn(async (input: Input) => {
    const result = (await answer(input)) as ReturnType<typeof saves>;
    if (!result.success || !result.output.success) return result;
    const workspace = { userId: 'user' };
    const current = saved.get(input.nodeId);
    if (input.type === 'node.delete') {
      saved.delete(input.nodeId);
      publish({ type: 'node.deleted', workspace, node: current });
      return result;
    }
    const node = {
      ...(current ?? make('', input.nodeId)),
      ...input.attributes,
    } as LocalNode;
    saved.set(node.id, node);
    publish({
      type: input.type === 'node.create' ? 'node.created' : 'node.updated',
      workspace,
      node,
    });
    return result;
  });
  vi.stubGlobal('colanode', {
    executeQuery: async () => stored,
    executeMutation: mutate,
  });
  vi.stubGlobal('eventBus', {
    subscribe: (listener: typeof publish) => {
      publish = listener;
      return 'id';
    },
    unsubscribe: vi.fn(),
  });
  const nodes = createNodesCollection('user');
  await nodes.preload();
  return {
    nodes,
    mutate,
    saved,
    answer: (next: Answer) => {
      answer = next;
    },
    /** What another member changes, once it reaches this device. */
    arrive: (node: LocalNode) => {
      saved.set(node.id, node);
      publish({ type: 'node.updated', workspace: { userId: 'user' }, node });
    },
  };
};
const rename = (name: string) =>
  ((draft: { name?: string | null }) => {
    draft.name = name;
  }) as never;
const setField = (id: string, value: string) =>
  ((draft: { fields: Record<string, unknown> }) => {
    draft.fields[id] = { type: 'text', value };
  }) as never;
const settled = (transaction: { isPersisted: { promise: Promise<unknown> } }) =>
  transaction.isPersisted.promise.then(
    () => 'saved',
    () => 'rejected'
  );
const lastToast = () => {
  const [title, options] = vi.mocked(toast.error).mock.lastCall!;
  return {
    title,
    options: options as {
      id: string;
      action: { onClick: () => void };
      onDismiss: () => void;
    },
  };
};
const retry = () => lastToast().options.action.onClick();

afterEach(() => {
  // What was reported stays on offer until the notice is closed.
  const options = vi.mocked(toast.error).mock.lastCall?.[1] as
    | { onDismiss?: () => void }
    | undefined;
  options?.onDismiss?.();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe.each([
  ['the call fails', fails],
  ['the write is refused', refuses],
  ['the worker does not answer', breaks],
])('when %s', (_, outcome) => {
  it.each([
    'page',
    'folder',
    'channel',
    'record',
    'space',
    'database',
    'database_view',
  ])('takes a new %s back and says so', async (type) => {
    const { nodes } = await setup(outcome);
    expect(await settled(nodes.insert(make(type, 'new')))).toBe('rejected');
    expect(nodes.has('new')).toBe(false);
    expect(toast.error).toHaveBeenCalledOnce();
    await nodes.cleanup();
  });

  it('takes a change back and says so', async () => {
    const { nodes } = await setup(outcome);
    expect(await settled(nodes.update('stored', rename('Renamed')))).toBe(
      'rejected'
    );
    expect(nodes.get('stored')).toMatchObject({ name: 'stored' });
    expect(toast.error).toHaveBeenCalledOnce();
    expect(lastToast().title).toContain('the page “stored”');
    await nodes.cleanup();
  });

  it('brings a node back that could not be deleted and says so', async () => {
    const { nodes } = await setup(outcome);
    const transaction = nodes.delete('stored');
    expect(nodes.has('stored')).toBe(false);
    expect(await settled(transaction)).toBe('rejected');
    expect(nodes.has('stored')).toBe(true);
    expect(toast.error).toHaveBeenCalledOnce();
    await nodes.cleanup();
  });

  it('leaves the notice to a caller that gives its own', async () => {
    const { nodes } = await setup(outcome);
    expect(
      await settled(
        nodes.insert(make('page', 'new'), { metadata: callerReportsUnsaved })
      )
    ).toBe('rejected');
    expect(
      await settled(
        nodes.update(
          'stored',
          { metadata: callerReportsUnsaved },
          rename('Renamed')
        )
      )
    ).toBe('rejected');
    expect(nodes.has('new')).toBe(false);
    expect(nodes.get('stored')).toMatchObject({ name: 'stored' });
    expect(toast.error).not.toHaveBeenCalled();
    await nodes.cleanup();
  });

  it('takes a reaction back without a notice', async () => {
    await setup(outcome);
    const reactions = createNodeReactionsCollection('user');
    reactions.startSyncImmediate();
    const transaction = reactions.insert({
      nodeId: 'message',
      collaboratorId: 'user',
      reaction: 'like',
      rootId: 'space',
      createdAt: '',
    } as never);
    expect(await settled(transaction)).toBe('rejected');
    expect(reactions.size).toBe(0);
    expect(toast.error).not.toHaveBeenCalled();
    await reactions.cleanup();
  });
});

it('says nothing about writes that are saved', async () => {
  const { nodes } = await setup(saves);
  expect(await settled(nodes.insert(make('page', 'new')))).toBe('saved');
  expect(await settled(nodes.update('new', rename('Renamed')))).toBe('saved');
  expect(nodes.get('new')).toMatchObject({ name: 'Renamed' });
  expect(await settled(nodes.delete('new'))).toBe('saved');
  expect(nodes.has('new')).toBe(false);
  expect(toast.error).not.toHaveBeenCalled();
  await nodes.cleanup();
});

describe('nodes that are created together', () => {
  const database = make('database', 'database');
  const view = make('database_view', 'view');

  it('are all saved', async () => {
    const { nodes, mutate } = await setup(saves);
    expect(await settled(nodes.insert([database, view]))).toBe('saved');
    expect(mutate.mock.calls.map(([input]) => input.nodeId)).toEqual([
      'database',
      'view',
    ]);
    await nodes.cleanup();
  });

  it('do not leave the first behind when the second is not saved', async () => {
    const { nodes, saved } = await setup((input) =>
      input.nodeId === 'view' ? refuses() : saves()
    );
    expect(await settled(nodes.insert([database, view]))).toBe('rejected');
    expect(nodes.has('database')).toBe(false);
    expect(nodes.has('view')).toBe(false);
    expect(saved.has('database')).toBe(false);
    expect(toast.error).toHaveBeenCalledOnce();
    await nodes.cleanup();
  });
});

describe('trying again', () => {
  it('puts the change back that was undone', async () => {
    const f = await setup(refuses);
    await settled(f.nodes.update('stored', rename('Typed by hand')));
    f.answer(saves);
    retry();
    await vi.waitFor(() =>
      expect(f.saved.get('stored')).toMatchObject({ name: 'Typed by hand' })
    );
    expect(toast.error).toHaveBeenCalledOnce();
    await f.nodes.cleanup();
  });

  it('puts a new row back with what was typed into it', async () => {
    const f = await setup(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return refuses();
    });
    const created = settled(f.nodes.insert(make('record', 'new')));
    const typed = settled(f.nodes.update('new', rename('Typed by hand')));
    expect([await created, await typed]).toEqual(['rejected', 'rejected']);
    expect(f.nodes.has('new')).toBe(false);
    expect(
      new Set(
        vi
          .mocked(toast.error)
          .mock.calls.map(([, options]) => (options as { id: string }).id)
      ).size
    ).toBe(1);
    f.answer(saves);
    retry();
    await vi.waitFor(() =>
      expect(f.saved.get('new')).toMatchObject({ name: 'Typed by hand' })
    );
    await f.nodes.cleanup();
  });

  it('offers every change in one notice', async () => {
    const f = await setup(refuses);
    await Promise.all([
      settled(f.nodes.update('stored', rename('One'))),
      settled(f.nodes.update('row', rename('Two'))),
    ]);
    await settled(f.nodes.update('row', setField('a', 'Three')));
    const ids = vi
      .mocked(toast.error)
      .mock.calls.map(([, options]) => (options as { id: string }).id);
    expect(new Set(ids).size).toBe(1);

    f.answer(saves);
    retry();
    await vi.waitFor(() => {
      expect(f.saved.get('stored')).toMatchObject({ name: 'One' });
      expect(f.saved.get('row')).toMatchObject({
        name: 'Two',
        fields: { a: { value: 'Three' } },
      });
    });
    await f.nodes.cleanup();
  });

  it('leaves alone what was changed in the meantime', async () => {
    const f = await setup(refuses);
    await settled(
      f.nodes.update('row', ((draft: {
        name: string;
        fields: Record<string, unknown>;
      }) => {
        draft.name = 'Mine';
        draft.fields.a = { type: 'text', value: 'Mine' };
      }) as never)
    );
    f.arrive(make('record', 'row', { name: 'Theirs' }));
    f.answer(saves);
    retry();
    await vi.waitFor(() =>
      expect(f.saved.get('row')).toMatchObject({
        name: 'Theirs',
        fields: { a: { value: 'Mine' } },
      })
    );
    // The one that was left out is not dropped without a word.
    expect(toast.error).toHaveBeenCalledTimes(2);
    await f.nodes.cleanup();
  });

  it('is offered again when it fails again', async () => {
    const f = await setup(refuses);
    await settled(f.nodes.update('stored', rename('Typed by hand')));
    const first = lastToast().options.id;
    retry();
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledTimes(2));
    // A notice that is closing would take a second one of that id with it.
    expect(lastToast().options.id).not.toBe(first);
    f.answer(saves);
    retry();
    await vi.waitFor(() =>
      expect(f.saved.get('stored')).toMatchObject({ name: 'Typed by hand' })
    );
    await f.nodes.cleanup();
  });

  it('includes what was still being typed next to the change', async () => {
    const f = await setup(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return refuses();
    });
    const failed = settled(f.nodes.update('row', rename('Renamed')));
    // As the inputs do it. The wait is not over when the first one fails, so
    // the library takes this one back too, and it is never sent.
    const type = createPacedMutations<string, LocalNode>({
      onMutate: (value) => {
        f.nodes.update('row', setField('a', value));
      },
      mutationFn: ({ transaction }) =>
        applyNodeTransaction('user', transaction),
      strategy: debounceStrategy({ wait: 100_000 }),
    });
    const typing = settled(type('Half a sentence'));
    expect([await failed, await typing]).toEqual(['rejected', 'rejected']);
    expect(f.nodes.get('row')).toMatchObject({ name: 'row', fields: {} });
    expect(toast.error).toHaveBeenCalledOnce();

    f.answer(saves);
    retry();
    await vi.waitFor(() =>
      expect(f.saved.get('row')).toMatchObject({
        name: 'Renamed',
        fields: { a: { value: 'Half a sentence' } },
      })
    );
    await f.nodes.cleanup();
  });
});
