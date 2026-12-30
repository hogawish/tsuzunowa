import { act, fireEvent, render, screen } from '@testing-library/react';
import { Editor, type JSONContent, Node } from '@tiptap/core';
import TiptapDocument from '@tiptap/extension-document';
import TiptapText from '@tiptap/extension-text';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { findNodePosById } from '@colanode/client/lib';
import { BlockIndentExtension } from '@colanode/ui/editor/extensions/block-indent';
import { BlockquoteNode } from '@colanode/ui/editor/extensions/blockquote';
import { BulletListNode } from '@colanode/ui/editor/extensions/bullet-list';
import {
  ColumnListNode,
  ColumnNode,
} from '@colanode/ui/editor/extensions/columns';
import { IdExtension } from '@colanode/ui/editor/extensions/id';
import { ListItemNode } from '@colanode/ui/editor/extensions/list-item';
import { ParagraphNode } from '@colanode/ui/editor/extensions/paragraph';
import { ToggleNode } from '@colanode/ui/editor/extensions/toggle';
import { ActionMenu } from '@colanode/ui/editor/menus/action-menu';
import { handleFrame } from '@colanode/ui/lib/block-handle';

vi.mock('@colanode/ui/hooks/use-copy-block-link', () => ({
  useCopyBlockLink: () => vi.fn(),
}));

const PageBlock = Node.create({
  name: 'page',
  group: 'block',
  atom: true,
  addAttributes: () => ({ id: { default: null } }),
  renderHTML: ({ node }) => ['div', { 'data-id': node.attrs.id }],
});
const text = (id: string, attrs = {}): JSONContent => ({
  type: 'paragraph',
  attrs: { id, ...attrs },
  content: [{ type: 'text', text: id }],
});
const wrap = (type: string, id: string, ...content: JSONContent[]) => ({
  type,
  attrs: { id },
  content,
});

const container = (id: string, ...content: JSONContent[]) => ({
  ...wrap('blockquote', id, ...content),
  attrs: { id, container: true },
});
const page = (id: string) => ({ type: 'page', attrs: { id } });

// The editor starts at x=200, inside a page with a sidebar on its left.
// Every block as [left, top, right, bottom].
const layout: Record<string, [number, number, number, number]> = {
  one: [200, 100, 800, 130],
  two: [200, 140, 800, 170],
  nested: [224, 170, 800, 200],
  layout: [200, 210, 800, 290],
  'column-left': [200, 210, 490, 290],
  left: [209, 210, 490, 240],
  'left-page': [209, 240, 490, 290],
  'column-right': [510, 210, 800, 290],
  right: [519, 210, 800, 240],
  list: [200, 300, 800, 360],
  'item-1': [232, 300, 800, 330],
  'item-1-text': [232, 300, 800, 330],
  'item-2': [232, 330, 800, 360],
  'item-2-text': [232, 330, 800, 360],
  tall: [200, 370, 800, 670],
  last: [200, 670, 800, 700],
};

