import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import type { LocalPageNode } from '@colanode/client/types';
import { NotionPageDialog } from '@colanode/ui/components/pages/notion-page-dialog';
import { NotionPageText } from '@colanode/ui/components/pages/notion-page-text';
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({
    userId: 'u',
    accountId: 'a',
    workspaceId: 'w',
    role: 'admin',
  }),
}));
const source = 'https://www.notion.so/' + '1'.repeat(32);
const binding = {
  id: 'link',
  pageId: 'p',
  connectionId: 'c',
  sourcePageId: '1'.repeat(32),
  version: 1,
};
const state = {
  canCompare: true,
  canEdit: true,
  canApprovePush: true,
  localPending: false,
  binding,
  candidates: [
    { id: 's', url: source + '?secret=private', reason: 'Imported' },
  ],
};
const available = {
  id: 'c',
  name: 'Team',
  enabled: true,
  identityVerified: true,
};
const connections = {
  success: true,
  output: {
    configured: true,
    connections: [
      available,
      { ...available, id: 'locked', name: 'Locked', restricted: true },
      { ...available, id: 'off', name: 'Off', enabled: false },
    ],
  },
};
const expiresAt = new Date(Date.now() + 900000).toISOString();
const a = {
  id: 'a',
  kind: 'Paragraph',
  supported: true,
  path: ['Launch'],
  text: '新機能の公開は金曜日の午後です。',
  runs: [],
  differences: [],
};
const b = { ...a, id: 'b', text: '新機能の公開は月曜日の午後です。' };
const side = {
  complete: true,
  title: 'Release notes',
  outline: [],
  differences: [],
};
const pair = {
  id: 'pair',
  localSlotId: 'a',
  notionSlotId: 'b',
  status: 'conflict',
};
const session = {
  id: 'compare',
  binding,
  expiresAt,
  local: { ...side, slots: [a] },
  notion: { ...side, slots: [b] },
  pairs: [pair],
  differences: [],
};
const preview = {
  id: 'preview',
  comparisonId: 'compare',
  expiresAt,
  canApply: true,
  changes: [
    {
      id: 'change',
      selection: { pairId: 'pair', direction: 'pull', mode: 'update' },
      before: a.text,
      after: 'Resolved',
      differences: [],
    },
  ],
  differences: [],
};
const result = {
  id: 'op',
  status: 'completed',
  completed: 1,
  total: 1,
  differences: [],
};
const page = { id: 'p', name: 'Project' } as LocalPageNode;
const setup = () => {
  const api = {
    state: vi.fn().mockResolvedValue(state),
    link: vi.fn().mockResolvedValue(state),
    compare: vi.fn().mockResolvedValue(session),
    pair: vi.fn().mockResolvedValue(session),
    baseline: vi.fn().mockResolvedValue(session),
    preview: vi.fn().mockResolvedValue(preview),
    apply: vi.fn().mockResolvedValue(result),
    approvePush: vi.fn().mockResolvedValue({
      id: 'proof',
      pageId: 'p',
      sourcePageId: binding.sourcePageId,
      expiresAt,
    }),
    operation: vi.fn(),
    reconcile: vi.fn(),
  };
  const executeMutation = vi.fn().mockResolvedValue(connections);
  Object.assign(window, { colanode: { executeMutation } });
  const view = render(
    <NotionPageDialog api={api} page={page} onClose={vi.fn()} />
  );
  return { executeMutation, api, ...view };
};
const click = (name: string) =>
  fireEvent.click(screen.getByRole('button', { name }));
const select = (name: string, value: string) =>
  fireEvent.change(screen.getByRole('combobox', { name }), {
    target: { value },
  });
