import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { SidebarMenuHeader } from '@colanode/ui/components/layouts/sidebars/sidebar-menu-header';

const navigate = vi.hoisted(() => vi.fn());
const workspaces = [
  { userId: 'u1', workspaceId: 'w1', accountId: 'a', name: 'Plans' },
  { userId: 'u2', workspaceId: 'w2', accountId: 'a', name: 'Notes' },
];

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigate }));
vi.mock('@tanstack/react-db', () => ({
  eq: () => true,
  useLiveQuery: () => ({ data: workspaces }),
}));
vi.mock('@colanode/ui/collections', () => ({ collections: {} }));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({ userId: 'u1', accountId: 'a' }),
}));
vi.mock('@colanode/ui/contexts/radar', () => ({
  useRadar: () => ({
    getWorkspaceState: (userId: string) => ({
      state: { hasUnread: userId === 'u2', unreadCount: 3 },
    }),
  }),
}));

const openMenu = () =>
  fireEvent.keyDown(screen.getByRole('button'), { key: 'Enter' });

beforeEach(() => vi.clearAllMocks());
afterEach(() => {
  cleanup();
  delete window.tsuzunowaShell;
});

it('has its own list in a browser', () => {
  const { container } = render(<SidebarMenuHeader />);
  expect(container.innerHTML).toMatchInlineSnapshot(
    `"<button class="flex w-full items-center justify-center relative cursor-pointer outline-none mt-2" type="button" id="radix-_r_0_" aria-haspopup="menu" aria-expanded="false" data-state="closed" data-slot="dropdown-menu-trigger"><span class="inline-flex items-center justify-center overflow-hidden text-white size-10 rounded-lg shadow-md" style="background-color: rgb(45, 212, 191);"><span class="font-medium">P</span></span><span class="rounded-md px-1.5 py-0.5 text-xs bg-red-400 text-white absolute -top-1 right-0">3</span></button>"`
  );
  openMenu();
  expect(
    screen.getAllByRole('menuitem').map((item) => item.textContent)
  ).toEqual(['PPlans', 'NNotes3', 'Create workspace']);
  fireEvent.click(screen.getByText('Notes'));
  expect(navigate).toHaveBeenCalledWith({
    to: '/workspace/$userId',
    params: { userId: 'u2' },
  });
});

it('opens the list of the app around it instead', () => {
  const openList = vi.fn();
  const gone = vi.fn();
  const hasButton = vi.fn(() => gone);
  window.tsuzunowaShell = { openList, hasButton };
  const { unmount } = render(<SidebarMenuHeader />);
  expect(hasButton).toHaveBeenCalledOnce();

  const button = screen.getByRole('button');
  button.getBoundingClientRect = () => ({ right: 50, top: 8 }) as DOMRect;
  fireEvent.click(button);
  expect(openList).toHaveBeenCalledWith({ x: 54, y: 8 });
  openMenu();
  expect(screen.queryByRole('menu')).toBeNull();

  // The app then shows a button of its own.
  unmount();
  expect(gone).toHaveBeenCalledOnce();
});
