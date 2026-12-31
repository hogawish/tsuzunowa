import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import type { ComponentType } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ChannelUpdateDialog } from '@colanode/ui/components/channels/channel-update-dialog';
import { DatabaseUpdateDialog } from '@colanode/ui/components/databases/database-update-dialog';
import { FolderUpdateDialog } from '@colanode/ui/components/folders/folder-update-dialog';
import { PageUpdateDialog } from '@colanode/ui/components/pages/page-update-dialog';
import { SpaceContainer } from '@colanode/ui/components/spaces/space-container';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';

vi.mock('@colanode/ui/components/avatars/avatar', () => ({
  Avatar: ({ avatar }: { avatar?: string | null }) => (
    <span>{`icon ${avatar}`}</span>
  ),
}));
vi.mock('@colanode/ui/components/avatars/avatar-popover', () => ({
  AvatarPopover: ({ onPick }: { onPick: (avatar: string) => void }) => (
    <button type="button" onClick={() => onPick('icon-mine')}>
      Pick
    </button>
  ),
}));
vi.mock('@colanode/ui/components/collaborators/node-collaborators', () => ({
  NodeCollaborators: () => null,
}));
vi.mock('@colanode/ui/components/spaces/space-admin-records', () => ({
  SpaceAdminRecords: () => null,
}));
vi.mock('@colanode/ui/components/spaces/space-delete', () => ({
  SpaceDelete: () => null,
}));
vi.mock('@colanode/ui/components/spaces/space-downloads', () => ({
  SpaceDownloads: () => null,
}));

afterEach(cleanup);

/** Shows settings of one node, whose values may change while they are open. */
const show = (type: string, Settings: ComponentType<never>, values = {}) => {
  const node = {
    id: 'node',
    type,
    name: 'Before',
    avatar: 'icon-old' as string | null,
    ...values,
  };
  const nodes = {
    has: () => true,
    update: (_: string, change: (draft: object) => void) => change(node),
  };
  const element = () => (
    <WorkspaceContext.Provider
      value={{ role: 'owner', collections: { nodes } } as never}
    >
      <Settings
        {...({
          [type]: { ...node },
          role: 'admin',
          open: true,
          onOpenChange: () => {},
        } as never)}
      />
    </WorkspaceContext.Provider>
  );
  const { rerender } = render(element());
  return {
    node: node as typeof node & Record<string, unknown>,
    arrive: (changes: object) => {
      Object.assign(node, changes);
      rerender(element());
    },
    refresh: () => rerender(element()),
  };
};
const rename = (from: string, to: string) =>
  fireEvent.change(screen.getByDisplayValue(from), { target: { value: to } });
const save = () => fireEvent.click(screen.getByText('Update'));

describe.each([
  ['page', PageUpdateDialog],
  ['folder', FolderUpdateDialog],
  ['channel', ChannelUpdateDialog],
  ['database', DatabaseUpdateDialog],
])('the settings of a %s', (type, Dialog) => {
  it('keep an icon that someone else picked while the name was typed', async () => {
    const { node, arrive } = show(type, Dialog as ComponentType<never>);
    rename('Before', 'Mine');
    arrive({ avatar: 'icon-theirs' });
    save();
    await waitFor(() => expect(node.name).toBe('Mine'));
    expect(node.avatar).toBe('icon-theirs');
  });

  it('keep a name that someone else gave while an icon was picked', async () => {
    const { node, arrive } = show(type, Dialog as ComponentType<never>);
    fireEvent.click(screen.getByText('Pick'));
    arrive({ name: 'Theirs' });
    save();
    await waitFor(() => expect(node.avatar).toBe('icon-mine'));
    expect(node.name).toBe('Theirs');
  });
});

it('saves only what was changed in the settings of a Space, each time', async () => {
  const { node, arrive, refresh } = show(
    'space',
    SpaceContainer as ComponentType<never>,
    { description: 'Old text', tags: ['one'] }
  );
  rename('Before', 'Mine');
  arrive({ description: 'Their text', tags: ['one', 'two'] });
  save();
  await waitFor(() => expect(node.name).toBe('Mine'));
  expect(node).toMatchObject({
    description: 'Their text',
    tags: ['one', 'two'],
    avatar: 'icon-old',
  });

  // The settings stay open, and show what is there now.
  refresh();
  await screen.findByDisplayValue('Their text');
  arrive({ name: 'Theirs' });
  await screen.findByDisplayValue('Theirs');
  rename('one, two', 'three');
  save();
  await waitFor(() => expect(node.tags).toEqual(['three']));
  expect(node).toMatchObject({ name: 'Theirs', description: 'Their text' });
});
