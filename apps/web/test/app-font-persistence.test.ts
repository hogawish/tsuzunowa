import { toast } from 'sonner';
import { expect, it, vi } from 'vitest';

import { createMetadataCollection } from '@colanode/ui/collections/metadata';

vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));

it('serializes rapid choices only within an account and restores persisted data on a failed save', async () => {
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
      'b',
    ]);
    pending[1]!(true);
    await other;
    pending[0]!(true);
    await first;
    expect(executeMutation.mock.calls[2]![0].value).toBe('"introduction"');
    pending[2]!(true);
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
