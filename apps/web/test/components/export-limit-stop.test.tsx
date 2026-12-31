import { act, fireEvent, render, screen } from '@testing-library/react';
import ky from 'ky';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { PageShareMutationHandler } from '@colanode/client/handlers/mutations/nodes/page-share';
import type { MutationError } from '@colanode/client/mutations';
import { generateId, IdType } from '@colanode/core';
import {
  PageExport,
  PageExportProvider,
  PageExportSettings,
} from '@colanode/ui/components/pages/page-export';
import { TsuzunowaExport } from '@colanode/ui/components/pages/tsuzunowa-export';
import * as notionExports from '@colanode/ui/lib/notion-page-export';
import { createExportReader } from '@colanode/ui/lib/transfer/client';

vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({
    userId: 'me',
    accountId: 'account',
    workspaceId: 'here',
  }),
}));

const page = generateId(IdType.Page);
const files = [generateId(IdType.File), generateId(IdType.File)];
const snapshot = {
  id: page,
  name: 'Sample',
  kind: 'page',
  children: [],
  nextOffset: null,
  files: files.map((id, i) => ({
    id,
    name: `${i}.png`,
    mimeType: 'image/png',
  })),
  content: {
    type: 'rich_text',
    blocks: Object.fromEntries(
      files.map((id, i) => [
        id,
        { id, parentId: page, type: 'file', index: `a${i}` },
      ])
    ),
  },
  transfer: {
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: null,
    files: files.map((id, i) => ({
      id,
      name: `${i}.png`,
      mimeType: 'image/png',
      subtype: 'image',
      size: 4,
    })),
  },
};
const answer = {
  success: true,
  output: { action: 'read-export', snapshot },
};
const limited = (retryAfter?: string) =>
  new Response(null, {
    status: 429,
    headers: retryAfter === undefined ? {} : { 'Retry-After': retryAfter },
  });
const image = () => ({
  ok: true,
  status: 200,
  blob: async () => ({
    type: 'image/png',
    size: 4,
    arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
  }),
});

const fetch = vi.fn();
const executeMutation = vi.fn();
const save = vi.fn((_blob: Blob) => 'blob:file');
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 1) });
  fetch.mockReset().mockImplementation(async () => image());
  executeMutation.mockReset().mockImplementation(async () => answer);
  save.mockClear();
  vi.stubGlobal('fetch', fetch);
  URL.createObjectURL = save;
  URL.revokeObjectURL = vi.fn();
  Object.assign(window, {
    colanode: {
      executeMutation,
      executeQuery: async ({ type }: { type: string }) =>
        type === 'file.download.request.get'
          ? { url: 'https://files.test/', headers: {} }
          : [],
    },
  });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each([
  ['seconds', '60'],
  ['an HTTP date', 'Tue, 01 Dec 2026 00:01:00 GMT'],
])(
  'asks for an attachment no earlier than the server says in %s',
  async (_form, retryAfter) => {
    fetch.mockResolvedValueOnce(limited(retryAfter));
    const file = createExportReader('me', 'account').readFile('file');
    await pass(59_900);
    expect(fetch).toHaveBeenCalledOnce();
    await pass(1_100);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect((await file).size).toBe(4);
  }
);

it.each([
  ['seconds', '60'],
  ['an HTTP date', 'Tue, 01 Dec 2026 00:01:00 GMT'],
])('hands on the wait for a page given in %s', async (_form, retryAfter) => {
  const handler = new PageShareMutationHandler({} as never);
  vi.spyOn(handler as never, 'getWorkspace').mockReturnValue({
    workspaceId: 'here',
    readExportHere: () => null,
    account: {
      client: ky.create({
        prefixUrl: 'https://server.test',
        fetch: async () => limited(retryAfter),
      }),
    },
  } as never);
  const error = await handler
    .handleMutation({
      type: 'page.share',
      action: 'read-export',
      pageId: page,
      reportLimit: true,
      userId: 'me',
    })
    .catch((cause: MutationError) => cause);
  expect(error).toMatchObject({
    code: 'too_many_requests',
    retryAfter: 60_000,
  });
});

it('asks for no page before the time given for another one', async () => {
  executeMutation.mockResolvedValueOnce({
    success: false,
    error: { code: 'too_many_requests', message: '', retryAfter: 60_000 },
  });
  const reader = createExportReader('me', 'account');
  const first = reader.read('first', 0);
  await pass(0);
  const second = reader.read('second', 0);
  await pass(59_900);
  expect(executeMutation).toHaveBeenCalledOnce();
  await pass(1_100);
  await Promise.all([first, second]);
  expect(executeMutation).toHaveBeenCalledTimes(3);
});

