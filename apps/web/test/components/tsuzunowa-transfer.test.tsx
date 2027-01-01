import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

import type { LocalDatabaseNode } from '@colanode/client/types';
import { generateId, IdType, type DatabaseAttributes } from '@colanode/core';
import { NotionImportDialog } from '@colanode/ui/components/pages/notion-import-dialog';
import { TsuzunowaExport } from '@colanode/ui/components/pages/tsuzunowa-export';
import { TsuzunowaImportDialog } from '@colanode/ui/components/pages/tsuzunowa-import-dialog';
import { createExportReader } from '@colanode/ui/lib/transfer/client';

import { TransferWorkspace } from '../helpers/transfer-workspace';

const viewer = vi.hoisted(() => ({ role: 'collaborator' }));
// The link needs a router, and only where it leads is of interest here.
vi.mock('@colanode/ui/components/nodes/node-link', () => ({
  NodeLink: ({
    nodeId,
    onOpen,
    children,
  }: {
    nodeId: string;
    onOpen: () => void;
    children: ReactNode;
  }) => (
    <a href={`/here/${nodeId}`} onClick={onOpen}>
      {children}
    </a>
  ),
}));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({
    ...viewer,
    userId: 'me',
    accountId: 'account',
    workspaceId: 'here',
  }),
}));

const person = (name: string) => ({
  id: generateId(IdType.User),
  name,
  email: `${name.toLowerCase()}@x.test`,
});
let source: TransferWorkspace;
let database: string;
const alice = person('Alice');
const field = generateId(IdType.Field);

beforeEach(() => {
  viewer.role = 'collaborator';
  source = new TransferWorkspace('old', 'https://old.example.test', [alice]);
  database = source.create(IdType.Database, {
    type: 'database',
    parentId: 'space',
    name: 'Tasks',
    fields: {
      [field]: { id: field, type: 'collaborator', name: 'Owner', index: 'a0' },
    },
  });
  source.create(IdType.Record, {
    type: 'record',
    parentId: database,
    databaseId: database,
    name: 'First',
    fields: { [field]: { type: 'string_array', value: [alice.id] } },
  });
});

it('waits when the server takes no more requests for now', async () => {
  vi.useFakeTimers();
  const answers = [new Response(null, { status: 429 }), new Response('bytes')];
  const fetch = vi.fn(async () => answers.shift()!);
  vi.stubGlobal('fetch', fetch);
  Object.assign(window, {
    colanode: {
      executeQuery: async () => ({ url: 'https://x.test/', headers: {} }),
    },
  });
  try {
    const file = createExportReader('me', 'account').readFile('file');
    await vi.advanceTimersByTimeAsync(9_900);
    expect(fetch).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(200);
    expect(await (await file).text()).toBe('bytes');

    const replies = [
      { success: false, error: { code: 'too_many_requests', message: '' } },
      {
        success: true,
        output: { action: 'read-export', snapshot: { id: 'page' } },
      },
    ];
    window.colanode.executeMutation = vi.fn(async () =>
      replies.shift()
    ) as never;
    const onWait = vi.fn();
    const page = createExportReader('me', 'account', onWait).read('page', 0);
    await vi.advanceTimersByTimeAsync(10_100);
    expect(await page).toEqual({ id: 'page' });
    expect(onWait).toHaveBeenCalledWith(
      'Waiting until the server takes more requests…'
    );
    expect(onWait).toHaveBeenLastCalledWith(null);
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

const choose = (label: string, bytes: Uint8Array) => {
  const file = new File([bytes as Uint8Array<ArrayBuffer>], 'tasks.zip');
  Object.defineProperty(file, 'arrayBuffer', {
    value: async () => bytes.slice().buffer,
  });
  fireEvent.change(screen.getByLabelText(label), { target: { files: [file] } });
};

it('shows what would be exported and writes the file only when asked', async () => {
  source.connect();
  const createObjectURL = vi.fn((_blob: Blob) => 'blob:file');
  URL.createObjectURL = createObjectURL;
  URL.revokeObjectURL = vi.fn();
  const click = vi
    .spyOn(HTMLAnchorElement.prototype, 'click')
    .mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.download).toBe('Tasks.tsuzunowa.zip');
    });
  render(
    <TsuzunowaExport
      nodeId={database}
      title="Tasks"
      disabled={false}
      onBusy={() => {}}
    />
  );
  expect(screen.getByText(/Roles, sharing, comments/)).toBeTruthy();
  fireEvent.click(
    screen.getByRole('button', { name: 'Check what will be exported' })
  );
  await screen.findByText('0 pages · 1 database · 1 row · 0 attachments');
  expect(createObjectURL).not.toHaveBeenCalled();
  expect(screen.getByRole('checkbox').getAttribute('aria-checked')).toBe(
    'false'
  );
  fireEvent.click(
    screen.getByRole('button', { name: 'Download Tsuzunowa file' })
  );
  await screen.findByText('The file was downloaded.');
  expect(click).toHaveBeenCalledOnce();
  click.mockRestore();
});

