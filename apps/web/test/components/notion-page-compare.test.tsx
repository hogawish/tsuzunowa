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
const row = { local: a, notion: b, change: 'changed' };
const session = {
  id: 'compare',
  binding,
  expiresAt,
  local: {
    ...side,
    slots: [a],
    outline: [{ ...a, slotId: 'a', children: [] }],
  },
  notion: {
    ...side,
    slots: [b],
    outline: [{ ...b, slotId: 'b', children: [] }],
  },
  pairs: [],
  page: {
    rows: [row],
    status: 'conflict',
    reference: { kind: 'last-comparison', at: '2026-12-01T15:30:00.000Z' },
    similarity: 89,
    scope: 'Page text',
    localCharacters: 20,
    notionCharacters: 20,
  },
  differences: [],
};
const preview = {
  id: 'preview',
  comparisonId: 'compare',
  expiresAt,
  canApply: true,
  direction: 'pull',
  sourceOutlineId: 'b',
  targetOutlineId: 'a',
  placement: 'replace',
  beforeText: a.text,
  afterText: b.text,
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
const setup = (
  initial: typeof state & { recentOperations?: unknown[] } = state
) => {
  const api = {
    state: vi.fn().mockResolvedValue(initial),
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
    closePending: vi.fn(),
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
  await screen.findByRole('button', { name: 'Next difference' });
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

function choose(push = false) {
  const local = /^Tsuzunowa 1 /,
    notion = /^Notion 1 /;
  fireEvent.click(screen.getByRole('button', { name: push ? local : notion }));
  expect((screen.getByText('Continue') as HTMLButtonElement).disabled).toBe(
    true
  );
  fireEvent.click(screen.getByRole('button', { name: push ? notion : local }));
  click('Continue');
}
it('uses visual selection and previews an edited leaf without saving a mapping', async () => {
  const { api } = setup();
  await compare();
  expect(screen.getByText(/89%/)).toBeTruthy();
  expect(screen.getByText(/Conflict/)).toBeTruthy();
  choose();
  fireEvent.change(screen.getByLabelText(/Text to copy/), {
    target: { value: 'Resolved' },
  });
  api.preview.mockResolvedValue({ ...preview, afterText: 'Resolved' });
  click('Preview');
  await screen.findByText('Review changes');
  expect(api.preview).toHaveBeenCalledWith({
    comparisonId: session.id,
    direction: 'pull',
    sourceOutlineId: 'b',
    targetOutlineId: 'a',
    placement: 'replace',
    editedText: 'Resolved',
  });
  expect(api.pair).not.toHaveBeenCalled();
  expect(api.baseline).not.toHaveBeenCalled();
  click('Apply changes');
  expect(api.apply).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('checkbox'));
  click('Apply changes');
  await screen.findByText(/completed/);
  expect(api.apply).toHaveBeenCalledTimes(1);
});

it('keeps manual edits when navigating back and asks before discarding', async () => {
  setup();
  await compare();
  choose();
  fireEvent.change(screen.getByLabelText(/Text to copy/), {
    target: { value: 'Draft' },
  });
  click('Back to pages');
  click('Clear');
  click('Keep editing');
  click('Continue');
  expect(screen.getByDisplayValue('Draft')).toBeTruthy();
  click('Back to pages');
  click('Clear');
  click('Discard changes');
  expect(screen.queryByText('Continue')).toBeNull();
});
it('distinguishes text changes within styled runs, preserving surrogate pairs', async () => {
  const { api } = setup();
  const text = '確認💡完了';
  api.compare.mockResolvedValue({
    ...session,
    page: {
      ...session.page,
      rows: [
        {
          ...row,
          local: {
            ...a,
            text,
            runs: [{ text: '確認' }, { text: '💡完了', marks: ['bold'] }],
          },
          notion: { ...b, text: '確認📌完了' },
        },
      ],
    },
  });
  await compare();
  expect(
    [...screen.getByRole('dialog').querySelectorAll('mark')].map(
      (n) => n.textContent
    )
  ).toEqual(['💡', '📌']);
});
it.each(['local-change', 'notion-change', 'conflict', 'unchanged-difference'])(
  'dates %s from the last observation without implying consent',
  async (status) => {
    const { api } = setup();
    api.compare.mockResolvedValue({
      ...session,
      page: { ...session.page, status },
    });
    await compare();
    const note = screen.getByText(/Changes since last comparison/);
    expect(note.querySelector('time')?.dateTime).toBe(
      session.page.reference.at
    );
    expect(note.textContent).toContain(
      'does not imply approval or synchronization'
    );
    if (status === 'unchanged-difference')
      expect(
        screen.getByText('Different texts · unchanged since last comparison')
      ).toBeTruthy();
    expect(screen.queryByText(/First comparison/)).toBeNull();
  }
);
it('identifies a first comparison without a saved observation', async () => {
  const { api } = setup();
  api.compare.mockResolvedValue({
    ...session,
    page: { ...session.page, status: 'unbased', reference: undefined },
  });
  await compare();
  expect(screen.getByText(/First comparison/)).toBeTruthy();
  expect(screen.queryByText(/baseline|since last comparison/i)).toBeNull();
});
it('blocks stale local state before any write', async () => {
  const { api } = setup();
  await compare();
  choose();
  click('Preview');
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
  choose(true);
  expect((screen.getByText('Preview') as HTMLButtonElement).disabled).toBe(
    true
  );
  const token = screen.getByLabelText('Notion write token') as HTMLInputElement;
  fireEvent.change(token, { target: { value: 'synthetic' } });
  click('Authorize writes to this page');
  expect(token.value).toBe('');
  await screen.findByText(/Push approved/);
  api.preview.mockResolvedValue({
    ...preview,
    direction: 'push',
    sourceOutlineId: 'a',
    targetOutlineId: 'b',
    changes: [
      {
        ...preview.changes[0],
        selection: { pairId: 'pair', direction: 'push', mode: 'update' },
        before: b.text,
        after: a.text,
      },
    ],
  });
  click('Preview');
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

it('keeps unsupported regions in place without loading media or allowing a write', async () => {
  const { api } = setup();
  api.compare.mockResolvedValue({
    ...session,
    page: {
      ...session.page,
      status: 'same',
      structureDifferent: true,
      rows: [
        row,
        {
          change: 'added',
          notion: {
            ...b,
            id: 'file',
            kind: 'image',
            text: '<img src=x>',
            supported: false,
          },
        },
      ],
    },
  });
  await compare();
  expect(screen.getByText('Structure differs')).toBeTruthy();
  expect(screen.getByText('View only')).toBeTruthy();
  expect(screen.getByRole('dialog').querySelector('img')).toBeNull();
  expect(
    (screen.getByRole('button', { name: /^Notion 2 / }) as HTMLButtonElement)
      .disabled
  ).toBe(true);
});
it('does not permit push without write approval rights', async () => {
  const { api } = setup();
  api.state.mockResolvedValue({ ...state, canApprovePush: false });
  await compare();
  expect(
    (screen.getByRole('button', { name: /^Tsuzunowa 1 / }) as HTMLButtonElement)
      .disabled
  ).toBe(true);
  choose();
  expect(screen.queryByLabelText(/write token/)).toBeNull();
});
it('does not imply full coverage for partial reads', async () => {
  const { api } = setup();
  api.compare.mockResolvedValue({
    ...session,
    page: { ...session.page, truncated: true },
  });
  await compare();
  expect(screen.queryByText(/89%/)).toBeNull();
  expect(screen.getByText('Partial comparison')).toBeTruthy();
  expect(
    (screen.getByRole('button', { name: /^Notion 1 / }) as HTMLButtonElement)
      .disabled
  ).toBe(true);
});
it('never sends an expired preview or a changed destination to Apply', async () => {
  const { api } = setup();
  await compare();
  api.preview.mockResolvedValueOnce({
    ...preview,
    expiresAt: new Date(0).toISOString(),
  });
  choose();
  click('Preview');
  await screen.findByText('Review changes');
  fireEvent.click(screen.getByRole('checkbox'));
  click('Apply changes');
  expect(api.apply).not.toHaveBeenCalled();
  click('Back');
  api.preview.mockResolvedValueOnce({
    ...preview,
    targetOutlineId: 'wrong',
    changes: [
      {
        ...preview.changes[0],
        selection: { mode: 'update', direction: 'pull' },
      },
    ],
  });
  click('Preview');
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
  api.state.mockResolvedValueOnce({
    ...state,
    binding: null,
    canLink: true,
    canCompare: false,
  });
  render(<NotionPageDialog api={api} page={page} onClose={vi.fn()} />);
  await screen.findByRole('option', { name: 'Team' });
  select('Notion connection', 'c');
  expect(
    (screen.getByLabelText('Notion page URL') as HTMLInputElement).value
  ).toBe(source);
  expect(api.link).not.toHaveBeenCalled();
  click('Link and compare');
  await screen.findByRole('button', { name: 'Next difference' });
  expect(api.link).toHaveBeenCalledWith({
    source,
    connectionId: 'c',
    confirm: true,
  });
});

const reapproval = {
  ...state,
  canCompare: false,
  canLink: true,
  requiresSourceApproval: true,
  binding: null,
  recentOperations: [{ ...result, id: 'hidden-id' }],
};
const pending = {
  ...reapproval,
  pendingTransfer: { id: 'opaque-token', status: 'uncertain', canClose: true },
};
async function openPending(canClose = true) {
  const { api, unmount } = setup();
  unmount();
  api.state.mockResolvedValue({
    ...pending,
    pendingTransfer: { ...pending.pendingTransfer, canClose },
  });
  render(<NotionPageDialog api={api} page={page} onClose={vi.fn()} />);
  await screen.findByText('Previous transfer unresolved');
  return api;
}
const closeLabel = 'Close without checking result';
it('closes only the blocking operation with explicit consent, then asks separately for source approval', async () => {
  const api = await openPending();
  expect(
    screen.queryByText(/opaque-token|hidden-id|uncertain|Recent transfers/)
  ).toBeNull();
  select('Notion connection', 'c');
  click(source);
  click('Approve and compare');
  click(closeLabel);
  expect(api.link).not.toHaveBeenCalled();
  expect(api.closePending).not.toHaveBeenCalled();
  api.closePending.mockResolvedValue(reapproval);
  fireEvent.click(screen.getByRole('checkbox'));
  click(closeLabel);
  await waitFor(() => expect(screen.queryByText(closeLabel)).toBeNull());
  await screen.findByText('Approve the Notion source again');
  expect(api.closePending.mock.calls).toEqual([
    [{ operationId: 'opaque-token', confirmUnverified: true }],
  ]);
  expect(
    (screen.getByLabelText('Notion connection') as HTMLSelectElement).value
  ).toBe('');
  expect(
    (screen.getByLabelText('Notion page URL') as HTMLInputElement).value
  ).toBe('');
  expect(api.link).not.toHaveBeenCalled();
  expect(api.apply).not.toHaveBeenCalled();
  expect(api.reconcile).not.toHaveBeenCalled();
  select('Notion connection', 'c');
  click(source);
  click('Approve and compare');
  await screen.findByText(/Conflict/);
  expect(api.link).toHaveBeenCalledTimes(1);
});
it('waits for the active lease and clears consent when the blocking operation changes', async () => {
  const api = await openPending(false);
  expect((screen.getByRole('checkbox') as HTMLInputElement).disabled).toBe(
    true
  );
  click(closeLabel);
  expect(api.closePending).not.toHaveBeenCalled();
  api.state.mockResolvedValueOnce(pending);
  click('Check again');
  await waitFor(() =>
    expect((screen.getByRole('checkbox') as HTMLInputElement).disabled).toBe(
      false
    )
  );
  fireEvent.click(screen.getByRole('checkbox'));
  api.state.mockResolvedValueOnce({
    ...pending,
    pendingTransfer: { ...pending.pendingTransfer, id: 'next' },
  });
  click('Check again');
  await waitFor(() => {
    const control = screen.getByRole('checkbox') as HTMLInputElement;
    expect(control.disabled).toBe(false);
    expect(control.checked).toBe(false);
  });
  click(closeLabel);
  expect(api.closePending).not.toHaveBeenCalled();
});
it('requires fresh state after losing the unverified close response', async () => {
  const api = await openPending();
  api.closePending.mockRejectedValueOnce(Error('opaque-token'));
  fireEvent.click(screen.getByRole('checkbox'));
  click(closeLabel);
  await screen.findByText(/whether the transfer closed/);
  expect(screen.queryByText(/opaque-token/)).toBeNull();
  click(closeLabel);
  expect(api.closePending).toHaveBeenCalledTimes(1);
  api.state.mockResolvedValueOnce(reapproval);
  click('Check again');
  await waitFor(() => expect(screen.queryByText(closeLabel)).toBeNull());
  expect(api.link).not.toHaveBeenCalled();
});
it('requires explicit source approval and never selects the previous source automatically', async () => {
  const { api, unmount } = setup();
  unmount();
  api.state.mockResolvedValue({
    ...reapproval,
    binding: { ...binding, sourcePageId: '3'.repeat(32) },
  });
  render(<NotionPageDialog api={api} page={page} onClose={vi.fn()} />);
  await screen.findByText('Approve the Notion source again');
  expect(screen.queryByText(/hidden-id|33333333/)).toBeNull();
  expect(
    (screen.getByLabelText('Notion page URL') as HTMLInputElement).value
  ).toBe('');
  expect(
    (screen.getByLabelText('Notion connection') as HTMLSelectElement).value
  ).toBe('');
  select('Notion connection', 'c');
  click('Approve and compare');
  expect(api.link).not.toHaveBeenCalled();
  click(source);
  api.link.mockRejectedValueOnce(Error('old operation hidden-id'));
  click('Approve and compare');
  await screen.findByRole('alert');
  expect(screen.queryByText(/hidden-id/)).toBeNull();
  expect(api.compare).not.toHaveBeenCalled();
  expect(api.apply).not.toHaveBeenCalled();
  click('Approve and compare');
  await screen.findByText(/Conflict/);
  expect(api.link).toHaveBeenLastCalledWith({
    connectionId: 'c',
    source,
    confirm: true,
  });
  expect(api.compare).toHaveBeenCalledTimes(1);
});
it('keeps authorized comparison available while disallowing relinking', async () => {
  const { api, unmount } = setup();
  unmount();
  api.state.mockResolvedValue({ ...state, canLink: false });
  render(<NotionPageDialog api={api} page={page} onClose={vi.fn()} />);
  await screen.findByText('Compare pages');
  await screen.findByText('Team');
  expect(
    (screen.getByLabelText('Notion page URL') as HTMLInputElement).matches(
      ':disabled'
    )
  ).toBe(true);
  click('Compare pages');
  await screen.findByText(/Conflict/);
  expect(api.link).not.toHaveBeenCalled();
});
it.each(['Refresh', 'Apply changes'])(
  'clears old source and history on rotation at %s',
  async (action) => {
    const { api, executeMutation } = setup();
    await compare();
    if (action === 'Apply changes') {
      choose();
      click('Preview');
      await screen.findByText('Review changes');
      fireEvent.click(screen.getByRole('checkbox'));
    }
    api.state.mockResolvedValue({ ...reapproval, candidates: [] });
    executeMutation.mockResolvedValue({
      success: true,
      output: {
        connections: [{ ...available, id: 'replacement', name: 'New team' }],
      },
    });
    click(action);
    await screen.findByText('Approve the Notion source again');
    expect(screen.getByText('New team')).toBeTruthy();
    expect(
      screen.queryByText(
        /hidden-id|Release notes|Team|Review changes|Conflict|1111111/
      )
    ).toBeNull();
    expect(
      (screen.getByLabelText('Notion page URL') as HTMLInputElement).value
    ).toBe('');
    expect(api.compare).toHaveBeenCalledTimes(1);
    expect(api.apply).not.toHaveBeenCalled();
    expect(api.link).not.toHaveBeenCalled();
  }
);
it.each(['before', 'after', 'end'])(
  'previews placement %s only at the chosen destination',
  async (placement) => {
    const { api } = setup();
    await compare();
    fireEvent.click(screen.getByRole('button', { name: /^Notion 1 / }));
    if (placement !== 'end')
      fireEvent.click(screen.getByRole('button', { name: /^Tsuzunowa 1 / }));
    select('Placement', placement);
    const targetOutlineId = placement === 'end' ? undefined : 'a';
    api.preview.mockResolvedValue({
      ...preview,
      placement,
      targetOutlineId,
      canApply: false,
      blockedReason: 'Unsupported structure',
    });
    click('Continue');
    click('Preview');
    await screen.findByText('Unsupported structure');
    expect(api.preview).toHaveBeenCalledWith({
      comparisonId: 'compare',
      direction: 'pull',
      placement,
      sourceOutlineId: 'b',
      targetOutlineId,
    });
    fireEvent.click(screen.getByRole('checkbox'));
    click('Apply changes');
    expect(api.apply).not.toHaveBeenCalled();
  }
);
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
  choose();
  click('Preview');
  await screen.findByText('Review changes');
  api.apply.mockRejectedValueOnce(new Error('Response lost'));
  fireEvent.click(screen.getByRole('checkbox'));
  click('Apply changes');
}
it('drops the old preview and journal if approval expires during a lost response', async () => {
  const { api } = setup();
  api.state
    .mockResolvedValueOnce(state)
    .mockResolvedValueOnce(state)
    .mockResolvedValue({
      ...reapproval,
      candidates: [],
      recentOperations: [lost],
    });
  await loseResponse(api);
  await screen.findByText('Approve the Notion source again');
  expect(
    screen.queryByText(/lost-id|preview|11111111|Check transfer history/i)
  ).toBeNull();
  expect(api.apply).toHaveBeenCalledTimes(1);
  expect(api.link).not.toHaveBeenCalled();
});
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

it.each(['uncertain', 'partially-applied'])(
  'closes %s only after readback and separate confirmation',
  async (status) => {
    const op = { ...lost, status, completed: 1, total: 2 };
    const { api } = setup({ ...state, recentOperations: [op] });
    fireEvent.click(await screen.findByText('View transfer lost-id'));
    expect(screen.queryByText('Close transfer')).toBeNull();
    api.reconcile
      .mockResolvedValueOnce(op)
      .mockResolvedValueOnce({ ...op, status: 'closed' });
    click('Inspect result');
    await screen.findByText('Close transfer');
    click('Close transfer');
    expect(api.reconcile.mock.calls).toEqual([[{ operationId: lost.id }]]);
    fireEvent.click(screen.getByRole('checkbox'));
    click('Close transfer');
    await screen.findByText('closed · 1 of 2');
    expect(api.reconcile.mock.calls[1]).toEqual([
      { operationId: lost.id, confirmObserved: true },
    ]);
    expect(screen.queryByText('Inspect result')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    click('Compare again');
    await screen.findByText(/Conflict/);
    expect(api.apply).not.toHaveBeenCalled();
    expect(api.preview).not.toHaveBeenCalled();
  }
);
it('never carries consent across operations, repeated inspections or failed close requests', async () => {
  const second = { ...lost, id: 'second', previewId: 'second-preview' };
  const { api } = setup({ ...state, recentOperations: [lost, second] });
  fireEvent.click(await screen.findByText('View transfer lost-id'));
  api.reconcile
    .mockResolvedValueOnce(lost)
    .mockResolvedValueOnce(second)
    .mockResolvedValueOnce(second)
    .mockRejectedValueOnce(Error('lost'));
  click('Inspect result');
  fireEvent.click(await screen.findByRole('checkbox'));
  click('Back to transfers');
  fireEvent.click(screen.getByText('View transfer second'));
  expect(screen.queryByRole('checkbox')).toBeNull();
  for (let i = 0; i < 2; i++) {
    click('Inspect result');
    const consent = (await screen.findByRole('checkbox')) as HTMLInputElement;
    expect(consent.checked).toBe(false);
    fireEvent.click(consent);
  }
  click('Close transfer');
  await screen.findByRole('alert');
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(api.reconcile.mock.calls[3]).toEqual([
    { operationId: 'second', confirmObserved: true },
  ]);
  expect(api.apply).not.toHaveBeenCalled();
});