it.each([undefined, 'soon', '-5'])(
  'asks again every ten seconds for three minutes when told %s',
  async (retryAfter) => {
    fetch.mockImplementation(async () => limited(retryAfter));
    const file = createExportReader('me', 'account')
      .readFile('file')
      .catch((cause: Error) => cause);
    await pass(9_900);
    expect(fetch).toHaveBeenCalledOnce();
    await pass(1_100);
    expect(fetch).toHaveBeenCalledTimes(2);
    await pass(200_000);
    expect(await file).toMatchObject({
      message: expect.stringContaining('takes no more requests for now'),
    });
    expect(fetch).toHaveBeenCalledTimes(19);
  }
);

it('stops at once when the server asks for a very long wait', async () => {
  fetch.mockImplementation(async () => limited('7200'));
  const reader = createExportReader('me', 'account');
  const told = { message: expect.stringContaining('about 2 hours') };
  const file = reader.readFile('file').catch((cause: Error) => cause);
  await pass(0);
  expect(await file).toMatchObject(told);
  // Trying again does not ask the server before that time either.
  await expect(reader.readFile('file')).rejects.toMatchObject(told);
  expect(fetch).toHaveBeenCalledOnce();
});

const other = generateId(IdType.Page);
const showTsuzunowa = async () => {
  const content = (nodeId: string) => (
    <TsuzunowaExport
      nodeId={nodeId}
      title="Sample"
      disabled={false}
      onBusy={() => {}}
    />
  );
  const view = render(content(page));
  fireEvent.click(
    screen.getByRole('button', { name: 'Check what will be exported' })
  );
  await pass(100);
  return {
    ...view,
    showOther: () => view.rerender(content(other)),
    start: () =>
      fireEvent.click(
        screen.getByRole('button', { name: 'Download Tsuzunowa file' })
      ),
    saved: () => save.mock.calls.length,
  };
};
const showNotion = async () => {
  const download = vi
    .spyOn(notionExports, 'downloadNotionZip')
    .mockImplementation(() => {});
  const content = (nodeId: string) => (
    <PageExportProvider>
      <PageExportSettings />
      <PageExport title="Sample" nodeId={nodeId}>
        <p>Body</p>
      </PageExport>
    </PageExportProvider>
  );
  const view = render(content(page));
  fireEvent.pointerDown(screen.getByRole('button', { name: 'Page settings' }), {
    button: 0,
    ctrlKey: false,
    pointerType: 'mouse',
  });
  await pass(100);
  fireEvent.click(screen.getByRole('menuitem', { name: 'Export page' }));
  await pass(100);
  return {
    ...view,
    showOther: () => view.rerender(content(other)),
    start: () =>
      fireEvent.click(screen.getByRole('button', { name: 'Notion ZIP' })),
    saved: () => download.mock.calls.length,
  };
};

const exports = [
  ['Tsuzunowa file', showTsuzunowa],
  ['Notion ZIP', showNotion],
] as const;

it.each(exports)('saves a %s that is left to finish', async (_name, show) => {
  const { start, saved } = await show();
  start();
  await pass(1_000);
  expect(saved()).toBe(1);
});

it.each(
  exports.flatMap(([name, show]) => [
    [name, 'is stopped', show] as const,
    [name, 'leaves the screen', show] as const,
    [name, 'makes way for another page', show] as const,
  ])
)(
  'saves no %s that %s before its last attachment arrives',
  async (_name, how, show) => {
    const { start, saved, unmount, showOther } = await show();
    let arrive = (_response: unknown) => {};
    fetch
      .mockImplementationOnce(async () => image())
      .mockImplementationOnce(
        () => new Promise((resolve) => (arrive = resolve))
      );
    start();
    await pass(100);
    expect(fetch).toHaveBeenCalledTimes(2);
    if (how === 'is stopped') {
      fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
      await pass(0);
      // Free at once, without waiting for the answer.
      expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
    } else if (how === 'leaves the screen') unmount();
    else showOther();
    arrive(image());
    await pass(1_000);
    expect(saved()).toBe(0);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
  }
);

it.each(exports)(
  'shows how long a %s waits, and asks no more once stopped',
  async (_name, show) => {
    const { start, saved } = await show();
    fetch.mockResolvedValueOnce(limited('150'));
    start();
    await pass(1_000);
    expect(screen.getByRole('status')).toHaveTextContent('about 3 minutes');
    await pass(100_000);
    expect(screen.getByRole('status')).toHaveTextContent('about 50 seconds');
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    await pass(300_000);
    expect(screen.queryByRole('status')).toBeNull();
    expect(fetch).toHaveBeenCalledOnce();
    expect(saved()).toBe(0);
  }
);

it('makes no file with attachments missing because of the request limit', async () => {
  const { start, saved } = await showTsuzunowa();
  fetch
    .mockImplementationOnce(async () => image())
    .mockImplementation(async () => limited('7200'));
  start();
  await pass(1_000);
  expect(screen.getByRole('alert')).toHaveTextContent('about 2 hours');
  expect(saved()).toBe(0);
});
