import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import {
  AccountStatus,
  type ServerOperator,
  type ServerOperators,
} from '@colanode/core';
import { ServerOperators as Screen } from '@colanode/ui/components/accounts/server-operators';

const app = vi.hoisted(() => ({ type: 'web' }));
vi.mock('@colanode/ui/contexts/app', () => ({ useApp: () => app }));
vi.mock('@colanode/ui/contexts/server', () => ({
  useServer: () => ({ attributes: {} }),
}));

const person = (name: string, rest: object = {}) => ({
  id: name.toLowerCase(),
  name,
  email: `${name.toLowerCase()}@example.com`,
  avatar: null,
  status: AccountStatus.Active,
  ...rest,
});
const operator = (
  name: string,
  rest: Partial<ServerOperator> = {}
): ServerOperator => ({
  ...person(name),
  isSelf: false,
  fromConfiguration: false,
  addedBy: null,
  addedAt: '2026-01-02T03:04:05.000Z',
  openedAt: null,
  managementKeys: 0,
  ...rest,
});
const self = operator('Ada', { isSelf: true });

let answer: ServerOperators;
let found: { items: object[]; nextCursor: string | null };
const executeMutation = vi.fn();

const open = async (operators: ServerOperator[]) => {
  answer = { ...answer, operators };
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Screen accountId="ada" />
    </QueryClientProvider>
  );
  await screen.findByRole('button', { name: 'Add operator' });
};
const click = async (name: string | RegExp) =>
  fireEvent.click(await screen.findByRole('button', { name }));
const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

beforeEach(() => {
  app.type = 'web';
  answer = { operators: [], verification: { password: true, google: false } };
  found = { items: [], nextCursor: null };
  executeMutation.mockReset();
  executeMutation.mockResolvedValue({
    success: true,
    output: { success: true },
  });
  window.colanode = {
    executeQuery: vi.fn(async ({ type }: { type: string }) =>
      type === 'server-operators.get' ? answer : { ...found, suspendedCount: 0 }
    ),
    executeMutation,
  } as never;
});

it('adds a person who can sign in, after a password', async () => {
  found.items = [
    person('Ben', { isOperator: false }),
    person('Cleo', { isOperator: true }),
    person('Dan', { isOperator: false, status: AccountStatus.Suspended }),
  ];
  await open([self]);
  expect(screen.getByText(/Only you can manage this server/)).toBeVisible();
  // The only one cannot be removed.
  expect(screen.queryByRole('button', { name: /^Remove/ })).toBeNull();

  await click('Add operator');
  type('Find the new operator', 'example');
  await click('Choose Ben, ben@example.com');
  expect(screen.queryByText('Cleo')).toBeNull();
  expect(screen.queryByText('Dan')).toBeNull();

  expect(
    screen.getByText('Make Ben (ben@example.com) a server operator?')
  ).toBeVisible();
  expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled();
  type('Your current password', 'secret');
  answer = { ...answer, operators: [self, operator('Ben')] };
  await click('Add');
  expect(
    await screen.findByText('Ben is a server operator now.')
  ).toBeVisible();
  expect(executeMutation).toHaveBeenCalledExactlyOnceWith({
    type: 'server-operator.change',
    accountId: 'ada',
    action: 'add',
    targetAccountId: 'ben',
    currentPassword: 'secret',
  });
  expect(
    await screen.findByRole('button', { name: /^Remove Ben/ })
  ).toBeVisible();
  expect(screen.queryByText(/can manage this server now/)).toBeNull();
});

it('says who was added by whom, and when they were last here', async () => {
  await open([
    self,
    operator('Ben', {
      addedBy: 'Ada',
      openedAt: '2026-01-03T03:04:05.000Z',
    }),
    operator('Cleo', { fromConfiguration: true, addedAt: null }),
    operator('Dan', { status: AccountStatus.Suspended }),
    operator('Eve'),
  ]);
  const row = (name: string) => screen.getByText(name).closest('li')!;
  expect(row('Ada')).toHaveTextContent('Added on the server on');
  expect(row('Ada')).toHaveTextContent('You');
  // Who reads this has it open.
  expect(row('Ada')).not.toHaveTextContent('Has not opened');
  expect(row('Ben')).toHaveTextContent('Added by Ada on');
  expect(row('Ben')).toHaveTextContent('Last opened Server administration on');
  expect(row('Cleo')).toHaveTextContent('Named in the server configuration');
  expect(row('Cleo').querySelector('button')).toBeNull();
  expect(row('Dan')).toHaveTextContent('Cannot sign in now');
  expect(row('Eve')).toHaveTextContent('Has not opened');
});

it('removes an operator, and says which keys end', async () => {
  await open([self, operator('Ben', { managementKeys: 2 })]);
  await click(/^Remove Ben/);
  expect(screen.getByText(/2 management keys/)).toBeVisible();
  await click('Cancel');
  expect(screen.queryByText(/2 management keys/)).toBeNull();
  expect(executeMutation).not.toHaveBeenCalled();

  await click(/^Remove Ben/);
  type('Your current password', 'secret');
  await click('Remove');
  expect(
    await screen.findByText('Ben is no longer a server operator.')
  ).toBeVisible();
  expect(executeMutation).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ action: 'remove', targetAccountId: 'ben' })
  );
});

it('says what happens to somebody who removes themselves', async () => {
  await open([self, operator('Ben')]);
  await click(/^Remove Ada/);
  expect(screen.getByText(/You lose Server administration/)).toBeVisible();
});

it('keeps the question open when the server refuses', async () => {
  executeMutation.mockResolvedValue({
    success: false,
    error: { code: 'api_error', message: 'The current password is incorrect.' },
  });
  await open([self, operator('Ben')]);
  await click(/^Remove Ben/);
  type('Your current password', 'wrong');
  await click('Remove');
  expect(await screen.findByRole('alert')).toHaveTextContent('incorrect');
  await waitFor(() =>
    expect(screen.getByLabelText('Your current password')).toHaveValue('')
  );
});

it('counts a suspended operator as nobody who can take over', async () => {
  await open([self, operator('Ben', { status: AccountStatus.Suspended })]);
  expect(screen.queryByRole('button', { name: /^Remove Ada/ })).toBeNull();
  expect(screen.getByRole('button', { name: /^Remove Ben/ })).toBeVisible();
});
