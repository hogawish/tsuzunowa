// Added in the Tsuzunowa fork.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';

import type {
  PageShareMutationInput,
  GroupManageMutationInput,
  InviteeSearchMutationInput,
} from '@colanode/client/mutations';
import { PageShareDialog } from '@colanode/ui/components/pages/page-share-dialog';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';

vi.mock('@colanode/ui/collections', () => ({
  collections: { accounts: new Map() },
}));

const fixture = (mode = 'normal') => {
  const user = userEvent.setup();
  let person: boolean | undefined;
  let group: boolean | undefined;
  const mutate = vi.fn(
    async (
      input:
        | PageShareMutationInput
        | GroupManageMutationInput
        | InviteeSearchMutationInput
    ) => {
      // The field looks people up after a pause in typing.
      if (input.type === 'invitee.search')
        return { success: true, output: { people: [] } };
      if (mode === 'refresh-failure' && input.action === 'list' && person)
        return { success: false, error: { message: 'Disconnected' } };
      if (input.action === 'list')
        return {
          success: true,
          output: {
            action: 'list',
            viewers: [
              {
                id: 'v',
                email: 'reader@example.test',
                name: 'Reader',
                role: 'editor',
                includeFolderDescendants: person,
              },
            ],
            invitations: [{ email: 'pending@example.test', role: 'viewer' }],
          },
        };
      if (input.action === 'preview-folder-descendants') {
        if (mode === 'failure')
          return { success: false, error: { message: 'Denied' } };
        return {
          success: true,
          output: {
            action: input.action,
            preview: {
              page: { id: input.pageId, name: 'Project' },
              subject:
                mode === 'wrong'
                  ? { kind: 'viewer', viewerId: 'someone-else' }
                  : input.subject,
              pages:
                mode === 'empty'
                  ? []
                  : [
                      {
                        id: 'note',
                        name: 'Plan',
                        path: [
                          { id: 'folder', type: 'folder', name: 'Design' },
                        ],
                      },
                    ],
              previewToken: 'checked',
              expiresAt: new Date(
                Date.now() + (mode === 'expired' ? -60000 : 60000)
              ).toISOString(),
              includesFuturePages: true,
              includeFolderDescendants: false,
            },
          },
        };
      }
      if (mode === 'stale')
        return { success: false, error: { message: 'Access changed' } };
      if (input.action === 'set') person = input.includeFolderDescendants;
      if (input.action === 'grant.set') group = input.includeFolderDescendants;
      return { success: true, output: { action: input.action, groupId: 'g' } };
    }
  );
  window.colanode = {
    executeMutation: mutate,
    executeQuery: async () => ({
      groups: [{ id: 'g', name: 'Team' }],
      grants: [
        {
          groupId: 'g',
          name: 'Team',
          role: 'editor',
          includeFolderDescendants: group,
        },
      ],
    }),
  } as never;
  const dialog = (pageId = 'root') => (
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: { queries: { retry: false, gcTime: 0 } },
        })
      }
    >
      <WorkspaceContext.Provider
        value={{
          workspaceId: 'ws',
          accountId: 'a',
          userId: 'owner',
          role: 'owner',
          collections: {} as never,
        }}
      >
        <PageShareDialog pageId={pageId} onClose={() => {}} />
      </WorkspaceContext.Provider>
    </QueryClientProvider>
  );
  return { user, mutate, mount: () => render(dialog()), dialog };
};

