import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import type {
  ServerStorage as Storage,
  ServerStorageOverview,
  StorageRule,
} from '@colanode/core';
import { ServerStorage } from '@colanode/ui/components/accounts/storage/server-storage';

const mb = 1024 ** 2;
const rule: StorageRule = {
  workspaces: 'all',
  kinds: null,
  minBytes: 100 * mb,
  storageId: 'archive',
};
const archive: Storage = {
  id: 'archive',
  type: 's3',
  movable: true,
  registered: true,
  confirmed: true,
  taken: false,
  check: null,
  canResume: false,
  stopReason: null,
  connection: 'ok',
  onUploadDisk: false,
  lastMovedAt: null,
  stored: { files: 0, bytes: 0 },
  waiting: { files: 0, bytes: 0 },
  problems: [],
};
const base: ServerStorageOverview = {
  enabled: false,
  rules: [rule],
  version: 3,
  updatedAt: null,
  updatedBy: null,
  storages: [archive],
  hasIdentityDirectory: true,
  disk: {
    totalBytes: 1000 * mb,
    freeBytes: 500 * mb,
    floorBytes: 100 * mb,
    uploadsWait: false,
    freeable: { files: 0, bytes: 0 },
  },
  workspaces: [
    { id: 'w1', name: 'Films', personal: false },
    { id: 'w2', name: 'Notes', personal: true },
  ],
};

const executeQuery = vi.fn();
const executeMutation = vi.fn();
let overview: ServerStorageOverview;
const show = (changes: Partial<ServerStorageOverview> = {}) => {
  overview = { ...base, ...changes };
  executeQuery.mockImplementation(
    async (input: { type: string; rules: StorageRule[] }) =>
      input.type === 'server.storage'
        ? overview
        : {
            rules: input.rules.map((_, index) => ({
              files: index + 1,
              bytes: mb,
            })),
            unmatched: { files: 9, bytes: mb },
          }
  );
  executeMutation.mockResolvedValue({
    success: true,
    output: { success: true },
  });
  window.colanode = { executeQuery, executeMutation } as never;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ServerStorage accountId="account" />
    </QueryClientProvider>
  );
};
const button = (name: string) => screen.findByRole('button', { name });
beforeEach(() => vi.clearAllMocks());

it('explains how to begin when nothing is configured', async () => {
  show({ storages: [], rules: [] });
  expect(
    await screen.findByText(/No external storage is set up/)
  ).toBeVisible();
  expect(screen.queryByText('Rules')).toBeNull();
});

it('warns about keys for test servers before it is turned on', async () => {
  show();
  fireEvent.click(await button('Turn on external storage'));
  const dialog = await screen.findByRole('alertdialog');
  expect(dialog).toHaveTextContent(
    'Never give a test server a key that may write to this storage'
  );
  expect(executeMutation).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole('button', { name: 'Turn on' }));
  await waitFor(() =>
    expect(executeMutation).toHaveBeenCalledWith({
      type: 'server.storage.change',
      accountId: 'account',
      operation: 'save',
      enabled: true,
      rules: [rule],
      expectedVersion: 3,
    })
  );
});

it('registers a storage only after a confirmation', async () => {
  show({
    storages: [{ ...archive, registered: false, connection: null }],
    rules: [],
  });
  expect(await button('Turn on external storage')).toBeDisabled();
  expect(await button('Add rule')).toBeDisabled();
  fireEvent.click(await button('Register archive'));
  const dialog = await screen.findByRole('alertdialog');
  expect(dialog).toHaveTextContent(
    'Never give a test server a key that may write'
  );
  fireEvent.click(within(dialog).getByRole('button', { name: 'Register' }));
  await waitFor(() =>
    expect(executeMutation).toHaveBeenCalledWith({
      type: 'server.storage.change',
      accountId: 'account',
      operation: 'register',
      storageId: 'archive',
    })
  );
});

const check = {
  state: 'done',
  task: null,
  objects: 9,
  startedAt: '2026-12-01T00:00:00.000Z',
  finishedAt: '2026-12-01T00:05:00.000Z',
  error: null,
  otherServer: false,
  foreign: false,
  report: {
    inPlace: { files: 5, bytes: 5000 },
    waiting: { files: 1, bytes: 100 },
    unknown: { files: 1, bytes: 100 },
  },
  found: 2,
  lost: [
    { workspaceId: 'w1', workspace: 'Example', files: 1, fileIds: ['file1'] },
  ],
} as const;

it('goes from a stop through a check to writing again', async () => {
  const stopped = {
    ...archive,
    stopReason: 'NUMBER_IS_BEHIND',
    check: { ...check, lost: [...check.lost] },
  };
  show({ storages: [stopped] });
  expect(await screen.findByText(/5 files.*in place/)).toBeVisible();
  expect(screen.getByText(/2 files no longer on this server/)).toBeVisible();
  expect(screen.getByText(/1 file missing/)).toHaveTextContent('Example');
  expect(screen.getByText(/does not know/)).toHaveTextContent(
    'Nothing deletes them by itself'
  );
  expect(
    screen.queryByRole('button', { name: /Let this server write/ })
  ).toBeNull();
  fireEvent.click(await button('Reconnect files in archive'));
  await waitFor(() =>
    expect(executeMutation).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'repair', storageId: 'archive' })
    )
  );
  fireEvent.click(await button('Check archive'));
  await waitFor(() =>
    expect(executeMutation).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'check', storageId: 'archive' })
    )
  );
});

