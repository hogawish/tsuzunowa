import { render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

import { DatabaseNodeView } from '@colanode/ui/editor/views/database';
import { buildPageExport } from '@colanode/ui/lib/page-export';

const state = vi.hoisted(() => ({
  syncing: true,
  failed: false,
  loading: false,
}));
vi.mock('@tanstack/react-db', () => ({
  eq: vi.fn(),
  useLiveQuery: (_q: unknown, deps: unknown[]) => {
    const id = deps.at(-1);
    if (id === 'missing')
      return { isError: state.failed, isLoading: state.loading };
    if (id === 'denied')
      return {
        data: { id, type: 'database', name: 'Secret', parentId: 'private' },
      };
    if (id === 'private')
      return { data: { id, type: 'space', collaborators: {} } };
    if (id === 'shared')
      return {
        data: { id, type: 'space', collaborators: { user: 'viewer' } },
      };
    return {
      data: { id, type: 'database', name: 'Visible', parentId: 'shared' },
    };
  },
}));
vi.mock('@colanode/ui/hooks/use-roots-syncing', () => ({
  useRootsSyncing: () => state.syncing,
}));
vi.mock('@colanode/ui/contexts/server', () => ({ useChatEnabled: () => true }));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({ userId: 'user', collections: { nodes: {} } }),
}));
vi.mock('@colanode/ui/components/databases/deferred-database', () => ({
  DeferredDatabase: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@colanode/ui/components/databases/database-frame', () => ({
  DatabaseFrame: () => <span data-export-file-loading />,
}));
vi.mock('@colanode/ui/components/databases/database', () => ({
  Database: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@colanode/ui/components/databases/database-views', () => ({
  DatabaseViews: () => <p>Visible row</p>,
}));
vi.mock('@colanode/ui/components/avatars/avatar', () => ({
  Avatar: () => null,
}));
vi.mock('@colanode/ui/components/ui/link', () => ({ Link: () => null }));
vi.mock('@tiptap/react', () => ({ NodeViewWrapper: 'div' }));

it('waits through missing sync, exports settled placeholders and refuses a real read error', async () => {
  const tree = () => (
    <div>
      <p>Page text</p>
      {['visible', 'missing', 'denied'].map((id, i) => (
        <DatabaseNodeView
          key={id}
          {...({
            node: { attrs: { id: 'block-' + i, sourceDatabaseId: id } },
          } as React.ComponentProps<typeof DatabaseNodeView>)}
        />
      ))}
    </div>
  );
  const mounted = render(tree());
  const source = mounted.container;
  expect(source.querySelectorAll('[data-export-file-loading]')).toHaveLength(1);
  expect(source.textContent).not.toContain('Secret');
  let finished = false;
  const pending = buildPageExport(source, 'Title').then((html) => {
    finished = true;
    return html;
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(finished).toBe(false);
  state.syncing = false;
  state.loading = true;
  mounted.rerender(tree());
  expect(source.querySelector('[data-export-file-loading]')).not.toBeNull();
  state.loading = false;
  mounted.rerender(tree());
  const html = await pending;
  expect(html).toContain('Page text');
  expect(html).toContain('Visible row');
  expect(html.match(/Linked database unavailable/g)).toHaveLength(2);
  expect(html).not.toContain('Secret');
  state.failed = true;
  mounted.rerender(tree());
  await expect(buildPageExport(source, 'Title')).rejects.toThrow(/database/i);
});

it('names a database above its table, linked or not', () => {
  state.loading = false;
  const { container } = render(
    <DatabaseNodeView
      {...({
        node: { attrs: { id: 'visible', inline: true } },
      } as React.ComponentProps<typeof DatabaseNodeView>)}
    />
  );
  expect(container.textContent).toBe('VisibleVisible row');
});
