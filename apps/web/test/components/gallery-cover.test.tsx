import { fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import type { LocalRecordNode } from '@colanode/client/types';
import { FileStatus } from '@colanode/core';
import { GalleryCover } from '@colanode/ui/components/databases/galleries/gallery-cover';

const state = vi.hoisted(() => ({
  files: [] as unknown[],
  queries: 0,
  canEdit: false,
  update: vi.fn(),
}));
vi.mock('@tanstack/react-db', () => ({
  eq: vi.fn(),
  useLiveQuery: () => {
    state.queries++;
    return { data: state.files };
  },
}));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({
    userId: 'viewer',
    collections: { nodes: { update: state.update } },
  }),
}));
vi.mock('@colanode/ui/contexts/record', () => ({
  useRecord: () => ({ canEdit: state.canEdit }),
}));

const record = {
  id: 'record',
  name: 'Sample',
  coverFileId: 'second',
} as LocalRecordNode;
const file = (id: string) => ({
  id,
  type: 'file',
  parentId: record.id,
  subtype: 'image',
  status: FileStatus.Ready,
  createdAt: id === 'first' ? '2026-01-01' : '2026-01-02',
  name: id + '.png',
});

afterEach(() => {
  state.files = [];
  state.queries = 0;
  state.canEdit = false;
  state.update.mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('downloads only the selected image and releases it when removed', async () => {
  state.files = [file('first'), file('second')];
  const executeQuery = vi.fn(async ({ id }) => ({
    url: 'https://files.example/' + id,
    headers: {},
  }));
  const fetch = vi.fn(async () => ({
    ok: true,
    blob: async () => new Blob(['image'], { type: 'image/png' }),
  }));
  const createObjectURL = vi.fn(() => 'blob:cover');
  const revokeObjectURL = vi.fn();
  Object.assign(window, { colanode: { executeQuery } });
  vi.stubGlobal('fetch', fetch);
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: createObjectURL,
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    value: revokeObjectURL,
  });
  const rendered = render(
    <GalleryCover
      record={record}
      mode="page-cover"
      size="medium"
      aspect="cover"
    />
  );
  await waitFor(() =>
    expect(rendered.container.querySelector('img')).toHaveAttribute(
      'src',
      'blob:cover'
    )
  );
  expect(executeQuery).toHaveBeenCalledTimes(1);
  expect(executeQuery.mock.calls[0]?.[0]).toMatchObject({ id: 'second' });
  expect(fetch).toHaveBeenCalledTimes(1);
  rendered.unmount();
  expect(revokeObjectURL).toHaveBeenCalledWith('blob:cover');
});

it('shows a picture that arrives as plain data', async () => {
  state.files = [{ ...file('second'), mimeType: 'image/svg+xml' }];
  Object.assign(window, {
    colanode: {
      executeQuery: vi.fn(async () => ({
        url: 'https://files.example/second',
        headers: {},
      })),
    },
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      blob: async () =>
        new Blob(['<svg/>'], { type: 'application/octet-stream' }),
    }))
  );
  const rendered = render(
    <GalleryCover
      record={record}
      mode="page-cover"
      size="medium"
      aspect="cover"
    />
  );
  await waitFor(() =>
    expect(rendered.container.querySelector('img')?.src).toBe(
      `data:image/svg+xml;base64,${btoa('<svg/>')}`
    )
  );
});

it('does not request images when the preview is disabled', () => {
  state.files = [file('first')];
  const executeQuery = vi.fn();
  Object.assign(window, { colanode: { executeQuery } });
  render(
    <GalleryCover record={record} mode="none" size="small" aspect="contain" />
  );
  expect(executeQuery).not.toHaveBeenCalled();
  expect(state.queries).toBe(0);
});

it('skips file metadata and bytes until the card approaches the viewport', async () => {
  state.files = [file('first')];
  const executeQuery = vi.fn(async () => ({
    url: 'https://files.example/first',
    headers: {},
  }));
  const fetch = vi.fn(async () => ({ ok: false }));
  Object.assign(window, { colanode: { executeQuery } });
  vi.stubGlobal('fetch', fetch);
  const rendered = render(
    <GalleryCover
      record={record}
      mode="first-image"
      size="medium"
      aspect="cover"
      active={false}
    />
  );
  expect(state.queries).toBe(0);
  expect(fetch).not.toHaveBeenCalled();
  rendered.rerender(
    <GalleryCover
      record={record}
      mode="first-image"
      size="medium"
      aspect="cover"
      active
    />
  );
  await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  expect(state.queries).toBeGreaterThan(0);
});

it('keeps the cover selector inside the fixed preview area and accepts No cover', () => {
  state.canEdit = true;
  state.files = [file('first'), file('second')];
  Object.assign(window, {
    colanode: { executeQuery: vi.fn(async () => null) },
  });
  const rendered = render(
    <GalleryCover
      record={record}
      mode="page-cover"
      size="medium"
      aspect="cover"
    />
  );
  const select = rendered.getByLabelText('Cover image for Sample');
  expect(select).toHaveClass('absolute');
  expect(select.parentElement).toHaveClass('relative', 'h-40');
  fireEvent.change(select, { target: { value: '' } });
  expect(state.update).toHaveBeenCalledWith(record.id, expect.any(Function));
  const draft = { type: 'record', coverFileId: 'second' };
  state.update.mock.lastCall?.[1](draft);
  expect(draft.coverFileId).toBeUndefined();
});

it('keeps the card readable when a removed image returns an error', async () => {
  state.files = [file('first')];
  const executeQuery = vi.fn(async () => ({
    url: 'https://files.example/first',
    headers: {},
  }));
  const fetch = vi.fn(async () => ({ ok: false }));
  Object.assign(window, { colanode: { executeQuery } });
  vi.stubGlobal('fetch', fetch);
  const rendered = render(
    <GalleryCover
      record={record}
      mode="first-image"
      size="medium"
      aspect="cover"
    />
  );
  await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  expect(rendered.container.querySelector('img')).toBeNull();
});

it('removes a successfully downloaded image that fails to decode', async () => {
  state.files = [file('first')];
  Object.assign(window, {
    colanode: {
      executeQuery: vi.fn(async () => ({
        url: 'https://files.example/first',
        headers: {},
      })),
    },
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      blob: async () => new Blob(['bad image'], { type: 'image/png' }),
    }))
  );
  const revokeObjectURL = vi.fn();
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: vi.fn(() => 'blob:broken'),
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    value: revokeObjectURL,
  });
  const rendered = render(
    <GalleryCover
      record={record}
      mode="first-image"
      size="medium"
      aspect="cover"
    />
  );
  const image = await waitFor(() => {
    const element = rendered.container.querySelector('img');
    expect(element).not.toBeNull();
    return element!;
  });
  fireEvent.error(image);
  expect(rendered.container.querySelector('img')).toBeNull();
  expect(revokeObjectURL).toHaveBeenCalledWith('blob:broken');
});