it('writes again after a check only once that is confirmed', async () => {
  show({
    storages: [
      {
        ...archive,
        stopReason: 'NUMBER_IS_BEHIND',
        canResume: true,
        check: { ...check, found: 0, lost: [] },
      },
    ],
  });
  fireEvent.click(await button('Let this server write to archive'));
  const dialog = await screen.findByRole('alertdialog');
  expect(dialog).toHaveTextContent('Never do this on a test server');
  expect(executeMutation).not.toHaveBeenCalled();
  const write = within(dialog).getByRole('button', { name: 'Let it write' });
  expect(write).toBeDisabled();
  fireEvent.click(
    within(dialog).getByRole('checkbox', { name: /can no longer write/ })
  );
  fireEvent.click(write);
  await waitFor(() =>
    expect(executeMutation).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'resume', storageId: 'archive' })
    )
  );
});

it('tells about another server, and a storage that is taken', async () => {
  show({
    storages: [
      {
        ...archive,
        registered: false,
        confirmed: false,
        connection: null,
        taken: true,
        check: { ...check, otherServer: true, found: 0, lost: [] },
      },
    ],
  });
  expect(
    await screen.findByText('This storage already belongs to a server')
  ).toBeVisible();
  expect(
    screen.getByText(/Another server is changing this storage right now/)
  ).toBeVisible();
  expect(screen.queryByRole('button', { name: /Register/ })).toBeNull();
  expect(await button('Check archive')).toBeEnabled();
});

it('lets this server write only after a check and a warning', async () => {
  const unconfirmed = { ...archive, confirmed: false };
  show({ storages: [unconfirmed] });
  expect(await screen.findByRole('alert')).toHaveTextContent(
    /only reads from this storage.*right for a test server.*Then check the storage/
  );
  expect(await button('Check archive')).toBeEnabled();
  expect(
    screen.queryByRole('button', { name: /Let this server write/ })
  ).toBeNull();
  cleanup();

  show({
    storages: [
      {
        ...unconfirmed,
        canResume: true,
        check: { ...check, found: 0, lost: [] },
      },
    ],
  });
  fireEvent.click(await button('Let this server write to archive'));
  const dialog = await screen.findByRole('alertdialog');
  expect(dialog).toHaveTextContent('Never do this on a test server');
  expect(dialog).toHaveTextContent('can then only read');
  expect(dialog).toHaveTextContent('has lost its connection to the storage');
  expect(executeMutation).not.toHaveBeenCalled();
  const write = within(dialog).getByRole('button', { name: 'Let it write' });
  expect(write).toBeDisabled();
  fireEvent.click(
    within(dialog).getByRole('checkbox', { name: /can no longer write/ })
  );
  fireEvent.click(write);
  await waitFor(() =>
    expect(executeMutation).toHaveBeenCalledWith({
      type: 'server.storage.change',
      accountId: 'account',
      operation: 'resume',
      storageId: 'archive',
      originalCannotWrite: true,
    })
  );
});

it('asks for the identity directory before anything can be set up', async () => {
  show({
    hasIdentityDirectory: false,
    storages: [{ ...archive, registered: false, confirmed: false }],
  });
  expect(await button('Register archive')).toBeDisabled();
  expect(screen.getByText('storage.transfer.identityDirectory')).toBeVisible();
});

it('tells a wait that ends by itself from one that does not', async () => {
  const disk = { ...base.disk!, freeBytes: 50 * mb, uploadsWait: true };
  show({
    enabled: true,
    disk: { ...disk, freeable: { files: 2, bytes: 70 * mb } },
  });
  expect(await screen.findByRole('alert')).toHaveTextContent(
    /waiting for room.*50 MB is free.*once 50 MB more is free.*frees up to 70 MB/
  );

  document.body.innerHTML = '';
  show({ enabled: true, disk });
  const stuck = await screen.findByRole('alert');
  expect(stuck).toHaveTextContent('stopped until someone makes room');
  expect(stuck).toHaveTextContent('Delete pages or attachments');
  expect(stuck).toHaveTextContent('Give this server a larger disk');
  expect(stuck).toHaveTextContent('A new rule does not help');

  // Moving everything it can would not end the wait either.
  document.body.innerHTML = '';
  show({
    enabled: true,
    disk: { ...disk, freeable: { files: 2, bytes: 20 * mb } },
  });
  const short = await screen.findByRole('alert');
  expect(short).toHaveTextContent('stopped until someone makes room');
  expect(short).toHaveTextContent('free 20 MB by itself, which is not enough');
});

