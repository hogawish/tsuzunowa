import { waitFor } from '@testing-library/react';
import { Editor, type JSONContent } from '@tiptap/core';
import TiptapDocument from '@tiptap/extension-document';
import TiptapText from '@tiptap/extension-text';
import { NodeSelection, TextSelection } from '@tiptap/pm/state';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { findNodePosById } from '@colanode/client/lib/editor';
import type { LocalNode } from '@colanode/client/types';
import { BlockIndentExtension } from '@colanode/ui/editor/extensions/block-indent';
import { DatabaseNode } from '@colanode/ui/editor/extensions/database';
import { IdExtension } from '@colanode/ui/editor/extensions/id';
import { LinkMark } from '@colanode/ui/editor/extensions/link';
import { PageNode } from '@colanode/ui/editor/extensions/page';
import { PageClipboardExtension } from '@colanode/ui/editor/extensions/page-clipboard';
import { ParagraphNode } from '@colanode/ui/editor/extensions/paragraph';
import { blockHandleOwners } from '@colanode/ui/editor/menus/block-handle-owners';
import { provideMoveReview } from '@colanode/ui/lib/move-node';

import { fireClipboard, TestClipboard } from '../helpers/clipboard';

const mocks = vi.hoisted(() => ({
  execute: vi.fn(),
  toast: {
    loading: vi.fn(() => 'toast'),
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));
vi.mock('sonner', () => ({ toast: mocks.toast }));

const pages: Record<string, { name: string; parentId: string }> = {
  apg: { name: 'Shot list', parentId: 'docpg' },
  bpg: { name: 'Budget', parentId: 'docpg' },
  farpg: { name: 'Elsewhere', parentId: 'thirdpg' },
};
const databases: Record<string, { name: string; parentId: string }> = {
  adb: { name: 'Shots', parentId: 'docpg' },
};
const editors: Editor[] = [];
const create = (
  content: JSONContent[],
  { documentId = 'docpg', userId = 'human', editable = true } = {}
) => {
  const element = document.createElement('div');
  document.body.append(element);
  const editor = new Editor({
    element,
    editable,
    extensions: [
      IdExtension,
      BlockIndentExtension,
      PageClipboardExtension.configure({
        userId,
        workspaceId: 'examplewc',
        documentId,
        getNode: (id) =>
          (pages[id]
            ? { id, type: 'page', ...pages[id] }
            : databases[id] && {
                id,
                type: 'database',
                ...databases[id],
              }) as unknown as LocalNode,
      }),
      TiptapDocument,
      TiptapText,
      ParagraphNode.extend({ addNodeView: null }),
      PageNode.extend({ addNodeView: null }),
      DatabaseNode.extend({ addNodeView: null }),
      LinkMark,
    ],
    content: { type: 'doc', content },
  });
  editors.push(editor);
  return editor;
};
const p = (id: string, text: string): JSONContent => ({
  type: 'paragraph',
  attrs: { id },
  content: [{ type: 'text', text }],
});
const page = (id: string): JSONContent => ({ type: 'page', attrs: { id } });
const select = (editor: Editor, id: string) =>
  editor.view.dispatch(
    editor.state.tr.setSelection(
      NodeSelection.create(
        editor.state.doc,
        findNodePosById(editor.state.doc, id)!
      )
    )
  );
const caretAtEnd = (editor: Editor) =>
  editor.view.dispatch(
    editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc))
  );
const outline = (editor: Editor) =>
  (editor.getJSON().content ?? []).map((node) =>
    node.type === 'page' ? node.attrs!.id : (node.content?.[0]?.text ?? '')
  );
const report = (nodeId: string, values = {}) => ({
  success: true,
  output: {
    status: 'done',
    nodeId,
    missingFiles: [],
    copiedChildren: 0,
    skippedChildren: 0,
    childrenUnknown: false,
    skippedFields: [],
    sharesDatabases: false,
    databasesInSource: false,
    ...values,
  },
});
const calls = (type: string) =>
  mocks.execute.mock.calls
    .map(([input]) => input)
    .filter((input) => input.type === type);
