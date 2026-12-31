import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import { FileSaveButton } from '@colanode/ui/components/files/file-save-button';

const state = vi.hoisted(() => ({
  type: 'web',
  toast: { error: vi.fn() },
}));
vi.mock('sonner', () => ({ toast: state.toast }));
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }));
vi.mock('@colanode/ui/contexts/app', () => ({
  useApp: () => ({ type: state.type }),
}));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({ userId: 'reader' }),
}));

const refusal = 'You may not download files in this space.';
const file = { id: 'photo', name: 'photo.psd' };
let click: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  state.type = 'web';
  state.toast.error.mockClear();
  click = vi
    .spyOn(HTMLAnchorElement.prototype, 'click')
    .mockImplementation(() => {});
});

const show = (
  /** What the server answers, one after the other. */
  answers: (boolean | null)[],
  props: Partial<Parameters<typeof FileSaveButton>[0]> = {},
  localFile: object | null = { url: 'blob:held' },
  client = new QueryClient()
) => {
  const executeQuery = vi.fn(async (input: { type: string }) => {
    if (input.type === 'file.download.permission.get')
      return answers.length > 1 ? answers.shift() : answers[0];
    if (input.type === 'local.file.get') return localFile;
    return { url: 'http://localhost/file', headers: {} };
  });
  const showFileSaveDialog = vi.fn(async () => null);
  Object.assign(window, { colanode: { executeQuery, showFileSaveDialog } });
  render(
    <QueryClientProvider client={client}>
      <FileSaveButton file={file} {...props} />
    </QueryClientProvider>
  );
  return { executeQuery, showFileSaveDialog };
};
const save = async () => {
  const button = screen.getByRole('button', { name: 'Save' });
  await waitFor(() => expect(button).toHaveProperty('disabled', false));
  fireEvent.click(button);
};

it('shows nothing in place of Save to somebody who may not download', async () => {
  show([false]);
  await waitFor(() => expect(document.body).toHaveTextContent(''));
  expect(screen.queryByRole('button')).toBeNull();
});

it('looks as always until the server has answered', () => {
  show([true]);
  expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
});

it('does not show Save for a moment on the next file of a limited space', async () => {
  const client = new QueryClient();
  const open = (id: string, rootId: string, answer: boolean) =>
    show([answer], { file: { id, name: id, rootId } }, null, client);
  open('first', 'limited', false);
  await waitFor(() => expect(screen.queryByRole('button')).toBeNull());
  cleanup();

  // Their own file: hidden until the answer, and then offered.
  open('own', 'limited', true);
  expect(screen.queryByRole('button')).toBeNull();
  await screen.findByRole('button', { name: 'Save' });
  cleanup();

  open('elsewhere', 'open', true);
  expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
});

it.each([true, null])(
  'saves the copy on this device when the answer is %s',
  async (answer) => {
    show([answer]);
    await save();
    await waitFor(() => expect(click).toHaveBeenCalledOnce());
  }
);

it.each(['web', 'desktop'])(
  'asks again before it saves on %s, because the limit may have changed',
  async (type) => {
    state.type = type;
    const { executeQuery, showFileSaveDialog } = show([true, false]);
    await save();
    await waitFor(() =>
      expect(state.toast.error).toHaveBeenCalledWith(refusal)
    );
    expect(screen.queryByRole('button')).toBeNull();
    expect(executeQuery).toHaveBeenLastCalledWith(
      expect.objectContaining({ fresh: true })
    );
    expect(click).not.toHaveBeenCalled();
    expect(showFileSaveDialog).not.toHaveBeenCalled();
  }
);

it('goes by what a shared page says about its files', async () => {
  const { executeQuery } = show([true], {
    remoteOnly: true,
    canDownload: false,
  });
  expect(document.body).toHaveTextContent('');
  expect(executeQuery).not.toHaveBeenCalled();
});

it('says why when the server refuses a file of a shared page', async () => {
  const { executeQuery } = show([true], { remoteOnly: true });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json({ code: 'file_download_not_allowed' }, { status: 403 })
    )
  );
  await save();
  await waitFor(() => expect(state.toast.error).toHaveBeenCalledWith(refusal));
  expect(screen.queryByRole('button')).toBeNull();
  expect(executeQuery).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ purpose: 'save' })
  );
  expect(click).not.toHaveBeenCalled();
});
