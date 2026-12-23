import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import { SpecialId } from '@colanode/core';
import { useRecordsAhead } from '@colanode/ui/hooks/use-records-ahead';

const fixture = vi.hoisted(() => ({
  visible: true,
  shared: false,
  view: {} as Record<string, unknown>,
}));
vi.mock('react-intersection-observer', () => ({
  useInView: () => ({ inView: fixture.visible }),
}));
vi.mock('@colanode/ui/contexts/database', () => ({
  useDatabase: () => ({ id: 'db', rootId: 'space', shared: fixture.shared }),
}));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({ userId: 'member' }),
}));
vi.mock('@colanode/ui/contexts/database-view', () => ({
  useDatabaseView: () => ({ filters: [], sorts: [], ...fixture.view }),
}));
const send = vi.fn(async () => ({
  success: true,
  output: { status: 'ready', rowCount: 1, hasMore: false },
}));
beforeEach(() => {
  fixture.visible = true;
  fixture.shared = false;
  fixture.view = {};
  send.mockClear();
  Object.assign(window, { colanode: { executeMutation: send } });
});
it('does not send view filters, search, manual order or other properties', () => {
  for (const view of [
    { keyword: '企画' },
    { filters: [{ fieldId: 'tag' }] },
    { manualSort: true },
    { recordIds: [] },
    { sorts: [{ fieldId: 'status' }] },
    { sorts: [{ fieldId: SpecialId.Name }, { fieldId: 'other' }] },
  ]) {
    fixture.view = view;
    renderHook(() => useRecordsAhead(true, 25)).unmount();
  }
  fixture.view = {};
  fixture.shared = true;
  renderHook(() => useRecordsAhead(true, 25)).unmount();
  expect(send).not.toHaveBeenCalled();
});
it('only asks for the visible first page in default or Name order', async () => {
  fixture.visible = false;
  const hook = renderHook((syncing: boolean) => useRecordsAhead(syncing, 250), {
    initialProps: true,
  });
  expect(send).not.toHaveBeenCalled();
  fixture.visible = true;
  hook.rerender(true);
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(send).toHaveBeenCalledWith({
    type: 'database.ahead.fetch',
    userId: 'member',
    rootId: 'space',
    databaseId: 'db',
    rows: { limit: 100 },
  });
  fixture.view = { keyword: 'test' };
  hook.rerender(true);
  expect(send).toHaveBeenCalledTimes(1);
  fixture.view = { sorts: [{ fieldId: SpecialId.Name, direction: 'desc' }] };
  hook.rerender(true);
  await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(send).toHaveBeenLastCalledWith(
    expect.objectContaining({
      rows: {
        limit: 100,
        nameDirection: 'desc',
        locale: expect.stringMatching(/^(ja|und)$/),
      },
    })
  );
  hook.rerender(false);
  fixture.view = {};
  hook.rerender(false);
  expect(send).toHaveBeenCalledTimes(2);
});