const compare = async () => {
  await screen.findByRole('option', { name: 'Team' });
  click('Compare pages');
  await screen.findByText('Choose changes');
};
it('does not fetch page text until requested or expose unavailable connections', async () => {
  const { api } = setup();
  await screen.findByRole('option', { name: 'Team' });
  expect(screen.queryByText('Locked')).toBeNull();
  expect(screen.queryByText('Off')).toBeNull();
  expect(
    (screen.getByLabelText('Notion page URL') as HTMLInputElement).value
  ).toBe(source);
  expect(api.compare).not.toHaveBeenCalled();
});
it('preserves emoji and untrusted markup as text', () => {
  const { container } = render(
    <NotionPageText
      label="Notion"
      text='確認💡<img src="https://example.invalid/">完了'
      other="確認📌完了"
    />
  );
  expect(container.querySelector('mark')?.textContent).toContain('💡');
  expect(container.querySelector('img')).toBeNull();
});
it('requires pairing, direction, preview and explicit confirmation before applying edited text', async () => {
  const { api } = setup();
  api.compare.mockResolvedValueOnce({ ...session, pairs: [] });
  await compare();
  select('Tsuzunowa block', 'a');
  select('Notion block', 'b');
  click('Pair blocks');
  await screen.findByText(/Conflict/);
  expect(api.pair).toHaveBeenCalledWith({
    comparisonId: 'compare',
    localSlotId: 'a',
    notionSlotId: 'b',
  });
  select('Change', 'pull');
  fireEvent.change(
    screen.getByRole('textbox', { name: 'New text in Tsuzunowa' }),
    { target: { value: 'Resolved' } }
  );
  click('Preview (1)');
  await screen.findByText('Resolved');
  expect(api.preview).toHaveBeenCalledWith({
    comparisonId: 'compare',
    selections: [
      {
        pairId: 'pair',
        mode: 'update',
        direction: 'pull',
        editedText: 'Resolved',
      },
    ],
  });
  click('Apply changes');
  expect(api.apply).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('checkbox'));
  click('Back');
  click('Preview (1)');
  await screen.findByText('Review changes');
  expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(
    false
  );
  fireEvent.click(screen.getByRole('checkbox'));
  click('Apply changes');
  await screen.findByText(/completed/);
  expect(api.apply).toHaveBeenCalledTimes(1);
  click('Compare again');
  await screen.findByText('Choose changes');
  expect(api.compare).toHaveBeenCalledTimes(2);
});
it('blocks stale local state before any write', async () => {
  const { api } = setup();
  await compare();
  select('Change', 'pull');
  click('Preview (1)');
  await screen.findByText('Review changes');
  api.state.mockResolvedValue({ ...state, localPending: true });
  fireEvent.click(screen.getByRole('checkbox'));
  click('Apply changes');
  await screen.findByRole('alert');
  expect(api.apply).not.toHaveBeenCalled();
});
it('requires separate Push approval and explicit race acknowledgement', async () => {
  const { api } = setup();
  await compare();
  select('Change', 'push');
  expect((screen.getByText('Preview (1)') as HTMLButtonElement).disabled).toBe(
    true
  );
  const token = screen.getByLabelText('Notion write token') as HTMLInputElement;
  fireEvent.change(token, { target: { value: 'synthetic' } });
  click('Authorize writes to this page');
  expect(token.value).toBe('');
  await screen.findByText(/Push approved/);
  api.preview.mockResolvedValue({
    ...preview,
    changes: [
      {
        ...preview.changes[0],
        selection: { pairId: 'pair', direction: 'push', mode: 'update' },
        before: b.text,
        after: a.text,
      },
    ],
  });
  click('Preview (1)');
  await screen.findByText('Review changes');
  expect(api.preview.mock.calls[0]![0].pushApprovalId).toBe('proof');
  const checks = screen.getAllByRole('checkbox');
  fireEvent.click(checks[1]!);
  click('Apply changes');
  expect(api.apply).not.toHaveBeenCalled();
  fireEvent.click(checks[0]!);
  click('Apply changes');
  await waitFor(() =>
    expect(api.apply).toHaveBeenCalledWith({
      previewId: 'preview',
      confirm: true,
      acknowledgeDifferences: true,
      acknowledgeExternalRace: true,
    })
  );
});

it('keeps unsupported content readable, separates accepted differences and prevents unauthorized pushes', async () => {
  const { api } = setup();
  api.state.mockResolvedValue({ ...state, canApprovePush: false });
  api.compare.mockResolvedValue({
    ...session,
    local: {
      ...session.local,
      outline: [
        {
          id: 'x',
          kind: 'Media',
          label: 'Cover',
          supported: false,
          children: [],
        },
      ],
    },
    pairs: [{ ...pair, status: 'accepted-difference' }],
    differences: [{ code: 'flattened', message: 'Callout was flattened' }],
  });
  await compare();
  expect(screen.getByText(/Different texts/)).toBeTruthy();
  expect(screen.getByText('Cover')).toBeTruthy();
  expect(screen.getByText('Callout was flattened')).toBeTruthy();
  expect(
    (
      screen.getByRole('option', {
        name: 'Push to Notion',
      }) as HTMLOptionElement
    ).disabled
  ).toBe(true);
  expect(screen.queryByLabelText('Notion write token')).toBeNull();
});
it('never sends an expired preview or a changed destination to Apply', async () => {
  const { api } = setup();
  await compare();
  api.preview.mockResolvedValueOnce({
    ...preview,
    expiresAt: new Date(0).toISOString(),
  });
  select('Change', 'pull');
  click('Preview (1)');
  await screen.findByText('Review changes');
  fireEvent.click(screen.getByRole('checkbox'));
  click('Apply changes');
  expect(api.apply).not.toHaveBeenCalled();
  click('Back');
  api.preview.mockResolvedValueOnce({
    ...preview,
    changes: [
      {
        ...preview.changes[0],
        selection: { mode: 'update', direction: 'pull', pairId: 'other' },
      },
    ],
  });
  click('Preview (1)');
  await screen.findByRole('alert');
  expect(screen.queryByText('Apply changes')).toBeNull();
});
it('declines comparison when page access is denied', async () => {
  const apiState = { ...state, canCompare: false };
  const { api, unmount } = setup();
  unmount();
  api.state.mockResolvedValue(apiState);
  render(<NotionPageDialog api={api} page={page} onClose={vi.fn()} />);
  await screen.findByRole('alert');
  expect(screen.queryByText('Team')).toBeNull();
  expect(api.compare).not.toHaveBeenCalled();
});