const settled = () =>
  waitFor(() =>
    expect(
      mocks.toast.success.mock.calls.length +
        mocks.toast.warning.mock.calls.length +
        mocks.toast.error.mock.calls.length
    ).toBeGreaterThan(0)
  );

const ready = {
  status: 'ready',
  approval: 'yes',
  isSameSpace: true,
  invitedAbove: 0,
  audience: { keep: { gains: [], loses: [], changes: [] } },
};

/** Lets everything a paste starts come to its end. */
const idle = () => new Promise((resolve) => setTimeout(resolve, 20));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.execute
    .mockReset()
    .mockImplementation(async (input) => report(input.duplicateId));
  Object.assign(window, { colanode: { executeMutation: mocks.execute } });
});
afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
  document.body.replaceChildren();
});

it('pastes a copy after the page that is still selected', async () => {
  const editor = create([p('one', 'Before'), page('apg'), p('two', 'After')]);
  const clipboard = new TestClipboard();
  select(editor, 'apg');
  fireClipboard(editor.view.dom, 'copy', clipboard);
  fireClipboard(editor.view.dom, 'paste', clipboard);

  await settled();
  const [input] = calls('node.duplicate');
  expect(input).toEqual({
    type: 'node.duplicate',
    userId: 'human',
    nodeId: 'apg',
    duplicateId: expect.stringMatching(/pg$/),
    parentId: 'docpg',
  });
  expect(outline(editor)).toEqual([
    'Before',
    'apg',
    input.duplicateId,
    'After',
  ]);
  expect(mocks.toast.success).toHaveBeenCalledOnce();
});

it('gives other apps the name and a link', () => {
  const editor = create([page('apg')], { editable: false });
  const clipboard = new TestClipboard();
  select(editor, 'apg');
  fireClipboard(editor.view.dom, 'copy', clipboard);
  const url = `${window.location.origin}/examplewc/apg`;
  expect(clipboard.getData('text/plain')).toBe(`Shot list ${url}`);
  expect(clipboard.getData('text/html')).toContain(
    `<a href="${url}">Shot list</a>`
  );
});

it('keeps the text around the pages', async () => {
  const editor = create([p('one', 'Before'), page('apg'), page('bpg')]);
  const target = create([p('x', 'Here')], { documentId: 'otherpg' });
  const clipboard = new TestClipboard();
  editor.commands.selectAll();
  fireClipboard(editor.view.dom, 'copy', clipboard);
  caretAtEnd(target);
  fireClipboard(target.view.dom, 'paste', clipboard);
  await settled();

  const inputs = calls('node.duplicate');
  expect(inputs.map((input) => [input.nodeId, input.parentId])).toEqual([
    ['apg', 'otherpg'],
    ['bpg', 'otherpg'],
  ]);
  expect(outline(target)).toEqual([
    'Here',
    'Before',
    ...inputs.map((input) => input.duplicateId),
  ]);
});

it('does not touch a copy of text alone', () => {
  const editor = create([p('one', 'Before'), page('apg')]);
  const clipboard = new TestClipboard();
  editor.view.dispatch(
    editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 1, 7))
  );
  fireClipboard(editor.view.dom, 'copy', clipboard);
  expect(clipboard.getData('text/plain')).toBe('Before');
  expect(clipboard.getData('application/x-colanode-nodes')).toBe('');
});

it('moves a page that was cut, and copies it when pasted again', async () => {
  const editor = create([p('one', 'Before'), page('apg'), p('two', 'After')]);
  const clipboard = new TestClipboard();
  select(editor, 'apg');
  fireClipboard(editor.view.dom, 'cut', clipboard);
  expect(outline(editor)).toEqual(['Before', 'After']);

  // Back into the same page: the block returns, and nothing is created.
  fireClipboard(editor.view.dom, 'paste', clipboard);
  await idle();
  expect(outline(editor)).toContain('apg');
  expect(mocks.execute).not.toHaveBeenCalled();

  fireClipboard(editor.view.dom, 'paste', clipboard);
  await settled();
  expect(calls('node.duplicate')).toHaveLength(1);
});

