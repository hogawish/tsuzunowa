import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ComponentType } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { generateId, IdType } from '@colanode/core';
import { ChannelForm } from '@colanode/ui/components/channels/channel-form';
import { DatabaseForm } from '@colanode/ui/components/databases/database-form';
import { FolderForm } from '@colanode/ui/components/folders/folder-form';
import { PageForm } from '@colanode/ui/components/pages/page-form';
import { RecordAvatar } from '@colanode/ui/components/records/record-avatar';
import { RecordContext } from '@colanode/ui/contexts/record';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';

const picked = '01jhzfk2v4b0bczdt3yv4np9avic';
vi.mock('@colanode/ui/components/emojis/emoji-picker', () => ({
  EmojiPicker: ({ onPick }: { onPick: (emoji: unknown, skin: 0) => void }) => (
    <button
      type="button"
      onClick={() => onPick({ skins: [{ id: 'new-icon' }] }, 0)}
    >
      Pick
    </button>
  ),
}));
vi.mock('@colanode/ui/components/icons/icon-picker', () => ({
  IconPicker: () => null,
}));
vi.mock('@colanode/ui/components/avatars/avatar-upload', () => ({
  AvatarUpload: () => null,
}));
vi.mock('@colanode/ui/components/avatars/avatar', () => ({
  Avatar: ({ avatar }: { avatar?: string | null }) => (
    <i>{avatar ? `icon ${avatar}` : 'no icon'}</i>
  ),
}));

type Values = { name: string; avatar?: string | null };
type Form = ComponentType<{
  id: string;
  values: Values;
  submitText: string;
  onCancel: () => void;
  onSubmit: (values: Values) => void;
}>;

describe.each<[string, Form]>([
  ['page', PageForm],
  ['database', DatabaseForm],
  ['folder', FolderForm],
  ['channel', ChannelForm],
])('the icon of a %s', (_, Form) => {
  const show = async (avatar?: string | null) => {
    const onSubmit = vi.fn();
    render(
      <Form
        id="node"
        values={{ name: 'Example', avatar }}
        submitText="Update"
        onCancel={() => {}}
        onSubmit={onSubmit}
      />
    );
    // The form puts the focus there after it opens, which closes a popover.
    await waitFor(() => expect(screen.getByRole('textbox')).toHaveFocus());
    return onSubmit;
  };

  it('can be removed', async () => {
    const onSubmit = await show(picked);
    fireEvent.click(screen.getByText(`icon ${picked}`));
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    await screen.findByText('no icon');
    await waitFor(() => expect(screen.queryByText('Pick')).toBeNull());
    fireEvent.click(screen.getByText('Update'));
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledExactlyOnceWith(
        { name: 'Example', avatar: null },
        { avatar: null }
      )
    );
  });

  it('can be removed again right after it was picked', async () => {
    await show(null);
    fireEvent.click(screen.getByText('no icon'));
    fireEvent.click(await screen.findByText('Pick'));
    await screen.findByText('icon new-icon');
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await screen.findByText('no icon');
  });

  it('is not offered for removal while there is none', async () => {
    await show(undefined);
    fireEvent.click(screen.getByText('no icon'));
    await screen.findByText('Pick');
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull();
  });
});

it('removes the icon of a row at once', async () => {
  const id = generateId(IdType.Record);
  const node = { id, type: 'record', avatar: picked as string | null };
  const update = vi.fn((_: string, change: (draft: typeof node) => void) =>
    change(node)
  );
  render(
    <WorkspaceContext.Provider
      value={{ collections: { nodes: { update } } } as never}
    >
      <RecordContext.Provider
        value={{ id, name: 'Row', avatar: picked, canEdit: true } as never}
      >
        <RecordAvatar />
      </RecordContext.Provider>
    </WorkspaceContext.Provider>
  );
  fireEvent.click(screen.getByText(`icon ${picked}`));
  fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
  expect(update).toHaveBeenCalledOnce();
  expect(node.avatar).toBeNull();
});