it('links only after explicit confirmation and strips URL query values', async () => {
  const { api, unmount } = setup();
  unmount();
  api.state.mockResolvedValueOnce({ ...state, binding: null });
  render(<NotionPageDialog api={api} page={page} onClose={vi.fn()} />);
  await screen.findByRole('option', { name: 'Team' });
  select('Notion connection', 'c');
  expect(
    (screen.getByLabelText('Notion page URL') as HTMLInputElement).value
  ).toBe(source);
  expect(api.link).not.toHaveBeenCalled();
  click('Link and compare');
  await screen.findByText('Choose changes');
  expect(api.link).toHaveBeenCalledWith({
    source,
    connectionId: 'c',
    confirm: true,
  });
});
it('records a baseline without applying content changes', async () => {
  const { api } = setup();
  api.compare.mockResolvedValueOnce({
    ...session,
    pairs: [{ ...pair, status: 'unbased' }],
  });
  await compare();
  fireEvent.click(screen.getByText('Comparison baseline'));
  click('Accept both as baseline');
  await screen.findByText(/Conflict/);
  expect(api.baseline).toHaveBeenCalledWith({
    comparisonId: 'compare',
    pairIds: ['pair'],
    confirm: true,
  });
  expect(api.apply).not.toHaveBeenCalled();
});
it('previews an explicit append and reconciles an uncertain result without another write', async () => {
  const { api } = setup();
  api.compare.mockResolvedValueOnce({ ...session, pairs: [] });
  const selection = { mode: 'append', direction: 'pull', sourceSlotId: 'b' };
  api.preview.mockResolvedValueOnce({
    ...preview,
    changes: [{ ...preview.changes[0], selection }],
  });
  api.apply.mockResolvedValueOnce({ ...result, status: 'uncertain' });
  api.reconcile.mockResolvedValueOnce(result);
  await compare();
  select('Notion block', 'b');
  click('Append to Tsuzunowa');
  click('Preview (1)');
  await screen.findByText('Review changes');
  expect(api.preview.mock.calls[0]![0].selections).toEqual([selection]);
  fireEvent.click(screen.getByRole('checkbox'));
  click('Apply changes');
  await screen.findByText(/uncertain/);
  click('Inspect result');
  await screen.findByText(/completed/);
  expect(api.apply).toHaveBeenCalledTimes(1);
  expect(api.reconcile).toHaveBeenCalledWith({ operationId: 'op' });
});

const lost = {
  ...result,
  previewId: preview.id,
  status: 'uncertain',
  id: 'lost-id',
  completed: 0,
};
const unrelated = { ...result, id: 'other-id', previewId: 'someone-else' };
async function loseResponse(api: ReturnType<typeof setup>['api']) {
  await compare();
  select('Change', 'pull');
  click('Preview (1)');
  await screen.findByText('Review changes');
  api.apply.mockRejectedValueOnce(new Error('Response lost'));
  fireEvent.click(screen.getByRole('checkbox'));
  click('Apply changes');
}
it('recovers the matching journal entry after Apply loses its response and never resends', async () => {
  const { api } = setup();
  api.state.mockResolvedValue({
    ...state,
    recentOperations: [unrelated, lost],
  });
  await loseResponse(api);
  await screen.findByText('Transfer lost-id');
  expect(screen.queryByText('Apply changes')).toBeNull();
  api.reconcile.mockResolvedValueOnce({
    ...lost,
    status: 'completed',
    completed: 1,
  });
  click('Inspect result');
  await screen.findByText(/completed/);
  expect(api.reconcile).toHaveBeenCalledWith({ operationId: lost.id });
  expect(api.apply).toHaveBeenCalledTimes(1);
});
it('keeps the preview ID and rechecks history when only a different transfer is visible', async () => {
  const { api } = setup();
  api.state.mockResolvedValue({ ...state, recentOperations: [unrelated] });
  await loseResponse(api);
  await screen.findByText('View transfer other-id');
  expect(screen.queryByText('Transfer other-id')).toBeNull();
  api.state.mockResolvedValue({ ...state, recentOperations: [lost] });
  click('Check transfer history');
  await screen.findByText('Transfer lost-id');
  expect(api.apply).toHaveBeenCalledTimes(1);
});
it('reopens a partially applied transfer from history even if connections cannot load', async () => {
  const { api, unmount, executeMutation } = setup();
  unmount();
  executeMutation.mockRejectedValue(new Error('offline'));
  api.state.mockResolvedValue({
    ...state,
    recentOperations: [{ ...lost, status: 'partially-applied' }],
  });
  api.operation.mockResolvedValue(lost);
  render(<NotionPageDialog api={api} page={page} onClose={vi.fn()} />);
  fireEvent.click(await screen.findByText('View transfer lost-id'));
  click('Check status');
  await screen.findByText(/uncertain/);
  expect(api.operation).toHaveBeenCalledWith(lost.id);
  click('Back to transfers');
  expect(screen.getByText('View transfer lost-id')).toBeTruthy();
  expect(api.apply).not.toHaveBeenCalled();
});
