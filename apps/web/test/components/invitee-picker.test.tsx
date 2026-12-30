import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { InviteeCandidate, InviteeSearchTarget } from '@colanode/core';
import { InviteePicker } from '@colanode/ui/components/collaborators/invitee-picker';
import {
  Dialog,
  DialogContent,
  DialogTitle,
} from '@colanode/ui/components/ui/dialog';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';
import type { Invitee } from '@colanode/ui/lib/invitees';

const person = (
  name: string,
  rest: Partial<InviteeCandidate> = {}
): InviteeCandidate => ({
  name,
  email: `${name.toLowerCase()}@example.com`,
  avatar: null,
  inWorkspace: true,
  currentRole: null,
  ...rest,
});

const people = [
  person('Hana Editor', {
    email: 'hana.e@example.com',
    currentRole: 'editor',
  }),
  person('Hana Viewer', {
    email: 'hana.v@example.com',
    currentRole: 'viewer',
  }),
  person('Hana Member', { email: 'hana.m@example.com' }),
  person('Hana Partner', { email: 'hana.p@example.com', inWorkspace: false }),
];

const executeMutation = vi.fn();
const onChange = vi.fn();
const onClose = vi.fn();
const onSubmit = vi.fn((event: React.FormEvent) => event.preventDefault());

beforeEach(() => {
  vi.clearAllMocks();
  executeMutation.mockImplementation(async ({ query }: { query: string }) => ({
    success: true,
    output: {
      people: people.filter(
        ({ name, email }) =>
          name.toLowerCase().includes(query.toLowerCase()) ||
          email.startsWith(query)
      ),
    },
  }));
  window.colanode = { executeMutation } as never;
});
afterEach(() => vi.useRealTimers());

const Field = ({
  target = { type: 'page', id: 'page' },
  role = 'viewer',
}: {
  target?: InviteeSearchTarget;
  role?: 'viewer' | 'editor';
}) => {
  const [value, setValue] = useState<Invitee[]>([]);
  const [text, setText] = useState('');
  return (
    <WorkspaceContext.Provider value={{ userId: 'user' } as never}>
      <Dialog open onOpenChange={onClose}>
        <DialogContent aria-describedby={undefined}>
          <DialogTitle>Share</DialogTitle>
          <form onSubmit={onSubmit}>
            <InviteePicker
              target={target}
              role={target.type === 'workspace' ? undefined : role}
              value={value}
              onChange={(next) => {
                onChange(next.map(({ email }) => email));
                setValue(next);
              }}
              text={text}
              onTextChange={setText}
            />
          </form>
        </DialogContent>
      </Dialog>
    </WorkspaceContext.Provider>
  );
};

const input = () => screen.getByRole('combobox', { name: 'Name or email' });
const option = (name: string) =>
  screen.findByRole('option', { name: new RegExp(name) });

it('picks several people with the keyboard and skips those with access', async () => {
  const user = userEvent.setup();
  render(<Field />);
  await user.type(input(), 'hana');
  expect(await option('Hana Editor')).toHaveAttribute('aria-disabled', 'true');
  expect(await option('Hana Editor')).toHaveTextContent(
    'Already has access · Can edit'
  );
  expect(await option('Hana Viewer')).toHaveAttribute('aria-disabled', 'true');
  expect(await option('Hana Member')).toHaveAttribute('aria-selected', 'true');
  expect(await option('Hana Partner')).toHaveTextContent('Joins as a guest');
  // One request for the whole word, not one for each letter.
  expect(executeMutation.mock.calls.map(([call]) => call.query)).toEqual([
    'hana',
  ]);

  await user.keyboard('{Enter}');
  expect(onChange).toHaveBeenLastCalledWith(['hana.m@example.com']);
  expect(input()).toHaveValue('');
  expect(screen.queryByRole('note')).toBeNull();

  await user.type(input(), 'hana');
  await option('Hana Partner');
  expect(screen.queryByRole('option', { name: /Hana Member/ })).toBeNull();
  // Up from the partner reaches Hana Viewer, who already has this access.
  await user.keyboard('{ArrowUp}{Enter}');
  expect(onChange).toHaveBeenCalledTimes(1);
  await user.keyboard('{ArrowDown}{Enter}');
  expect(onChange).toHaveBeenLastCalledWith([
    'hana.m@example.com',
    'hana.p@example.com',
  ]);
});

it('says before inviting that someone from outside joins as a guest', async () => {
  const user = userEvent.setup();
  render(<Field />);
  await user.type(input(), 'partner');
  await user.click(await option('Hana Partner'));
  expect(onChange).toHaveBeenLastCalledWith(['hana.p@example.com']);
  expect(screen.getByRole('note')).toHaveTextContent(
    'Hana Partner is not in this workspace. Inviting adds them as a guest right away.'
  );
  await user.keyboard('{Backspace}');
  expect(onChange).toHaveBeenLastCalledWith([]);
});

