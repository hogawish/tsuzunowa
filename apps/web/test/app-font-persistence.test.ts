import { toast } from 'sonner';
import { expect, it, vi } from 'vitest';

import { createMetadataCollection } from '@colanode/ui/collections/metadata';

vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));

it('dispatches rapid choices immediately across accounts and restores persisted data on a failed save', async () => {
  const key = 'theme.font';
  const rows = new Map<
    string,
    {
      namespace: string;
      key: string;
      value: string;
      createdAt: string;
      updatedAt: null;
    }
  >();
  let emit!: (event: unknown) => void;
  const pending: Array<(ok: boolean) => void> = [];
  const executeMutation = vi.fn(
    async (input: { namespace: string; value: string; key: string }) => {
      const ok = await new Promise<boolean>((resolve) => pending.push(resolve));
      if (ok) {
        const metadata = {
          namespace: input.namespace,
          key: input.key,
          value: input.value,
          createdAt: '2026-01-01',
          updatedAt: null,
        };
        rows.set(input.namespace + '.' + input.key, metadata);
        emit({ type: 'metadata.updated', metadata });
      }
      return { success: true, output: { success: ok } };
    }
  );
  vi.stubGlobal('eventBus', {
    subscribe: (fn: typeof emit) => {
      emit = fn;
      return 'sub';
    },
    unsubscribe: vi.fn(),
  });
  vi.stubGlobal('colanode', {
    executeQuery: async () => [...rows.values()],
    executeMutation,
  });
  const collection = createMetadataCollection();
  try {
    await collection.preload();
    const insert = (namespace: string) =>
      collection.insert({
        namespace,
        key,
        value: '"system"',
        createdAt: '2026-01-01',
        updatedAt: null,
      }).isPersisted.promise;
    const first = insert('a');
    const second = collection.update('a.theme.font', (row) => {
      row.value = '"introduction"';
    }).isPersisted.promise;
    const other = insert('b');
    expect(collection.get('a.theme.font')?.value).toBe('"introduction"');
    expect(executeMutation.mock.calls.map(([i]) => i.namespace)).toEqual([
      'a',
      'a',
      'b',
    ]);
    pending[2]!(true);
    await other;
    pending[0]!(true);
    await first;
    expect(executeMutation.mock.calls[1]![0].value).toBe('"introduction"');
    pending[1]!(true);
    await second;
    const failed = collection.update('a.theme.font', (row) => {
      row.value = '"system"';
    }).isPersisted.promise;
    pending[3]!(false);
    await expect(failed).rejects.toThrow('Could not save font');
    expect(toast.error).toHaveBeenCalledOnce();
    expect(collection.get('a.theme.font')?.value).toBe('"introduction"');
    const rejected = insert('c');
    pending[4]!(false);
    await expect(rejected).rejects.toThrow('Could not save font');
    expect(collection.has('c.theme.font')).toBe(false);
    for (const success of [true, false]) {
      const namespace = success ? 'd' : 'e';
      const index = pending.length;
      const initial = insert(namespace);
      const latest = collection.update(namespace + '.theme.font', (row) => {
        row.value = '"introduction"';
      }).isPersisted.promise;
      pending[index]!(false);
      await expect(initial).rejects.toThrow('Could not save font');
      expect(collection.get(namespace + '.theme.font')?.value).toBe(
        '"introduction"'
      );
      pending[index + 1]!(success);
      if (success) await latest;
      else await expect(latest).rejects.toThrow('Could not save font');
      expect(collection.get(namespace + '.theme.font')?.value).toBe(
        success ? '"introduction"' : undefined
      );
    }
    const reload = createMetadataCollection();
    await reload.preload();
    expect(reload.get('a.theme.font')?.value).toBe('"introduction"');
    expect(reload.get('b.theme.font')?.value).toBe('"system"');
    await reload.cleanup();
  } finally {
    await collection.cleanup();
    vi.unstubAllGlobals();
  }
});

it('applies a theme choice before the worker answers and restores the old one if the save fails', async () => {
  vi.mocked(toast.error).mockClear();
  const pending: Array<(ok: boolean) => void> = [];
  const executeMutation = vi.fn(async (_input: { type: string }) => {
    const ok = await new Promise<boolean>((resolve) => pending.push(resolve));
    return { success: true, output: { success: ok } };
  });
  vi.stubGlobal('eventBus', { subscribe: () => 'sub', unsubscribe: vi.fn() });
  vi.stubGlobal('colanode', {
    executeQuery: async () => [
      {
        namespace: 'a',
        key: 'theme.appearance',
        value: '"classic"',
        createdAt: '2026-01-01',
        updatedAt: null,
      },
    ],
    executeMutation,
  });
  const collection = createMetadataCollection();
  const id = 'a.theme.appearance';
  try {
    await collection.preload();
    const updated = collection.update(id, (row) => {
      row.value = '"tsuzunowa"';
    }).isPersisted.promise;
    expect(collection.get(id)?.value).toBe('"tsuzunowa"');
    pending[0]!(false);
    await expect(updated).rejects.toThrow('Could not save theme.');
    expect(collection.get(id)?.value).toBe('"classic"');

    const deleted = collection.delete(id).isPersisted.promise;
    expect(collection.has(id)).toBe(false);
    pending[1]!(false);
    await expect(deleted).rejects.toThrow('Could not save theme.');
    expect(collection.get(id)?.value).toBe('"classic"');

    expect(executeMutation.mock.calls.map(([input]) => input.type)).toEqual([
      'metadata.update',
      'metadata.delete',
    ]);
    expect(vi.mocked(toast.error).mock.calls).toEqual([
      ['Could not save theme.'],
      ['Could not save theme.'],
    ]);
  } finally {
    await collection.cleanup();
    vi.unstubAllGlobals();
  }
});