it('moves a cut page to the page it is pasted in', async () => {
  const editor = create([page('apg'), p('one', 'Text')]);
  const target = create([p('x', '')], { documentId: 'otherpg' });
  mocks.execute.mockImplementation(async (input) => ({
    success: true,
    output: {
      action: input.action,
      result:
        input.action === 'preview'
          ? ready
          : { status: 'applied', itemCount: 1 },
    },
  }));
  const clipboard = new TestClipboard();
  select(editor, 'apg');
  fireClipboard(editor.view.dom, 'cut', clipboard);
  fireClipboard(target.view.dom, 'paste', clipboard);
  await waitFor(() => expect(calls('node.move')).toHaveLength(2));
  expect(calls('node.move')[1]).toMatchObject({
    action: 'apply',
    approval: 'yes',
    candidate: {
      nodeId: 'apg',
      originalParentId: 'docpg',
      parentId: 'otherpg',
    },
  });
  expect(outline(target)).toContain('apg');
  expect(calls('node.duplicate')).toEqual([]);
});

it.each([
  [
    'other people would see it',
    { audience: { keep: { gains: [{}], loses: [], changes: [] } } },
  ],
  ['someone is invited there', { invitedAbove: 1 }],
  ['it goes to another Space', { isSameSpace: false }],
])('asks before moving a cut page when %s', async (_, change) => {
  mocks.execute.mockImplementation(async (input) => ({
    success: true,
    output: { action: input.action, result: { ...ready, ...change } },
  }));
  const review = vi.fn(async () => 'cancelled' as const);
  const stop = provideMoveReview(review);
  try {
    const editor = create([page('apg'), p('one', 'Text')]);
    const target = create([p('x', '')], { documentId: 'otherpg' });
    const clipboard = new TestClipboard();
    select(editor, 'apg');
    fireClipboard(editor.view.dom, 'cut', clipboard);
    fireClipboard(target.view.dom, 'paste', clipboard);
    await settled();
    expect(review).toHaveBeenCalledWith({
      node: expect.objectContaining({ id: 'apg' }),
      parentId: 'otherpg',
    });
    // Nothing has moved, and what was pasted still leads to the page.
    expect(calls('node.move').map(({ action }) => action)).toEqual(['preview']);
    expect(outline(target)).toContain('apg');
    expect(mocks.toast.warning).toHaveBeenCalledOnce();
  } finally {
    stop();
  }
});

it('says why a cut page stays when they do not manage its Space', async () => {
  mocks.execute.mockResolvedValue({
    success: false,
    error: { message: 'Only people who manage the Space can move this.' },
  });
  const editor = create([page('apg'), p('one', 'Text')]);
  const target = create([p('x', '')], { documentId: 'otherpg' });
  const clipboard = new TestClipboard();
  select(editor, 'apg');
  fireClipboard(editor.view.dom, 'cut', clipboard);
  fireClipboard(target.view.dom, 'paste', clipboard);
  await settled();
  expect(outline(target)).toContain('apg');
  expect(mocks.toast.warning).toHaveBeenCalledWith(
    'The page was not moved, so a link to it was pasted.',
    expect.objectContaining({
      description: 'Only people who manage the Space can move this.',
    })
  );
});

it('pastes a link to a page that lives elsewhere as a link', async () => {
  const editor = create([page('farpg'), p('one', 'Text')]);
  const target = create([p('x', '')], { documentId: 'otherpg' });
  const clipboard = new TestClipboard();
  select(editor, 'farpg');
  fireClipboard(editor.view.dom, 'copy', clipboard);
  fireClipboard(target.view.dom, 'paste', clipboard);
  await idle();
  expect(outline(target)).toContain('farpg');
  expect(mocks.execute).not.toHaveBeenCalled();
});

