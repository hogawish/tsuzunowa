import {
  createCollection,
  localOnlyCollectionOptions,
} from '@tanstack/react-db';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ServerNotice as Notice } from '@colanode/core';
import { ServerNoticeSettings } from '@colanode/ui/components/accounts/server-notice-settings';
import { ServerNotice } from '@colanode/ui/components/servers/server-notice';

const none: Notice = { message: '', tone: 'info', version: 0 };
const fixture = vi.hoisted(() => ({}) as Record<string, unknown>);
const server = vi.hoisted(() => ({
  domain: 'trial',
  attributes: {} as { notice?: unknown },
}));
vi.mock('@colanode/ui/collections', () => ({ collections: fixture }));
vi.mock('@colanode/ui/contexts/server', () => ({ useServer: () => server }));

beforeEach(() => {
  server.attributes = { notice: none };
});

it('shows only the message of the given server and follows changes', async () => {
  const servers = createCollection(
    localOnlyCollectionOptions({
      getKey: (item: { domain: string; attributes: { notice?: Notice } }) =>
        item.domain,
      initialData: [
        { domain: 'old', attributes: {} },
        { domain: 'quiet', attributes: { notice: none } },
        {
          domain: 'trial',
          attributes: { notice: { ...none, message: '<b>試用です</b>' } },
        },
      ],
    })
  );
  fixture.servers = servers;
  const view = render(<ServerNotice />);
  for (const domain of ['old', 'quiet', 'unknown']) {
    view.rerender(<ServerNotice domain={domain} />);
    expect(screen.queryByRole('note')).toBeNull();
  }
  view.rerender(<ServerNotice domain="trial" />);
  expect(await screen.findByRole('note')).toHaveTextContent('<b>試用です</b>');
  act(() => {
    servers.update('trial', (item) => {
      item.attributes = { notice: { ...none, version: 1 } };
    });
  });
  expect(screen.queryByRole('note')).toBeNull();
});

const open = (output: Notice) => {
  const executeMutation = vi.fn(
    async (): Promise<unknown> => ({
      success: true,
      output,
    })
  );
  Object.assign(window, { colanode: { executeMutation } });
  const settings = () => <ServerNoticeSettings accountId="operator" />;
  const view = render(settings());
  return { executeMutation, refresh: () => view.rerender(settings()) };
};

it('saves a trimmed message with its style', async () => {
  const { executeMutation } = open({
    message: 'Closed at 22:00',
    tone: 'warning',
    version: 1,
  });
  const save = screen.getByRole('button', { name: 'Save notice' });
  expect(save).toBeDisabled();
  expect(screen.getByLabelText('Message')).toHaveAttribute('maxlength', '200');
  fireEvent.change(screen.getByLabelText('Message'), {
    target: { value: ' Closed at 22:00 ' },
  });
  fireEvent.change(screen.getByRole('combobox', { name: /Style/ }), {
    target: { value: 'warning' },
  });
  fireEvent.click(save);
  expect(await screen.findByRole('status')).toHaveTextContent('Notice saved');
  expect(executeMutation).toHaveBeenCalledExactlyOnceWith({
    type: 'server.notice.change',
    accountId: 'operator',
    message: 'Closed at 22:00',
    tone: 'warning',
    expectedVersion: 0,
  });
});

it('lets me save again after a failure that is not a conflict', async () => {
  const { executeMutation } = open({
    message: 'Mine',
    tone: 'info',
    version: 1,
  });
  const save = screen.getByRole('button', { name: 'Save notice' });
  fireEvent.change(screen.getByLabelText('Message'), {
    target: { value: 'Mine' },
  });
  executeMutation.mockResolvedValueOnce({
    success: false,
    error: { code: 'api_error', message: 'Could not reach the server.' },
  });
  fireEvent.click(save);
  expect(await screen.findByRole('alert')).toHaveTextContent('reach');
  expect(save).toBeEnabled();
  fireEvent.click(save);
  expect(await screen.findByRole('status')).toHaveTextContent('Notice saved');
  expect(executeMutation).toHaveBeenCalledTimes(2);
});

const theirs: Notice = { message: 'Theirs', tone: 'warning', version: 1 };

