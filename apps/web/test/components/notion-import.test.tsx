import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { strToU8, zipSync } from 'fflate';
import type { ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

import { LIBRARY_DOMAIN } from '@colanode/client/types';
import { NotionImportDialog } from '@colanode/ui/components/pages/notion-import-dialog';
import { ServerContext } from '@colanode/ui/contexts/server';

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
  useWorkspace: () => ({ userId: 'editor', workspaceId: 'workspace' }),
}));
it('previews before writing and then links to fresh imported pages', async () => {
  const bytes = zipSync({ 'Page.md': strToU8('# Page\n\nHello **world**') });
  const file = new File([new Uint8Array(bytes)], 'notion.zip', {
    type: 'application/zip',
  });
  Object.defineProperty(file, 'arrayBuffer', {
    value: async () => bytes.buffer,
  });
  const executeMutation = vi
    .fn()
    .mockResolvedValue({ success: true, output: {} });
  Object.assign(window, { colanode: { executeMutation } });
  render(<NotionImportDialog parentId="parent" onClose={() => {}} />);
  fireEvent.change(screen.getByLabelText('Notion export ZIP'), {
    target: { files: [file] },
  });
  await screen.findByText('1 pages · 0 databases · 0 rows · 0 images');
  expect(executeMutation).not.toHaveBeenCalled();
  const createObjectURL = vi.fn((_blob: Blob) => 'blob:preview');
  const revokeObjectURL = vi.fn();
  const anchorClick = vi
    .spyOn(HTMLAnchorElement.prototype, 'click')
    .mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.download).toBe('migration-report.plan.json');
      expect(this.href).toBe('blob:preview');
    });
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL = createObjectURL;
      static revokeObjectURL = revokeObjectURL;
    }
  );
  vi.useFakeTimers();
  try {
    fireEvent.click(
      screen.getByRole('button', { name: 'Download migration preview report' })
    );
    expect(anchorClick).toHaveBeenCalledOnce();
    expect(createObjectURL.mock.calls[0]?.[0].type).toBe('application/json');
    expect(executeMutation).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:preview');
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    anchorClick.mockRestore();
  }
  fireEvent.click(screen.getByRole('button', { name: 'Import as new pages' }));
  await screen.findByRole('link', { name: 'Open imported pages' });
  await waitFor(() => expect(executeMutation).toHaveBeenCalledTimes(3));
  expect(executeMutation.mock.calls[0]?.[0]).toMatchObject({
    type: 'node.create',
    attributes: { type: 'page', parentId: 'parent' },
  });
  expect(executeMutation.mock.calls[2]?.[0].type).toBe('document.update');
});

it.each([
  [LIBRARY_DOMAIN, false],
  ['server.test', true],
])('speaks of the server only where there is one: %s', async (domain, has) => {
  const bytes = zipSync({ 'Books.csv': strToU8('Name,Note\nDune,Spice') });
  const file = new File([new Uint8Array(bytes)], 'notion.zip');
  Object.defineProperty(file, 'arrayBuffer', {
    value: async () => bytes.buffer,
  });
  Object.assign(window, {
    colanode: {
      executeMutation: vi.fn().mockResolvedValue({ success: true, output: {} }),
    },
  });
  const onClose = vi.fn();
  render(
    <ServerContext.Provider value={{ domain } as never}>
      <NotionImportDialog parentId="parent" onClose={onClose} />
    </ServerContext.Provider>
  );
  fireEvent.change(screen.getByLabelText('Notion export ZIP'), {
    target: { files: [file] },
  });
  fireEvent.click(
    await screen.findByRole('button', { name: 'Import as new pages' })
  );
  const link = await screen.findByRole('link', { name: 'Open imported pages' });
  await screen.findByText(/· Saved/);
  expect(screen.queryAllByText(/server/).length > 0).toBe(has);
  fireEvent.click(link);
  expect(onClose).toHaveBeenCalledOnce();
});