it('offers no email addresses to a guest', async () => {
  viewer.role = 'guest';
  source.connect();
  render(
    <TsuzunowaExport
      nodeId={database}
      title="Tasks"
      disabled={false}
      onBusy={() => {}}
    />
  );
  fireEvent.click(
    screen.getByRole('button', { name: 'Check what will be exported' })
  );
  await screen.findByText(/holds the names of 1 person/);
  expect(screen.queryByRole('checkbox')).toBeNull();
});

it('names people without an empty address when choosing who is who', async () => {
  const { bytes } = await source.export(database);
  new TransferWorkspace('here', 'https://new.test', [
    { ...person('Bob'), email: '' },
    person('Carol'),
  ]).connect();
  render(<TsuzunowaImportDialog parentId="space" onClose={() => {}} />);
  choose('Tsuzunowa file', bytes);
  await screen.findByText('0 pages · 1 database · 1 row · 0 attachments');
  expect(screen.getByRole('option', { name: 'Bob' })).toBeTruthy();
  expect(
    screen.getByRole('option', { name: 'Carol (carol@x.test)' })
  ).toBeTruthy();
});

it('writes nothing until the import is confirmed, and links the chosen person', async () => {
  const { bytes } = await source.export(database);
  const [bob, carol] = [person('Bob'), person('Carol')];
  const target = new TransferWorkspace('here', 'https://new.test', [
    bob,
    carol,
  ]);
  const calls = target.connect();
  render(<TsuzunowaImportDialog parentId="space" onClose={() => {}} />);
  choose('Tsuzunowa file', bytes);
  await screen.findByText('0 pages · 1 database · 1 row · 0 attachments');
  expect(screen.getByText(/kept by name in a text column/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Person for Alice'), {
    target: { value: carol.id },
  });
  expect(screen.queryByText(/kept by name in a text column/)).toBeNull();
  expect(calls).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: 'Import as new pages' }));
  await screen.findByText(/Everything was imported/);
  const link = screen.getByRole('link', { name: 'Open imported page' });
  const root = link.getAttribute('href')!.split('/')[2]!;
  const { fields } = target.nodes.get(root) as DatabaseAttributes;
  expect(target.children(root, 'record')[0]!.attributes).toMatchObject({
    name: 'First',
    fields: { [Object.keys(fields)[0]!]: { value: [carol.id] } },
  });
  expect(
    screen.queryByRole('button', { name: 'Import as new pages' })
  ).toBeNull();
});

it('names what did not arrive', async () => {
  const { bytes } = await source.export(database);
  const target = new TransferWorkspace('here', 'https://new.test', [alice]);
  target.connect();
  target.refuse = (input) =>
    (input.attributes as { type?: string })?.type === 'record'
      ? 'No room left.'
      : undefined;
  render(<TsuzunowaImportDialog parentId="space" onClose={() => {}} />);
  choose('Tsuzunowa file', bytes);
  fireEvent.click(
    await screen.findByRole('button', { name: 'Import as new pages' })
  );
  await screen.findByText(/Not everything was imported/);
  expect(screen.getByRole('alert').textContent).toContain(
    '“First”: No room left.'
  );
});