it('forgets an earlier failure when theirs is taken', async () => {
  const { executeMutation, refresh } = open(theirs);
  fireEvent.change(screen.getByLabelText('Message'), {
    target: { value: 'Mine' },
  });
  executeMutation.mockResolvedValueOnce({
    success: false,
    error: { code: 'api_error', message: 'Could not reach the server.' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save notice' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('reach');
  server.attributes = { notice: theirs };
  refresh();
  fireEvent.click(screen.getByRole('button', { name: 'Use theirs' }));
  expect(screen.queryByRole('alert')).toBeNull();
});

const refused = {
  success: false,
  error: { code: 'server_notice_changed', message: 'The notice changed.' },
};

for (const during of ['editing', 'saving', 'a slow refresh', 'no refresh'])
  describe(`when someone else's notice arrives during ${during}`, () => {
    const conflict = async () => {
      const opened = open({ message: 'Mine, too', tone: 'info', version: 2 });
      const message = screen.getByLabelText('Message');
      const save = screen.getByRole('button', { name: 'Save notice' });
      fireEvent.change(message, { target: { value: 'Mine' } });
      if (during !== 'editing') {
        opened.executeMutation.mockResolvedValueOnce(refused);
        fireEvent.click(save);
        expect(await screen.findByRole('alert')).toHaveTextContent(
          'has not loaded yet'
        );
        opened.executeMutation.mockClear();
      }
      if (during === 'a slow refresh' || during === 'no refresh') {
        // Nothing to choose from yet, so nothing can be saved either.
        const held = () => {
          fireEvent.change(message, { target: { value: 'Mine, t' } });
          fireEvent.change(screen.getByRole('combobox', { name: /Style/ }), {
            target: { value: 'warning' },
          });
          opened.refresh();
          expect(screen.getByRole('alert')).toHaveTextContent('has not loaded');
          expect(
            screen.queryByRole('button', { name: 'Keep mine' })
          ).toBeNull();
          expect(message).toHaveValue('Mine, t');
          expect(save).toBeDisabled();
          fireEvent.submit(save.closest('form')!);
        };
        held();
        expect(opened.executeMutation).not.toHaveBeenCalled();
        if (during === 'no refresh') {
          const again = () => screen.getByRole('button', { name: /Load/ });
          for (const failure of [
            { success: true, output: { success: false } },
            { success: false, error: { code: 'unknown', message: 'Failed' } },
          ]) {
            opened.executeMutation.mockResolvedValueOnce(failure);
            fireEvent.click(again());
            expect(again()).toBeDisabled();
            await waitFor(() => expect(again()).toBeEnabled());
            held();
          }
          expect(opened.executeMutation.mock.calls).toEqual(
            Array(2).fill([
              { type: 'server.sync', domain: 'trial', force: true },
            ])
          );
        }
      }
      server.attributes = { notice: theirs };
      opened.refresh();
      opened.executeMutation.mockClear();

      // Typing on is not a choice.
      fireEvent.change(message, { target: { value: 'Mine, too' } });
      fireEvent.change(screen.getByRole('combobox', { name: /Style/ }), {
        target: { value: 'info' },
      });
      expect(screen.getByRole('alert')).toHaveTextContent('“Theirs”');
      expect(message).toHaveValue('Mine, too');
      expect(save).toBeDisabled();
      fireEvent.submit(save.closest('form')!);
      expect(opened.executeMutation).not.toHaveBeenCalled();
      return { ...opened, message, save };
    };

    it('saves mine only after I chose to keep it', async () => {
      const { executeMutation, message, save } = await conflict();
      fireEvent.click(screen.getByRole('button', { name: 'Keep mine' }));
      expect(screen.queryByRole('alert')).toBeNull();
      expect(message).toHaveValue('Mine, too');
      fireEvent.click(save);
      await screen.findByRole('status');
      expect(executeMutation).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message: 'Mine, too', expectedVersion: 1 })
      );
    });

    it('takes theirs', async () => {
      const { executeMutation, message, save } = await conflict();
      fireEvent.click(screen.getByRole('button', { name: 'Use theirs' }));
      expect(screen.queryByRole('alert')).toBeNull();
      expect(message).toHaveValue('Theirs');
      expect(screen.getByRole('combobox', { name: /Style/ })).toHaveValue(
        'warning'
      );
      expect(save).toBeDisabled();
      expect(executeMutation).not.toHaveBeenCalled();
    });
  });