it('does not promise room from files that stay on the same disk', async () => {
  const waiting = { files: 1, bytes: 10 * mb };
  const disk = {
    totalBytes: 64 * mb,
    freeBytes: 14 * mb,
    floorBytes: 20 * mb,
    uploadsWait: true,
    freeable: { files: 0, bytes: 0 },
  };
  show({
    enabled: true,
    storages: [{ ...archive, type: 'file', onUploadDisk: true, waiting }],
    disk,
  });
  const stuck = (await screen.findAllByRole('alert'))[0]!;
  expect(stuck).toHaveTextContent('stopped until someone makes room');
  expect(stuck).toHaveTextContent('once 6 MB more is free');
  expect(stuck).toHaveTextContent('cannot free any room by itself');
  expect(stuck).toHaveTextContent(
    'wait to be moved to archive, but that is on the same disk'
  );
  expect(stuck).not.toHaveTextContent('start by themselves');

  // The same files on their way to another disk do make room.
  document.body.innerHTML = '';
  show({
    enabled: true,
    storages: [{ ...archive, waiting }],
    disk: { ...disk, freeable: waiting },
  });
  const wait = await screen.findByRole('alert');
  expect(wait).toHaveTextContent('start by themselves');
  expect(wait).not.toHaveTextContent('same disk');
});

it('says why a storage is stopped, gone or stuck', async () => {
  show({
    storages: [
      { ...archive, id: 'one', stopReason: 'NUMBER_IS_BEHIND' },
      { ...archive, id: 'two', connection: 'marker_missing' },
      { ...archive, id: 'three', connection: 'unreachable' },
      { ...archive, id: 'four', type: null, movable: false },
      { ...archive, id: 'five', type: 'file', onUploadDisk: true },
      {
        ...archive,
        id: 'six',
        problems: [
          { code: 'ENOSPC', files: 2, final: false },
          { code: 'SomethingNew', files: 1, final: true },
        ],
      },
    ],
  });
  await screen.findByText('one', { selector: 'span' });
  const card = (id: string) =>
    screen.getByText(id, { selector: 'span' }).closest('li')!;
  expect(card('one')).toHaveTextContent('restored from a backup');
  expect(card('one')).toHaveTextContent('Stopped');
  expect(card('two')).toHaveTextContent('may not be mounted');
  expect(card('three')).toHaveTextContent('does not answer');
  expect(card('four')).toHaveTextContent('has no configuration');
  expect(card('five')).toHaveTextContent('Moving files there frees no room');
  expect(card('six')).toHaveTextContent('2 files: the storage is full.');
  expect(card('six')).toHaveTextContent('1 file: SomethingNew. They stay');
});

it('edits rules, shows how far they reach and saves them in order', async () => {
  show();
  expect(
    await screen.findByText(/1 file, 1 MB would fit this rule/)
  ).toBeVisible();
  const save = await button('Save rules');
  expect(save).toBeDisabled();
  fireEvent.click(await button('Add rule'));
  const second = within(await screen.findByLabelText('Rule 2'));
  fireEvent.change(second.getByLabelText('Workspaces'), {
    target: { value: 'only' },
  });
  expect(second.getByRole('alert')).toHaveTextContent('at least one workspace');
  expect(save).toBeDisabled();
  // Personal workspaces can only be named.
  fireEvent.click(second.getByLabelText('Notes (personal)'));
  fireEvent.change(second.getByLabelText('Kinds of files'), {
    target: { value: 'some' },
  });
  fireEvent.click(second.getByLabelText('Videos'));
  fireEvent.change(second.getByLabelText('Size in MB, at least'), {
    target: { value: '1.5' },
  });
  fireEvent.change(second.getByLabelText('Goes to'), {
    target: { value: 'primary' },
  });
  expect(await button('Turn on external storage')).toBeDisabled();
  expect(
    await screen.findByText(/2 files, 1 MB would fit this rule/)
  ).toBeVisible();
  fireEvent.click(await button('Move rule 2 up'));
  fireEvent.click(save);
  await waitFor(() =>
    expect(executeMutation).toHaveBeenCalledWith({
      type: 'server.storage.change',
      operation: 'save',
      accountId: 'account',
      enabled: false,
      rules: [
        {
          workspaces: { only: ['w2'] },
          kinds: ['video'],
          minBytes: 1.5 * mb,
          storageId: 'primary',
        },
        rule,
      ],
      expectedVersion: 3,
    })
  );
});

it('does not save over a change made elsewhere', async () => {
  show();
  fireEvent.click(await button('Remove rule 1'));
  expect(await button('Save rules')).toBeEnabled();
  overview = { ...base, version: 4, rules: [rule, rule] };
  fireEvent.click(await button('Refresh'));
  expect(await screen.findByText(/changed elsewhere/)).toBeVisible();
  expect(await button('Save rules')).toBeDisabled();
  fireEvent.click(await button('Discard changes'));
  expect(await screen.findByLabelText('Rule 2')).toBeVisible();

  // Without changes of its own, the list just follows.
  overview = { ...base, version: 5, rules: [] };
  fireEvent.click(await button('Refresh'));
  expect(await screen.findByText(/There are no rules/)).toBeVisible();
});