it('says why a file is refused, and where a Tsuzunowa file belongs', async () => {
  const { bytes } = await source.export(database);
  const { unmount } = render(
    <TsuzunowaImportDialog parentId="space" onClose={() => {}} />
  );
  choose('Tsuzunowa file', new Uint8Array([1, 2, 3]));
  await waitFor(() =>
    expect(screen.getByRole('alert').textContent).toBeTruthy()
  );
  unmount();
  render(<NotionImportDialog parentId="space" onClose={() => {}} />);
  choose('Notion export ZIP', bytes);
  await screen.findByText(/This is a Tsuzunowa file/);
});

it('offers to add the rows to the database it was opened from', async () => {
  const { bytes } = await source.export(database);
  const target = new TransferWorkspace('here', 'https://new.test', [alice]);
  const stage = generateId(IdType.Field);
  const mine = target.create(IdType.Database, {
    type: 'database',
    parentId: 'space',
    name: 'Mine',
    fields: {
      [stage]: { id: stage, type: 'text', name: 'Stage', index: 'a0' },
    },
  });
  target.connect();
  render(
    <TsuzunowaImportDialog
      parentId="space"
      database={
        { id: mine, ...target.nodes.get(mine) } as unknown as LocalDatabaseNode
      }
      onClose={() => {}}
    />
  );
  choose('Tsuzunowa file', bytes);
  await screen.findByText('Columns without a match (1)');
  expect(screen.getByText('Owner: 1 value left out')).toBeTruthy();
  fireEvent.click(screen.getByLabelText('Create a new database next to it'));
  expect(
    screen.getByRole('button', { name: 'Import as new pages' })
  ).toBeTruthy();
  fireEvent.click(screen.getByLabelText('Add them to Mine'));
  fireEvent.click(screen.getByRole('button', { name: 'Add the rows' }));
  await screen.findByText(/Everything was imported/);
  expect(target.children(mine, 'record')).toHaveLength(1);
  expect(
    screen.getByRole('link', { name: 'Open the database' }).getAttribute('href')
  ).toBe(`/here/${mine}`);
});

it('asks which column is meant, and shows the preview again when they change', async () => {
  const text = (name: string, index: string) => ({
    id: generateId(IdType.Field),
    type: 'text' as const,
    name,
    index,
  });
  const memo = text('Memo', 'a0');
  const from = source.create(IdType.Database, {
    type: 'database',
    parentId: 'space',
    name: 'Shots',
    fields: { [memo.id]: memo },
  });
  source.create(IdType.Record, {
    type: 'record',
    parentId: from,
    databaseId: from,
    name: 'First',
    fields: { [memo.id]: { type: 'text', value: 'Hello' } },
  });
  const { bytes } = await source.export(from);

  const target = new TransferWorkspace('here', 'https://new.test');
  const [first, second] = [text('Memo', 'a0'), text('Memo', 'a1')];
  const attributes = (...fields: (typeof first)[]): DatabaseAttributes => ({
    type: 'database',
    parentId: 'space',
    name: 'Mine',
    fields: Object.fromEntries(fields.map((item) => [item.id, item])),
  });
  const mine = target.create(IdType.Database, attributes(first, second));
  target.connect();
  render(
    <TsuzunowaImportDialog
      parentId="space"
      database={
        { id: mine, ...target.nodes.get(mine) } as unknown as LocalDatabaseNode
      }
      onClose={() => {}}
    />
  );
  choose('Tsuzunowa file', bytes);
  const select = (await screen.findByLabelText(
    'Column for Memo, column 1 of the file'
  )) as HTMLSelectElement;
  expect(select.value).toBe('');
  expect(screen.getByText('1 value, such as “Hello”')).toBeTruthy();
  fireEvent.change(select, { target: { value: second.id } });

  // Somebody renames the chosen column before the import starts.
  target.nodes.set(mine, attributes(first, { ...second, name: 'Remarks' }));
  fireEvent.click(screen.getByRole('button', { name: 'Add the rows' }));
  await screen.findByText(/Nothing was written/);
  expect(target.children(mine)).toEqual([]);
  // Only one is left, so there is nothing to choose any more.
  expect(screen.queryByLabelText(/Column for Memo/)).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Add the rows' }));
  await screen.findByText(/Everything was imported/);
  expect(target.children(mine, 'record')[0]!.attributes).toMatchObject({
    fields: { [first.id]: { type: 'text', value: 'Hello' } },
  });
});