it.each([
  ['another account', { userId: 'someone' }, null],
  ['a page that only claims to be from here', {}, 'forged'],
])('pastes a link for %s', async (_, options, forged) => {
  const editor = create([page('apg'), p('one', 'Text')], options);
  const target = create([p('x', '')], { documentId: 'otherpg' });
  let clipboard = new TestClipboard();
  select(editor, 'apg');
  fireClipboard(editor.view.dom, 'copy', clipboard);
  if (forged) {
    const html = clipboard.getData('text/html');
    clipboard = new TestClipboard();
    clipboard.setData('text/html', html);
  }
  fireClipboard(target.view.dom, 'paste', clipboard);
  await idle();
  expect(outline(target)).not.toContain('apg');
  expect(target.getText()).toContain('Shot list');
  expect(mocks.execute).not.toHaveBeenCalled();
});

it('takes the block away again when the copy fails', async () => {
  mocks.execute.mockResolvedValue({
    success: false,
    error: { code: 'unknown', message: 'No connection.' },
  });
  const editor = create([page('apg'), p('one', 'Text')]);
  const clipboard = new TestClipboard();
  select(editor, 'apg');
  fireClipboard(editor.view.dom, 'copy', clipboard);
  fireClipboard(editor.view.dom, 'paste', clipboard);
  await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledOnce());
  expect(outline(editor)).toEqual(['apg', 'Text']);
});

it('makes one copy when the keys are held or pressed again meanwhile', async () => {
  let answer = () => {};
  mocks.execute.mockImplementation(
    (input) =>
      new Promise((resolve) => {
        answer = () => resolve(report(input.duplicateId));
      })
  );
  const editor = create([page('apg'), p('one', 'Text')]);
  const clipboard = new TestClipboard();
  const press = (repeat: boolean) => {
    editor.view.dom.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'v',
        ctrlKey: true,
        repeat,
        bubbles: true,
      })
    );
    fireClipboard(editor.view.dom, 'paste', clipboard);
  };
  select(editor, 'apg');
  fireClipboard(editor.view.dom, 'copy', clipboard);
  press(false);
  await waitFor(() => expect(mocks.execute).toHaveBeenCalledOnce());
  press(false);
  press(true);
  answer();
  await settled();
  // Still held after the first copy is done.
  press(true);
  await idle();
  expect(mocks.execute).toHaveBeenCalledOnce();
  expect(outline(editor)).toHaveLength(3);
});

it('works from the block handle, where the focus is outside the editor', async () => {
  const editor = create([page('apg'), p('one', 'Text')]);
  const clipboard = new TestClipboard();
  select(editor, 'apg');
  fireClipboard(document.body, 'copy', clipboard);
  fireClipboard(document.body, 'paste', clipboard);
  await settled();
  expect(calls('node.duplicate')).toHaveLength(1);
  expect(outline(editor)).toHaveLength(3);

  // Not while typing somewhere else.
  const input = document.createElement('input');
  document.body.append(input);
  fireClipboard(input, 'paste', clipboard);
  await idle();
  expect(calls('node.duplicate')).toHaveLength(1);
});

it('does not move a page that changed parents after cut', async () => {
  const editor = create([page('apg'), p('one', 'Text')]);
  const target = create([p('x', '')], { documentId: 'otherpg' });
  const clipboard = new TestClipboard();
  select(editor, 'apg');
  fireClipboard(editor.view.dom, 'cut', clipboard);
  const original = pages.apg!.parentId;
  try {
    pages.apg!.parentId = 'changedpg';
    fireClipboard(target.view.dom, 'paste', clipboard);
    await idle();
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(outline(target)).toContain('apg');
  } finally {
    pages.apg!.parentId = original;
  }
});
it('only cuts from the last editor selected by handle', () => {
  const first = create([p('start', 'Start'), page('apg')]);
  const second = create([p('another', 'Another'), page('bpg')]);
  select(first, 'apg');
  select(second, 'bpg');
  fireClipboard(document.body, 'cut', new TestClipboard());
  expect(outline(first)).toContain('apg');
  expect(outline(second)).not.toContain('bpg');
});