it('does not add someone twice, and lets stronger access be given', async () => {
  const user = userEvent.setup();
  const { unmount } = render(<Field />);
  await user.type(input(), 'hana.v@example.com');
  await option('Hana Viewer');
  await user.keyboard('{Enter}');
  expect(onChange).not.toHaveBeenCalled();
  expect(screen.getByRole('status')).toHaveTextContent(
    'Hana Viewer: Already has access · Can view'
  );
  unmount();

  render(<Field role="editor" />);
  await user.type(input(), 'viewer');
  expect(await option('Hana Viewer')).toHaveTextContent('Can view now');
  await user.keyboard('{Enter}');
  expect(onChange).toHaveBeenLastCalledWith(['hana.v@example.com']);
});

it('marks members when inviting to the Workspace', async () => {
  const user = userEvent.setup();
  executeMutation.mockResolvedValue({
    success: true,
    output: {
      people: [
        person('Mio', { currentRole: 'guest' }),
        person('Mia', { inWorkspace: false }),
      ],
    },
  });
  render(<Field target={{ type: 'workspace' }} />);
  await user.type(input(), 'mi');
  expect(await option('Mio')).toHaveTextContent(
    'Already in this workspace · Guest'
  );
  await user.keyboard('{Enter}');
  expect(onChange).toHaveBeenLastCalledWith(['mia@example.com']);
  expect(screen.queryByRole('note')).toBeNull();
});

it('adds the typed address, not a longer one that starts the same way', async () => {
  const user = userEvent.setup();
  executeMutation.mockResolvedValue({
    success: true,
    output: { people: [person('Kai', { email: 'kai@example.com.au' })] },
  });
  render(<Field />);
  await user.type(input(), 'kai@example.com');
  await option('Kai');
  await user.keyboard('{Enter}');
  expect(onChange).toHaveBeenLastCalledWith(['kai@example.com']);
  expect(screen.getByRole('note')).toHaveTextContent(
    'gets an invitation link to join as a guest if they are not in this workspace yet'
  );
});

it('still takes a full address when the search fails', async () => {
  const user = userEvent.setup();
  executeMutation.mockResolvedValue({
    success: false,
    error: { message: 'Too many searches.' },
  });
  render(<Field />);
  await user.type(input(), 'new');
  expect(await screen.findByText('Too many searches.')).toBeVisible();
  await user.keyboard('{Enter}');
  expect(onChange).not.toHaveBeenCalled();
  await user.type(input(), '@example.com{Enter}');
  expect(onChange).toHaveBeenLastCalledWith(['new@example.com']);
});

it('does not pick from an older answer', async () => {
  vi.useFakeTimers();
  render(<Field />);
  fireEvent.change(input(), { target: { value: 'member' } });
  await act(() => vi.advanceTimersByTimeAsync(300));
  expect(screen.getByRole('option')).toHaveTextContent('Hana Member');
  fireEvent.change(input(), { target: { value: 'memberx' } });
  fireEvent.keyDown(input(), { key: 'Enter' });
  expect(onChange).not.toHaveBeenCalled();
});

it('leaves the Enter and Escape of a conversion to the input method', async () => {
  vi.useFakeTimers();
  render(<Field />);
  fireEvent.compositionStart(input());
  fireEvent.change(input(), { target: { value: 'hana' } });
  await act(() => vi.advanceTimersByTimeAsync(500));
  expect(executeMutation).not.toHaveBeenCalled();
  fireEvent.compositionEnd(input());
  await act(() => vi.advanceTimersByTimeAsync(300));
  expect(screen.getAllByRole('option')).toHaveLength(4);
  // Safari ends the composition before it reports this Enter.
  const allowed = fireEvent.keyDown(input(), { key: 'Enter', keyCode: 229 });
  expect(allowed).toBe(false);
  fireEvent.keyDown(input(), { key: 'Escape', keyCode: 229 });
  fireEvent.keyDown(input(), { key: 'Enter', isComposing: true });
  expect(onChange).not.toHaveBeenCalled();
  expect(onSubmit).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.keyDown(input(), { key: 'Enter' });
  expect(onChange).toHaveBeenLastCalledWith(['hana.m@example.com']);
});

it('closes the suggestions before the dialog with Escape', async () => {
  const user = userEvent.setup();
  render(<Field />);
  await user.type(input(), 'hana');
  await option('Hana Member');
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('option')).toBeNull();
  expect(onClose).not.toHaveBeenCalled();
  expect(input()).toHaveValue('hana');
  await user.keyboard('{Escape}');
  expect(onClose).toHaveBeenCalledOnce();
});
