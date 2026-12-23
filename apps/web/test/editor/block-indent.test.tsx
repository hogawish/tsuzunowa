import { render, screen } from '@testing-library/react';
import { Editor, type JSONContent } from '@tiptap/core';
import TiptapDocument from '@tiptap/extension-document';
import { Paragraph } from '@tiptap/extension-paragraph';
import TiptapText from '@tiptap/extension-text';
import { UndoRedo } from '@tiptap/extensions';
import { NodeSelection, TextSelection } from '@tiptap/pm/state';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  buildEditorContent,
  findNodePosById,
  mapContentsToBlocks,
} from '@colanode/client/lib/editor';
import {
  extractDocumentText,
  getBlockIndent,
  type RichTextContent,
  richTextContentSchema,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';
import { DividerCommand } from '@colanode/ui/editor/commands';
import { AutoJoiner } from '@colanode/ui/editor/extensions/auto-joiner';
import { BlockIndentExtension } from '@colanode/ui/editor/extensions/block-indent';
import { BlockquoteNode } from '@colanode/ui/editor/extensions/blockquote';
import { BulletListNode } from '@colanode/ui/editor/extensions/bullet-list';
import {
  ColumnListNode,
  ColumnNode,
} from '@colanode/ui/editor/extensions/columns';
import { DividerNode } from '@colanode/ui/editor/extensions/divider';
import { Heading1Node } from '@colanode/ui/editor/extensions/heading1';
import { IdExtension } from '@colanode/ui/editor/extensions/id';
import { ListItemNode } from '@colanode/ui/editor/extensions/list-item';
import { ParagraphNode } from '@colanode/ui/editor/extensions/paragraph';
import { TabKeymapExtension } from '@colanode/ui/editor/extensions/tab-keymap';
import { ToggleNode } from '@colanode/ui/editor/extensions/toggle';
import { TrailingNode } from '@colanode/ui/editor/extensions/trailing-node';
import { DocumentRenderer } from '@colanode/ui/editor/renderers/document';
import { convertBlock } from '@colanode/ui/lib/block-formatting';
import {
  selectedBlockSlice,
  settleLevels,
} from '@colanode/ui/lib/block-indent';

const editors: Editor[] = [];
it('bounds malformed and oversized stored indent values', () => {
  expect(getBlockIndent({ indent: Number.MAX_SAFE_INTEGER })).toBe(32);
  expect(getBlockIndent({ indent: Number.POSITIVE_INFINITY })).toBe(0);
  expect(getBlockIndent({ indent: '999999999999999' })).toBe(0);
});

it('does not merge adjacent lists at different paragraph levels', () => {
  const editor = create([
    p('parent'),
    block('bulletList', 'upper', [block('listItem', 'one', [p('first')])], 1),
    p('separator'),
    block('bulletList', 'lower', [block('listItem', 'two', [p('second')])], 2),
  ]);
  const separator = findNodePosById(editor.state.doc, 'separator')!;
  editor.commands.deleteRange({
    from: separator,
    to: separator + editor.state.doc.nodeAt(separator)!.nodeSize,
  });
  expect(
    editor.getJSON().content?.filter((node) => node.type === 'bulletList')
  ).toHaveLength(2);
});

it('still merges adjacent lists at the same level', () => {
  const editor = create([
    block('bulletList', 'one', [block('listItem', 'a', [p('first')])]),
    p('separator'),
    block('bulletList', 'two', [block('listItem', 'b', [p('second')])]),
  ]);
  const separator = findNodePosById(editor.state.doc, 'separator')!;
  editor.commands.deleteRange({
    from: separator,
    to: separator + editor.state.doc.nodeAt(separator)!.nodeSize,
  });
  expect(
    editor.getJSON().content?.filter((node) => node.type === 'bulletList')
  ).toHaveLength(1);
});

it('preserves existing list IDs on synced edits and through undo and redo', () => {
  const list = (id: string) =>
    block('bulletList', id, [
      block('listItem', `${id}-item`, [p(`${id}-text`)]),
    ]);
  const editor = create([list('first'), p('gap'), list('second')]);
  const gap = findNodePosById(editor.state.doc, 'gap')!;
  editor.view.dispatch(
    editor.state.tr
      .delete(gap, gap + editor.state.doc.nodeAt(gap)!.nodeSize)
      .setMeta('preventUpdate', true)
  );
  expect(
    editor
      .getJSON()
      .content?.filter((node) => node.type === 'bulletList')
      .map((node) => node.attrs?.id)
  ).toEqual(['first', 'second']);
  expect(editor.commands.undo()).toBe(true);
  expect(editor.commands.redo()).toBe(true);
  expect(
    editor
      .getJSON()
      .content?.filter((node) => node.type === 'bulletList')
      .map((node) => node.attrs?.id)
  ).toEqual(['first', 'second']);
});

it('joins nested and root list pairs from one edit without shifting later positions', () => {
  const list = (id: string) =>
    block('bulletList', id, [
      block('listItem', `${id}-item`, [p(`${id}-text`)]),
    ]);
  const editor = create([
    block('toggle', 'toggle', [
      p('label'),
      list('inner-a'),
      p('inner-gap'),
      list('inner-b'),
    ]),
    list('outer-a'),
    p('outer-gap'),
    list('outer-b'),
  ]);
  const inner = findNodePosById(editor.state.doc, 'inner-gap')!;
  const outer = findNodePosById(editor.state.doc, 'outer-gap')!;
  const tr = editor.state.tr;
  tr.delete(outer, outer + editor.state.doc.nodeAt(outer)!.nodeSize);
  tr.delete(inner, inner + editor.state.doc.nodeAt(inner)!.nodeSize);
  editor.view.dispatch(tr);
  expect(
    editor.getJSON().content?.filter((node) => node.type === 'bulletList')
  ).toHaveLength(1);
  expect(
    editor
      .getJSON()
      .content?.[0]?.content?.filter((node) => node.type === 'bulletList')
  ).toHaveLength(1);
});
const p = (id: string, indent = 0, text = id): JSONContent => ({
  type: 'paragraph',
  attrs: { id, ...(indent && { indent }) },
  ...(text && { content: [{ type: 'text', text }] }),
});
const block = (type: string, id: string, content: JSONContent[], indent = 0) =>
  ({ type, attrs: { id, indent }, content }) as JSONContent;

const create = (content: JSONContent[]) => {
  const editor = new Editor({
    extensions: [
      IdExtension,
      BlockIndentExtension,
      TiptapDocument,
      TiptapText,
      ParagraphNode,
      Heading1Node,
      BlockquoteNode,
      BulletListNode,
      // Same order as the page editor: later keys are asked first.
      TabKeymapExtension,
      ListItemNode,
      // The React node views are not what is under test here.
      ToggleNode.extend({ addNodeView: () => null as never }),
      ColumnListNode,
      ColumnNode,
      DividerNode,
      TrailingNode,
      AutoJoiner,
      UndoRedo,
    ],
    content: { type: 'doc', content },
  });
  editors.push(editor);
  // jsdom has no layout, which scrolling the caret into view asks for.
  editor.view.setProps({ handleScrollToSelection: () => true });
  return editor;
};
afterEach(() => {
  editors.splice(0).forEach((editor) => editor.destroy());
  vi.restoreAllMocks();
});

const caret = (
  editor: Editor,
  id: string,
  offset = 0,
  toId = id,
  to = offset
) =>
  editor.view.dispatch(
    editor.state.tr.setSelection(
      TextSelection.create(
        editor.state.doc,
        findNodePosById(editor.state.doc, id)! + 1 + offset,
        findNodePosById(editor.state.doc, toId)! + 1 + to
      )
    )
  );
const press = (editor: Editor, key: string, shiftKey = false) => {
  const event = new KeyboardEvent('keydown', {
    key,
    shiftKey,
    bubbles: true,
    cancelable: true,
  });
  editor.view.someProp('handleKeyDown', (handle) => handle(editor.view, event));
};
/** `text:level` for each block, nested containers in brackets. */
const outline = (editor: Editor) => {
  const read = (nodes: JSONContent[] = []): string =>
    nodes
      .map((node) => {
        const level = node.attrs?.indent ? ':' + node.attrs.indent : '';
        const text = node.content?.every(({ type }) => type === 'text')
          ? node.content.map(({ text }) => text).join('')
          : node.content
            ? `${node.type}[${read(node.content)}]`
            : node.type === 'paragraph'
              ? '_'
              : node.type;
        return text + level;
      })
      .join(' ');
  return read(editor.getJSON().content);
};

describe('nesting blocks under a paragraph', () => {
  it('nests with Tab and moves back out with Shift+Tab, taking children along', () => {
    const editor = create([p('a'), p('b'), p('c', 1), p('d')]);
    caret(editor, 'b', 1);
    press(editor, 'Tab');
    expect(outline(editor)).toBe('a b:1 c:2 d');
    expect(editor.state.selection.$from.parent.attrs.id).toBe('b');
    expect(editor.state.selection.$from.parentOffset).toBe(1);
    // Already directly under its paragraph: nothing deeper, and no tab typed.
    press(editor, 'Tab');
    expect(outline(editor)).toBe('a b:1 c:2 d');
    press(editor, 'Tab', true);
    expect(outline(editor)).toBe('a b c:1 d');
  });

  it('moves every selected block, whatever its kind', () => {
    const editor = create([
      p('a'),
      block('heading1', 'h', [{ type: 'text', text: 'h' }]),
      block('bulletList', 'l', [block('listItem', 'i', [p('x')])]),
      p('d'),
      p('e'),
    ]);
    caret(editor, 'h', 0, 'd', 1);
    press(editor, 'Tab');
    expect(outline(editor)).toBe('a h:1 bulletList[listItem[x]]:1 d:1 e');
    press(editor, 'Tab', true);
    expect(outline(editor)).toBe('a h bulletList[listItem[x]] d e');
  });

  it('moves a block selected as a whole', () => {
    const editor = create([
      p('a'),
      block('bulletList', 'l', [block('listItem', 'i', [p('x')])]),
      p('b'),
    ]);
    editor.view.dispatch(
      editor.state.tr.setSelection(
        NodeSelection.create(
          editor.state.doc,
          findNodePosById(editor.state.doc, 'l')!
        )
      )
    );
    press(editor, 'Tab');
    expect(outline(editor)).toBe('a bulletList[listItem[x]]:1 b');
  });

  it('does not nest under a heading, as in Notion, and keeps the old tab there', () => {
    const editor = create([
      block('heading1', 'h', [{ type: 'text', text: 'h' }]),
      p('a'),
    ]);
    caret(editor, 'a');
    press(editor, 'Tab');
    expect(outline(editor)).toBe('h \ta');
    press(editor, 'Tab', true);
    expect(outline(editor)).toBe('h a');
  });

  it('leaves Tab in toggles and lists as it was', () => {
    const editor = create([
      block('toggle', 't', [p('s'), p('in')]),
      p('a'),
      p('b', 1),
      block('bulletList', 'l', [
        block('listItem', 'i', [p('x')]),
        block('listItem', 'j', [p('y')]),
      ]),
      p('z'),
    ]);
    caret(editor, 'a');
    press(editor, 'Tab');
    expect(outline(editor)).toBe(
      'toggle[s in a b:1] bulletList[listItem[x] listItem[y]] z'
    );
    press(editor, 'Tab', true);
    expect(outline(editor)).toBe(
      'toggle[s in] a b:1 bulletList[listItem[x] listItem[y]] z'
    );
    caret(editor, 'y');
    press(editor, 'Tab');
    expect(outline(editor)).toBe(
      'toggle[s in] a b:1 bulletList[listItem[x bulletList[listItem[y]]]] z'
    );
  });

  it('nests inside a toggle and a column, but never under a toggle summary', () => {
    const editor = create([
      block('toggle', 't', [p('s'), p('a'), p('b')]),
      block('columnList', 'cl', [
        block('column', 'c1', [p('c'), p('d')]),
        block('column', 'c2', [p('e')]),
      ]),
      p('z'),
    ]);
    caret(editor, 'b');
    press(editor, 'Tab');
    caret(editor, 'd');
    press(editor, 'Tab');
    caret(editor, 'e');
    press(editor, 'Tab');
    expect(outline(editor)).toBe(
      'toggle[s a b:1] columnList[column[c d:1] column[\te]] z'
    );
    // Out of the paragraph first, then out of the toggle.
    caret(editor, 'b');
    press(editor, 'Tab', true);
    expect(outline(editor)).toContain('toggle[s a b] ');
    press(editor, 'Tab', true);
    expect(outline(editor)).toContain('toggle[s a] b ');
  });

  it('continues with Enter where Notion does', () => {
    const editor = create([p('ab'), p('c', 1), p('d')]);
    caret(editor, 'ab', 2);
    press(editor, 'Enter');
    expect(outline(editor)).toBe('ab _:1 c:1 d');
    editor.commands.undo();
    caret(editor, 'ab', 1);
    press(editor, 'Enter');
    expect(outline(editor)).toBe('a b:1 c:1 d');
    editor.commands.undo();
    // In front of the text, the text keeps its children.
    caret(editor, 'ab', 0);
    press(editor, 'Enter');
    expect(outline(editor)).toBe('_ ab c:1 d');
    editor.commands.undo();
    caret(editor, 'c', 1);
    press(editor, 'Enter');
    expect(outline(editor)).toBe('ab c:1 _:1 d');
    press(editor, 'Enter');
    expect(outline(editor)).toBe('ab c:1 _ d');
  });

  it('moves a last child out with Backspace and joins the others as usual', () => {
    const editor = create([p('a'), p('b', 1), p('c', 1)]);
    caret(editor, 'c');
    press(editor, 'Backspace');
    expect(outline(editor)).toBe('a b:1 c');
    editor.commands.undo();
    caret(editor, 'b');
    press(editor, 'Backspace');
    expect(outline(editor)).toBe('ab c:1');
  });

  it('undoes and redoes a level change in one step', () => {
    const editor = create([p('a'), p('b'), p('c', 1)]);
    caret(editor, 'b');
    press(editor, 'Tab');
    editor.commands.undo();
    expect(outline(editor)).toBe('a b c:1');
    editor.commands.redo();
    expect(outline(editor)).toBe('a b:1 c:2');
  });

  it('keeps the level through list, toggle and heading conversions', () => {
    const editor = create([p('a'), p('b', 1), p('c', 2), p('d')]);
    expect(convertBlock(editor, 'b', 'bulletList')).toBe(true);
    expect(outline(editor)).toBe('a bulletList[listItem[b]]:1 c:2 d');
    caret(
      editor,
      editor.getJSON().content![1]!.content![0]!.content![0]!.attrs!.id
    );
    editor.commands.liftListItem('listItem');
    expect(outline(editor)).toBe('a b:1 c:2 d');
    const id = editor.getJSON().content![1]!.attrs!.id;
    expect(convertBlock(editor, id, 'toggle')).toBe(true);
    expect(outline(editor)).toBe('a toggle[b]:1 c:2 d');
    expect(convertBlock(editor, 'c', 'heading1')).toBe(true);
    expect(outline(editor)).toBe('a toggle[b]:1 c:2 d');
  });

  it('gives an inserted block the level it was inserted at', () => {
    const editor = create([p('a'), p('b', 1, '/x'), p('c')]);
    caret(editor, 'b');
    const from = editor.state.selection.from;
    DividerCommand.handler({
      editor,
      range: { from, to: from + 2 },
      context: null,
    });
    expect(outline(editor)).toMatch(/^a (_:1 )?horizontalRule:1 (_:1 )?c$/);
  });

  it('leaves no block deeper than the blocks above it allow', () => {
    expect(settleLevels([1, 1, 3, 2, 0, 2])).toEqual([0, 0, 1, 1, 0, 1]);
    const editor = create([p('a'), p('b', 1), p('c', 2), p('d')]);
    const pos = findNodePosById(editor.state.doc, 'b')!;
    editor.commands.deleteRange({
      from: pos,
      to: pos + editor.state.doc.nodeAt(pos)!.nodeSize,
    });
    expect(outline(editor)).toBe('a c:1 d');
  });

  it('pastes nested blocks at the level of the caret, with new IDs', () => {
    const editor = create([
      p('a'),
      p('b', 1),
      p('c', 2),
      p('d'),
      p('e', 1, ''),
    ]);
    editor.view.dispatch(
      editor.state.tr.setSelection(
        NodeSelection.create(
          editor.state.doc,
          findNodePosById(editor.state.doc, 'b')!
        )
      )
    );
    const { dom } = editor.view.serializeForClipboard(
      selectedBlockSlice(editor.state)
    );
    expect(dom.textContent).toBe('bc');
    const html = dom.innerHTML;
    caret(editor, 'e');
    editor.view.pasteHTML(html, new Event('paste') as ClipboardEvent);
    expect(outline(editor)).toBe('a b:1 c:2 d b:1 c:2');
    const ids = editor.getJSON().content!.map((node) => node.attrs!.id);
    expect(ids.slice(0, 4)).toEqual(['a', 'b', 'c', 'd']);
    expect(new Set(ids).size).toBe(6);
  });
});

describe('dragging nested blocks', () => {
  /** Drop the block between two blocks, as the handle in the margin does. */
  const drop = (editor: Editor, id: string, target: string, after = true) => {
    const { doc } = editor.state;
    editor.view.dispatch(
      editor.state.tr.setSelection(
        NodeSelection.create(doc, findNodePosById(doc, id)!)
      )
    );
    const slice = selectedBlockSlice(editor.state);
    const start = findNodePosById(doc, target)!;
    vi.spyOn(editor.view, 'posAtCoords').mockReturnValue({
      pos: after ? start + doc.nodeAt(start)!.nodeSize : start,
      inside: -1,
    });
    const event = new Event('drop') as DragEvent;
    return editor.view.someProp('handleDrop', (handle) =>
      handle(editor.view, event, slice, true)
    );
  };

  it('moves a block with everything nested under it', () => {
    const editor = create([p('a'), p('b', 1), p('c', 2), p('d'), p('e')]);
    expect(drop(editor, 'a', 'd')).toBe(true);
    expect(outline(editor)).toBe('d a b:1 c:2 e');
    expect(editor.getJSON().content!.map((node) => node.attrs!.id)).toEqual([
      'd',
      'a',
      'b',
      'c',
      'e',
    ]);
  });

  it('takes the level of where it lands', () => {
    const editor = create([p('a'), p('b', 1), p('c', 1), p('d'), p('e')]);
    drop(editor, 'e', 'a');
    expect(outline(editor)).toBe('a e:1 b:1 c:1 d');
    drop(editor, 'e', 'c');
    expect(outline(editor)).toBe('a b:1 c:1 e:1 d');
    drop(editor, 'b', 'd');
    expect(outline(editor)).toBe('a c:1 e:1 d b');
  });

  it('does nothing when dropped inside itself', () => {
    const editor = create([p('a'), p('b', 1), p('c', 1), p('d')]);
    expect(drop(editor, 'a', 'b')).toBe(true);
    expect(outline(editor)).toBe('a b:1 c:1 d');
  });

  it('starts at the first level inside a toggle', () => {
    const editor = create([
      block('toggle', 't', [p('s')]),
      p('a'),
      p('b', 1),
      p('c', 2),
    ]);
    drop(editor, 'b', 's');
    expect(outline(editor)).toBe('toggle[s b c:1] a');
  });

  it('leaves drags in a page without nesting to the stock behaviour', () => {
    const editor = create([p('a'), p('b')]);
    expect(drop(editor, 'a', 'b')).toBeFalsy();
  });
});

describe('storing nested blocks', () => {
  const save = (editor: Editor, before?: RichTextContent) =>
    mapContentsToBlocks(
      'page',
      editor.getJSON().content!,
      new Map(
        Object.values(before?.blocks ?? {}).map(({ id, index }) => [id, index])
      )
    );

  it('survives saving and reopening', () => {
    const editor = create([p('a'), p('b'), p('c')]);
    caret(editor, 'b', 0, 'c', 1);
    press(editor, 'Tab');
    const ydoc = new YDoc();
    ydoc.update(richTextContentSchema, {
      type: 'rich_text',
      blocks: save(editor),
    });
    const reopened = new YDoc(encodeState(ydoc.getState()));
    const content = reopened.getObject<RichTextContent>();
    expect(content.blocks.b).toMatchObject({
      parentId: 'page',
      attrs: { indent: 1 },
    });
    const next = create(buildEditorContent('page', content).content!);
    expect(outline(next)).toBe('a b:1 c:1');
    const again = new YDoc(encodeState(ydoc.getState()));
    again.update(richTextContentSchema, {
      type: 'rich_text',
      blocks: save(next, content),
    });
    expect(
      Object.values(again.getObject<RichTextContent>().blocks).map(
        ({ id, parentId, index, attrs }) => [id, parentId, index, attrs?.indent]
      )
    ).toEqual(
      Object.values(content.blocks).map(({ id, parentId, index, attrs }) => [
        id,
        parentId,
        index,
        attrs?.indent,
      ])
    );
    expect(extractDocumentText('page', content)).toBe(
      extractDocumentText('page', {
        type: 'rich_text',
        blocks: save(create([p('a'), p('b'), p('c')])),
      })
    );
  });

  it('writes nothing new into a page that nests nothing', () => {
    const blocks = save(create([p('a'), p('b')]));
    expect(Object.keys(blocks)).toEqual(['a', 'b']);
    for (const { attrs } of Object.values(blocks))
      expect(attrs).not.toHaveProperty('indent');
  });

  it('keeps every block, ID and position in a client that does not know levels', () => {
    const content: RichTextContent = {
      type: 'rich_text',
      blocks: save(create([p('a'), p('b', 1), p('c', 2)])),
    };
    const older = new Editor({
      extensions: [
        TiptapDocument,
        TiptapText,
        Paragraph.extend({
          addAttributes: () => ({ id: { default: null } }),
        }),
      ],
      enableContentCheck: true,
      onContentError: ({ error }) => {
        throw error;
      },
      content: buildEditorContent('page', content),
    });
    editors.push(older);
    const saved = save(older, content);
    expect(
      Object.values(saved).map(({ id, parentId, index, content }) => ({
        id,
        parentId,
        index,
        text: content?.[0]?.text,
      }))
    ).toEqual(
      Object.values(content.blocks).map(({ id, parentId, index, content }) => ({
        id,
        parentId,
        index,
        text: content?.[0]?.text,
      }))
    );
  });

  it('shows the levels when the page is only read', () => {
    render(
      <DocumentRenderer
        node={{ type: 'doc', content: [p('one'), p('two', 2)] }}
        keyPrefix="page"
      />
    );
    expect(screen.getByText('one').parentElement!.style.cssText).toBe('');
    expect(
      screen.getByText('two').closest('p')!.parentElement!.style.cssText
    ).toContain('3rem');
  });
});
