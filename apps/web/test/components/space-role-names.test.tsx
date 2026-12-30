import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { NodeCollaboratorRoleDropdown } from '@colanode/ui/components/collaborators/node-collaborator-role-dropdown';

it('offers the space roles by name and gives back the stored value', async () => {
  const onChange = vi.fn();
  render(
    <NodeCollaboratorRoleDropdown
      nodeType="space"
      value="admin"
      onChange={onChange}
      canEdit
    />
  );
  fireEvent.keyDown(screen.getByText('Space admin'), { key: 'Enter' });
  const items = await screen.findAllByRole('menuitem');
  expect(items.map((item) => item.querySelector('p')?.textContent)).toEqual([
    'Space admin',
    'Editor',
    'Contributor',
    'Viewer',
  ]);
  fireEvent.click(screen.getByText('Contributor'));
  expect(onChange).toHaveBeenCalledExactlyOnceWith('collaborator');
});

it('keeps calling someone in a chat an admin', () => {
  render(
    <NodeCollaboratorRoleDropdown
      nodeType="chat"
      value="admin"
      onChange={vi.fn()}
      canEdit={false}
    />
  );
  expect(screen.getByText('Admin')).toBeInTheDocument();
});