it.each(['body', 'handle'])(
  'leaves a background page alone when a modal paragraph owns clipboard events on %s',
  async (where) => {
    const a = create([p('before', 'A'), page('apg')]);
    const b = create([p('paragraph', 'B')], { documentId: 'modalpg' });
    const modal = document.createElement('div');
    modal.setAttribute('role', 'dialog');
    document.body.append(modal);
    modal.append(b.view.dom);
    const handle = document.createElement('button');
    handle.setAttribute('aria-label', 'Block actions');
    modal.append(handle);
    const data = new TestClipboard();
    select(a, 'apg');
    fireClipboard(a.view.dom, 'copy', data);
    select(b, 'paragraph');
    const target = where === 'body' ? document.body : handle;
    expect(fireClipboard(target, 'paste', data).defaultPrevented).toBe(false);
    expect(fireClipboard(target, 'cut', data).defaultPrevented).toBe(false);
    await idle();
    expect(outline(a)).toEqual(['A', 'apg']);
    expect(outline(b)).toEqual(['B']);
    expect(mocks.execute).not.toHaveBeenCalled();
  }
);
it('ignores an unowned handle and respects a non-page selection in a sibling editor', () => {
  const a = create([p('before', 'A'), page('apg')]);
  const b = create([p('paragraph', 'B')], { documentId: 'other' });
  const handle = document.createElement('button');
  handle.setAttribute('aria-label', 'Block actions');
  document.body.append(handle);
  const data = new TestClipboard();
  select(a, 'apg');
  expect(fireClipboard(handle, 'cut', data).defaultPrevented).toBe(false);
  blockHandleOwners.set(handle, a.view.dom);
  expect(fireClipboard(handle, 'copy', data).defaultPrevented).toBe(true);
  select(b, 'paragraph');
  expect(fireClipboard(document.body, 'cut', data).defaultPrevented).toBe(
    false
  );
  expect(outline(a)).toEqual(['A', 'apg']);
});

it('routes clipboard events from a focused block menu item only to its own editor', async () => {
  const first = create([p('before', 'A'), page('apg')]);
  const second = create([p('paragraph', 'B'), page('bpg')], {
    documentId: 'other',
  });
  const modal = document.createElement('div');
  modal.setAttribute('role', 'dialog');
  document.body.append(modal);
  modal.append(second.view.dom);
  const menu = document.createElement('div');
  menu.setAttribute('aria-label', 'Block actions');
  menu.setAttribute('role', 'menu');
  modal.append(menu);
  const item = document.createElement('summary');
  menu.append(item);
  select(first, 'apg');
  select(second, 'bpg');
  const data = new TestClipboard();
  blockHandleOwners.set(menu, first.view.dom);
  expect(fireClipboard(item, 'copy', data).defaultPrevented).toBe(false);
  blockHandleOwners.set(menu, second.view.dom);
  expect(fireClipboard(item, 'copy', data).defaultPrevented).toBe(true);
  expect(fireClipboard(item, 'cut', data).defaultPrevented).toBe(true);
  expect(outline(second)).toEqual(['B']);
  expect(outline(first)).toEqual(['A', 'apg']);
});

const database = (id: string, attrs = {}): JSONContent => ({
  type: 'database',
  attrs: { id, inline: true, ...attrs },
});
const shown = (editor: Editor) =>
  (editor.getJSON().content ?? [])
    .filter(({ type }) => type === 'database')
    .map(({ attrs: { indent: _, ...attrs } = {} }) => attrs);