it.each(['person', 'group'])(
  'previews before granting %s folder access and reloads on/off without changing the role',
  async (kind) => {
    const { user, mutate, mount } = fixture();
    const { unmount } = mount();
    const person = kind === 'person';
    const name = person ? 'reader@example.test' : 'Team';
    const review = await screen.findByRole('button', {
      name: 'Review folder pages for ' + name,
    });
    expect(await screen.findAllByText('Pages in folders · Off')).toHaveLength(
      2
    );
    expect(
      screen.getAllByRole('button', { name: /Review folder pages/ })
    ).toHaveLength(2);
    review.focus();
    await user.keyboard('{Enter}');
    expect(mutate).toHaveBeenLastCalledWith({
      type: 'page.share',
      action: 'preview-folder-descendants',
      pageId: 'root',
      userId: 'owner',
      subject: person
        ? { kind: 'viewer', viewerId: 'v' }
        : { kind: 'group', groupId: 'g' },
    });
    const region = await screen.findByRole('region', {
      name: 'Folder pages for ' + name,
    });
    expect(within(region).getByText('Design › Plan')).toBeInTheDocument();
    await user.click(
      within(region).getByRole('button', { name: 'Turn on folder sharing' })
    );
    await screen.findByText('Pages in folders · On');
    const base = person
      ? {
          type: 'page.share',
          action: 'set',
          enabled: true,
          pageId: 'root',
          userId: 'owner',
          viewerId: 'v',
        }
      : {
          type: 'group.manage',
          action: 'grant.set',
          groupId: 'g',
          targetId: 'root',
          userId: 'owner',
        };
    expect(mutate).toHaveBeenCalledWith({
      ...base,
      includeFolderDescendants: true,
      previewToken: 'checked',
    });
    unmount();
    mount();
    await user.click(
      await screen.findByRole('button', {
        name: 'Turn off folder sharing for ' + name,
      })
    );
    await waitFor(() =>
      expect(screen.getAllByText('Pages in folders · Off')).toHaveLength(2)
    );
    expect(mutate).toHaveBeenCalledWith({
      ...base,
      includeFolderDescendants: false,
    });
    expect(
      screen.getByRole('combobox', { name: 'Access for Team' })
    ).toHaveValue('editor');
  }
);

it.each(['failure', 'expired', 'wrong'])(
  'blocks confirmation for a %s preview',
  async (mode) => {
    const { user, mutate, mount } = fixture(mode);
    mount();
    await user.click(
      await screen.findByRole('button', {
        name: /Review folder pages for reader/,
      })
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Could not preview'
    );
    expect(
      screen.queryByRole('button', { name: 'Turn on folder sharing' })
    ).toBeNull();
    expect(mutate).toHaveBeenCalledTimes(2);
  }
);

it('explains an empty preview and cancels without writing', async () => {
  const { user, mutate, mount } = fixture('empty');
  mount();
  await user.click(
    await screen.findByRole('button', { name: /Review folder pages for Team/ })
  );
  expect(
    await screen.findByText('No pages in folders yet.')
  ).toBeInTheDocument();
  expect(screen.getByText(/pages added to folders later/)).toBeInTheDocument();
  await user.click(
    screen.getByRole('button', { name: 'Cancel review for Team' })
  );
  expect(
    screen.queryByRole('button', { name: 'Turn on folder sharing' })
  ).toBeNull();
  expect(mutate).toHaveBeenCalledTimes(2);
});

it('discards the preview if access changed before confirmation', async () => {
  const { user, mount } = fixture('stale');
  mount();
  await user.click(
    await screen.findByRole('button', { name: /Review folder pages for Team/ })
  );
  await user.click(
    await screen.findByRole('button', { name: 'Turn on folder sharing' })
  );
  expect(await screen.findByRole('alert')).toHaveTextContent('Access changed');
  expect(
    screen.queryByRole('button', { name: 'Turn on folder sharing' })
  ).toBeNull();
  expect(screen.queryByText('Pages in folders · On')).toBeNull();
});

it('drops a reviewed scope when switching pages and keeps the invitation role independent', async () => {
  const { user, mount, dialog, mutate } = fixture();
  const { rerender } = mount();
  await user.click(
    await screen.findByRole('button', {
      name: /Review folder pages for reader/,
    })
  );
  await screen.findByText('Design › Plan');
  rerender(dialog('another'));
  expect(screen.queryByText('Design › Plan')).toBeNull();
  expect(
    screen.queryByRole('button', { name: 'Turn on folder sharing' })
  ).toBeNull();
  await screen.findByRole('button', { name: /Review folder pages for reader/ });
  await user.selectOptions(
    screen.getByRole('combobox', { name: 'Page access' }),
    'editor'
  );
  await user.type(
    screen.getByRole('combobox', { name: 'Name or email' }),
    'new@example.test'
  );
  await user.click(screen.getByRole('button', { name: 'Invite' }));
  expect(mutate).toHaveBeenCalledWith({
    type: 'page.share',
    action: 'invite',
    userId: 'owner',
    pageId: 'another',
    email: 'new@example.test',
    role: 'editor',
    includeEverything: true,
  });
});
it('does not present a stale Off value after a successful change and failed reload', async () => {
  const { user, mount } = fixture('refresh-failure');
  mount();
  await user.click(
    await screen.findByRole('button', {
      name: /Review folder pages for reader/,
    })
  );
  await user.click(
    await screen.findByRole('button', { name: 'Turn on folder sharing' })
  );
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Could not reload access'
  );
  expect(
    screen.queryByRole('button', { name: /Review folder pages for reader/ })
  ).toBeNull();
});