describe('the block handle', () => {
  let editor: Editor;
  let shift = 0;

  beforeEach(() => {
    shift = 0;
    document.body.innerHTML = `
      <div id="sidebar"></div>
      <div id="page" data-slot="scroll-area-viewport"><button id="other"></button><div id="content"></div></div>
      <div id="modal"></div>`;
    editor = new Editor({
      element: document.getElementById('content')!,
      extensions: [
        TiptapDocument,
        TiptapText,
        ParagraphNode,
        PageBlock,
        BulletListNode,
        ListItemNode,
        BlockquoteNode,
        // Its view is drawn by React, inside an editor component.
        ToggleNode.extend({ addNodeView: () => null }),
        ColumnListNode,
        ColumnNode,
        BlockIndentExtension,
        IdExtension,
      ],
      content: {
        type: 'doc',
        content: [
          text('one'),
          text('two'),
          text('nested', { indent: 1 }),
          wrap(
            'columnList',
            'layout',
            wrap('column', 'column-left', text('left'), page('left-page')),
            wrap('column', 'column-right', text('right'))
          ),
          wrap(
            'bulletList',
            'list',
            wrap('listItem', 'item-1', text('item-1-text')),
            wrap('listItem', 'item-2', text('item-2-text'))
          ),
          text('tall'),
          text('last'),
        ],
      },
    });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      function (this: HTMLElement) {
        if (this === editor.view.dom)
          return new DOMRect(200, 100 + shift, 600, 600);
        const box = layout[this.dataset.id ?? ''];
        if (box)
          return new DOMRect(
            box[0],
            box[1] + shift,
            box[2] - box[0],
            box[3] - box[1]
          );
        // The handle, on the left of the block it was last shown for.
        const grip = this.querySelector(
          ':scope > button[aria-label="Block actions"]'
        );
        if (grip && at) return new DOMRect(at.x - 40, at.y + 3, 40, 24);
        return new DOMRect();
      }
    );
    // The browser finds no block from a point beside the text.
    vi.spyOn(editor.view, 'posAtCoords').mockReturnValue(null);
    render(<ActionMenu editor={editor} documentId="page" />);
  });
  afterEach(() => {
    editor.destroy();
    vi.restoreAllMocks();
  });

  let at: { x: number; y: number } | null = null;
  const handle = () => screen.queryByRole('button', { name: 'Block actions' });
  const element = (id: string) =>
    document.querySelector<HTMLElement>(`[data-id="${id}"]`)!;
  const around = () => document.getElementById('page')!;
  const move = (x: number, y: number, target: Element = around(), init = {}) =>
    fireEvent.mouseMove(target, { clientX: x, clientY: y, ...init });
  /** The block the handle works on: the one it selects when it is opened. */
  const shownFor = () => {
    if (!handle()) return null;
    const drag = vi.fn();
    fireEvent.dragStart(handle()!, {
      dataTransfer: { clearData() {}, setData() {}, setDragImage: drag },
    });
    fireEvent.dragEnd(window);
    return (drag.mock.calls[0]![0] as HTMLElement).dataset.id;
  };
  const beside = (x: number, y: number, target?: Element) => {
    move(790, 20);
    move(x, y, target);
    return shownFor();
  };

  it('shows beside a block without touching the block first', () => {
    expect(beside(170, 115)).toBe('one');
    expect(beside(170, 155)).toBe('two');
    expect(beside(170, 500)).toBe('tall');
    // Between two blocks: the closer one, so that it does not flicker.
    expect(beside(170, 132)).toBe('one');
    expect(beside(170, 138)).toBe('two');
  });

  it('follows the mouse up and down the margin', () => {
    const seen: (string | undefined | null)[] = [];
    for (const y of [115, 129, 145, 155, 172, 185, 171, 165, 141, 128]) {
      move(170, y);
      seen.push(
        [...document.querySelectorAll<HTMLElement>('[data-id]')].find(
          (node) => node === hoveredBlock()
        )?.dataset.id
      );
    }
    expect(seen).toEqual([
      ...['one', 'one', 'two', 'two', 'nested', 'nested', 'nested'],
      ...['two', 'two', 'one'],
    ]);
  });
  // Read without a drag, which would end the hover.
  const hoveredBlock = () => {
    const add = handle()?.closest('div')?.querySelector('svg');
    if (!add) return null;
    const before = editor.state.doc;
    let pos = -1;
    const insert = vi
      .spyOn(editor.view, 'dispatch')
      .mockImplementation((tr) => {
        tr.steps[0]?.getMap().forEach((from) => (pos = from));
      });
    fireEvent.click(add);
    insert.mockRestore();
    expect(editor.state.doc).toBe(before);
    return editor.view.nodeDOM(pos);
  };

  it('finds nested blocks, list items and blocks in columns', () => {
    expect(beside(170, 185)).toBe('nested');
    expect(beside(170, 315)).toBe('item-1');
    expect(beside(170, 345)).toBe('item-2');
    expect(beside(170, 225)).toBe('left');
    expect(beside(170, 260)).toBe('left-page');
  });

  it('gives the gap between columns to the right one only', () => {
    const grid = document.querySelector('[data-column-grid]')!;
    expect(beside(500, 225, grid)).toBe('right');
    expect(beside(515, 225, element('column-right'))).toBe('right');
    // Over the end of the left column its own block keeps the handle.
    vi.mocked(editor.view.posAtCoords).mockImplementation(() => {
      const pos = editor.view.posAtDOM(element('left'), 0);
      return { pos, inside: pos - 1 };
    });
    expect(beside(488, 225, element('left'))).toBe('left');
  });

  it('keeps the block on a slanted way to its handle', () => {
    at = { x: 200, y: 140 };
    move(170, 145);
    expect(hoveredBlock()).toBe(element('two'));
    // The corner of the handle, over the edge of the block above.
    move(190, 141);
    expect(hoveredBlock()).toBe(element('two'));
    at = null;
  });

  it('stays away from everything else on the page', () => {
    const sidebar = document.getElementById('sidebar')!;
    const modal = document.getElementById('modal')!;
    const other = document.getElementById('other')!;
    for (const target of [sidebar, modal, other]) {
      expect(beside(170, 115, target)).toBeNull();
    }
    // Further out than the handle, above, below and right of the text.
    expect(beside(150, 115)).toBeNull();
    expect(beside(170, 95)).toBeNull();
    expect(beside(170, 705)).toBeNull();
    expect(beside(805, 115)).toBeNull();
    // And it goes away when the mouse leaves for one of them.
    move(170, 115);
    expect(handle()).not.toBeNull();
    move(170, 115, sidebar);
    expect(handle()).toBeNull();
  });

  it('does not follow while a button is down or the menu is open', () => {
    move(170, 115);
    move(170, 155, around(), { buttons: 1 });
    expect(hoveredBlock()).toBe(element('one'));
    fireEvent.click(handle()!);
    expect(screen.getByRole('menu')).toBeVisible();
    move(170, 155);
    expect(editor.state.selection.from).toBe(0);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
  });

  it('does not stay behind when the page scrolls', () => {
    move(170, 115);
    shift = -40;
    fireEvent.scroll(document.getElementById('sidebar')!);
    expect(handle()).not.toBeNull();
    fireEvent.scroll(around());
    expect(handle()).toBeNull();
    move(170, 115);
    expect(hoveredBlock()).toBe(element('two'));
  });

  it('passes the wheel on to the page under it', () => {
    const scrollBy = vi.fn();
    around().scrollBy = scrollBy;
    move(170, 115);
    fireEvent.wheel(handle()!, { deltaY: 120 });
    expect(scrollBy).toHaveBeenCalledWith(0, 120);
  });

  it('keeps the handle that is dragged while the page scrolls', async () => {
    move(170, 115);
    fireEvent.dragStart(handle()!, {
      dataTransfer: { clearData() {}, setData() {}, setDragImage() {} },
    });
    fireEvent.scroll(around());
    expect(handle()).not.toBeNull();
    fireEvent.dragEnd(handle()!);
    await act(() => new Promise((resolve) => setTimeout(resolve, 1)));
    expect(handle()).toBeNull();
  });

  it('looks at few blocks on a long page', () => {
    const many = Array.from({ length: 3000 }, (_, i) => text(`p${i}`));
    editor.commands.setContent({ type: 'doc', content: many });
    many.forEach((_, i) => {
      layout[`p${i}`] = [200, 100 + i * 30, 800, 130 + i * 30];
    });
    const measure = vi.mocked(HTMLElement.prototype.getBoundingClientRect);
    measure.mockClear();
    move(170, 555);
    expect(hoveredBlock()).toBe(element('p15'));
    expect(measure.mock.calls.length).toBeLessThan(60);
    many.forEach((_, i) => delete layout[`p${i}`]);
  });

  describe('with containers', () => {
    const boxes: typeof layout = {
      box: [200, 100, 800, 330],
      'box-line': [217, 113, 783, 143],
      'box-page': [217, 143, 783, 173],
      'box-list': [217, 173, 783, 203],
      'box-item': [249, 173, 783, 203],
      'box-item-text': [249, 173, 783, 203],
      'box-layout': [217, 203, 783, 233],
      'box-left': [217, 203, 490, 233],
      'box-left-text': [226, 203, 490, 233],
      'box-right': [510, 203, 783, 233],
      'box-right-text': [519, 203, 783, 233],
      inner: [217, 243, 783, 309],
      'inner-one': [234, 256, 766, 286],
      'inner-page': [234, 286, 766, 296],
      quote: [200, 340, 800, 400],
      'quote-one': [212, 350, 800, 370],
      'quote-two': [212, 370, 800, 390],
      'outer-toggle': [200, 410, 800, 520],
      summary: [228, 410, 800, 440],
      'toggle-box': [228, 440, 800, 510],
      'toggle-one': [245, 453, 783, 483],
      'toggle-two': [245, 483, 783, 497],
    };
    beforeEach(() => {
      Object.assign(layout, boxes);
      editor.commands.setContent({
        type: 'doc',
        content: [
          container(
            'box',
            text('box-line'),
            page('box-page'),
            wrap(
              'bulletList',
              'box-list',
              wrap('listItem', 'box-item', text('box-item-text'))
            ),
            wrap(
              'columnList',
              'box-layout',
              wrap('column', 'box-left', text('box-left-text')),
              wrap('column', 'box-right', text('box-right-text'))
            ),
            container('inner', text('inner-one'), page('inner-page'))
          ),
          wrap('blockquote', 'quote', text('quote-one'), text('quote-two')),
          wrap(
            'toggle',
            'outer-toggle',
            text('summary'),
            container('toggle-box', text('toggle-one'), text('toggle-two'))
          ),
        ],
      });
    });
    afterEach(() => {
      Object.keys(boxes).forEach((id) => delete layout[id]);
    });
    const over = (x: number, y: number, id: string) => {
      vi.mocked(editor.view.posAtCoords).mockImplementation(() => {
        const pos = editor.view.posAtDOM(element(id), 0);
        return { pos, inside: pos - 1 };
      });
      return beside(x, y, element(id));
    };

    it('finds each block over its text, but a quote as a whole', () => {
      expect(over(300, 128, 'box-line')).toBe('box-line');
      expect(over(300, 188, 'box-item-text')).toBe('box-item');
      expect(over(300, 218, 'box-left-text')).toBe('box-left-text');
      expect(over(600, 218, 'box-right-text')).toBe('box-right-text');
      expect(over(300, 270, 'inner-one')).toBe('inner-one');
      expect(over(300, 468, 'toggle-one')).toBe('toggle-one');
      expect(over(300, 380, 'quote-two')).toBe('quote');
    });

    it('finds each block from the margin and the padding', () => {
      for (const [y, id] of [
        [128, 'box-line'],
        [158, 'box-page'],
        [188, 'box-item'],
        [218, 'box-left-text'],
        [270, 'inner-one'],
        [290, 'inner-page'],
        [328, 'inner-page'],
        [360, 'quote'],
        [425, 'outer-toggle'],
        [468, 'toggle-one'],
      ] as const)
        expect([y, beside(170, y)]).toEqual([y, id]);
      expect(beside(208, 158, element('box'))).toBe('box-page');
      expect(beside(790, 158, element('box'))).toBe('box-page');
    });

    it('takes the container itself above its first block', () => {
      expect(beside(400, 106, element('box'))).toBe('box');
      expect(beside(170, 106)).toBe('box');
      expect(beside(400, 250, element('inner'))).toBe('inner');
      expect(beside(400, 446, element('toggle-box'))).toBe('toggle-box');
    });

    it('goes from the handle of the container to that of its first block', () => {
      move(170, 106);
      expect(hoveredBlock()).toBe(element('box'));
      move(170, 120);
      expect(hoveredBlock()).toBe(element('box-line'));
      move(170, 108);
      expect(hoveredBlock()).toBe(element('box'));
    });

    it('adds a line inside the container', () => {
      move(170, 158);
      fireEvent.click(handle()!.parentElement!.querySelector('svg')!);
      const box = editor.state.doc.firstChild!;
      expect(box.childCount).toBe(6);
      expect(box.child(1).type.name).toBe('paragraph');
      expect(box.child(2).attrs.id).toBe('box-page');
      expect(editor.state.selection.$from.node(1)).toBe(box);
    });

    it('keeps the handle outside the border, and beside a right column', () => {
      const placed = (id: string) =>
        handleFrame(
          editor.view,
          findNodePosById(editor.state.doc, id) as number
        )?.left;
      for (const id of ['box', 'box-line', 'box-page', 'box-item', 'inner-one'])
        expect([id, placed(id)]).toEqual([id, 200]);
      expect(placed('box-left-text')).toBe(200);
      expect(placed('box-right-text')).toBeUndefined();
      expect(placed('toggle-one')).toBe(228);
      expect(placed('quote')).toBeUndefined();
      // One below the other on a narrow page.
      layout['box-right'] = [217, 233, 490, 243];
      expect(placed('box-right-text')).toBe(200);
    });
  });
});