const view = (sourceViewId: string | null = null) => ({
  id: expect.stringMatching(/bl$/),
  inline: true,
  sourceDatabaseId: 'adb',
  sourceViewId,
});
const original = {
  id: 'adb',
  inline: true,
  sourceDatabaseId: null,
  sourceViewId: null,
};
const answerMove = (result: object) =>
  mocks.execute.mockImplementation(async (input) => ({
    success: true,
    output: {
      action: input.action,
      result:
        input.action === 'preview'
          ? result
          : { status: 'applied', itemCount: 1 },
    },
  }));

it.each(['editor', 'handle'])(
  'pastes a copied database as a linked view of it, from the %s',
  async (where) => {
    const editor = create([p('one', 'Before'), database('adb')]);
    const target = where === 'editor' ? editor.view.dom : document.body;
    const clipboard = new TestClipboard();
    select(editor, 'adb');
    fireClipboard(target, 'copy', clipboard);
    fireClipboard(target, 'paste', clipboard);
    fireClipboard(target, 'paste', clipboard);
    await idle();
    expect(shown(editor)).toEqual([original, view(), view()]);
    expect(new Set(shown(editor).map((attrs) => attrs!.id)).size).toBe(3);
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(mocks.toast.loading).not.toHaveBeenCalled();
  }
);

it('pastes a copied database in another page, and its name in other apps', async () => {
  const editor = create([database('adb')]);
  const target = create([p('x', '')], { documentId: 'otherpg' });
  const clipboard = new TestClipboard();
  select(editor, 'adb');
  fireClipboard(editor.view.dom, 'copy', clipboard);
  fireClipboard(target.view.dom, 'paste', clipboard);
  await idle();
  expect(shown(target)).toEqual([view()]);
  expect(clipboard.getData('text/plain')).toBe(
    `Shots ${window.location.origin}/examplewc/adb`
  );
});

it('keeps what a linked view shows when it is copied or cut', async () => {
  const linked = { sourceDatabaseId: 'adb', sourceViewId: 'boarddv' };
  const editor = create([database('viewbl', linked), p('one', 'Text')]);
  const clipboard = new TestClipboard();
  select(editor, 'viewbl');
  fireClipboard(editor.view.dom, 'copy', clipboard);
  fireClipboard(editor.view.dom, 'paste', clipboard);
  expect(shown(editor)).toEqual([
    { id: 'viewbl', inline: true, ...linked },
    view('boarddv'),
  ]);
  expect(shown(editor)[1]!.id).not.toBe('viewbl');

  const target = create([p('x', '')], { documentId: 'otherpg' });
  select(editor, 'viewbl');
  fireClipboard(editor.view.dom, 'cut', clipboard);
  fireClipboard(target.view.dom, 'paste', clipboard);
  await idle();
  expect(shown(editor)).toHaveLength(1);
  expect(shown(target)).toEqual([{ id: 'viewbl', inline: true, ...linked }]);
  expect(mocks.execute).not.toHaveBeenCalled();
});

it('puts a cut database back in its page, then adds linked views', async () => {
  const editor = create([database('adb'), p('one', 'Text')]);
  const clipboard = new TestClipboard();
  select(editor, 'adb');
  fireClipboard(editor.view.dom, 'cut', clipboard);
  expect(shown(editor)).toEqual([]);
  fireClipboard(editor.view.dom, 'paste', clipboard);
  await idle();
  expect(shown(editor)).toEqual([original]);
  fireClipboard(editor.view.dom, 'paste', clipboard);
  await idle();
  expect(shown(editor)).toHaveLength(2);
  expect(shown(editor)).toContainEqual(view());
  expect(mocks.execute).not.toHaveBeenCalled();
});

it.each([
  ['moves', ready, original],
  ['links to', { status: 'blocked', reason: 'cycle' }, view()],
])(
  '%s a database that was cut from another page',
  async (_, result, expected) => {
    answerMove(result);
    const editor = create([database('adb'), p('one', 'Text')]);
    const target = create([p('x', '')], { documentId: 'otherpg' });
    const clipboard = new TestClipboard();
    select(editor, 'adb');
    fireClipboard(editor.view.dom, 'cut', clipboard);
    fireClipboard(target.view.dom, 'paste', clipboard);
    await idle();
    expect(calls('node.move')[0]).toMatchObject({
      candidate: {
        nodeId: 'adb',
        originalParentId: 'docpg',
        parentId: 'otherpg',
      },
    });
    expect(shown(target)).toEqual([expected]);
    expect(mocks.toast.warning).toHaveBeenCalledTimes(
      expected === original ? 0 : 1
    );
  }
);

it.each(['another page', 'its own page'])(
  'does not take a database that has not loaded out of its place, pasted in %s',
  async (where) => {
    const loaded = databases.adb!;
    delete databases.adb;
    try {
      const editor = create([database('adb'), p('one', 'Text')]);
      const target =
        where === 'its own page'
          ? editor
          : create([p('x', '')], { documentId: 'otherpg' });
      const clipboard = new TestClipboard();
      select(editor, 'adb');
      fireClipboard(editor.view.dom, 'cut', clipboard);
      fireClipboard(target.view.dom, 'paste', clipboard);
      await idle();
      expect(mocks.execute).not.toHaveBeenCalled();
      expect(shown(target)).toEqual([target === editor ? original : view()]);
      expect(mocks.toast.warning).toHaveBeenCalledTimes(
        target === editor ? 0 : 1
      );
    } finally {
      databases.adb = loaded;
    }
  }
);

it('shows a linked view until the database has moved', async () => {
  let confirm = () => {};
  mocks.execute.mockImplementation(async (input) => {
    if (input.action === 'apply')
      await new Promise<void>((resolve) => (confirm = resolve));
    return {
      success: true,
      output: {
        action: input.action,
        result:
          input.action === 'preview'
            ? ready
            : { status: 'applied', itemCount: 1 },
      },
    };
  });
  const editor = create([database('adb'), p('one', 'Text')]);
  const target = create([p('x', '')], { documentId: 'otherpg' });
  const clipboard = new TestClipboard();
  select(editor, 'adb');
  fireClipboard(editor.view.dom, 'cut', clipboard);
  fireClipboard(target.view.dom, 'paste', clipboard);
  await waitFor(() => expect(calls('node.move')).toHaveLength(2));
  expect(shown(target)).toEqual([view()]);
  confirm();
  await idle();
  expect(shown(target)).toEqual([original]);
});

it('pastes a reference to a database that lives elsewhere as a linked view', async () => {
  const editor = create([database('adb'), p('one', 'Text')], {
    documentId: 'thirdpg',
  });
  const target = create([p('x', '')], { documentId: 'otherpg' });
  const clipboard = new TestClipboard();
  select(editor, 'adb');
  fireClipboard(editor.view.dom, 'cut', clipboard);
  fireClipboard(target.view.dom, 'paste', clipboard);
  await idle();
  expect(shown(target)).toEqual([view()]);
  expect(mocks.execute).not.toHaveBeenCalled();
  // Where it was cut, the block returns as it was.
  fireClipboard(editor.view.dom, 'paste', clipboard);
  await idle();
  expect(shown(editor)).toEqual([original]);
});

it('pastes a link to a database copied by another account', async () => {
  const editor = create([database('adb')], { userId: 'someone' });
  const target = create([p('x', '')], { documentId: 'otherpg' });
  const clipboard = new TestClipboard();
  select(editor, 'adb');
  fireClipboard(editor.view.dom, 'copy', clipboard);
  fireClipboard(target.view.dom, 'paste', clipboard);
  await idle();
  expect(shown(target)).toEqual([]);
  expect(target.getText()).toContain('Shots');
});
