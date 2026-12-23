import { fireEvent, render, screen } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import TiptapDocument from '@tiptap/extension-document';
import TiptapText from '@tiptap/extension-text';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { IdExtension } from '@colanode/ui/editor/extensions/id';
import { ParagraphNode } from '@colanode/ui/editor/extensions/paragraph';
import { ActionMenu } from '@colanode/ui/editor/menus/action-menu';
import { edgeScrollSpeed } from '@colanode/ui/lib/drag-auto-scroll';

vi.mock('@colanode/ui/hooks/use-copy-block-link', () => ({
  useCopyBlockLink: () => vi.fn(),
}));

describe('edge scroll speed', () => {
  const frame = { top: 100, bottom: 700 };

  it('rests in the middle and grows towards either edge', () => {
    expect(edgeScrollSpeed(400, frame)).toBe(0);
    expect(edgeScrollSpeed(181, frame)).toBe(0);
    const up = [170, 140, 110, 100].map((y) => edgeScrollSpeed(y, frame));
    const down = [630, 660, 690, 700].map((y) => edgeScrollSpeed(y, frame));
    expect(up.every((speed) => speed < 0)).toBe(true);
    expect([...up].sort((a, b) => b - a)).toEqual(up);
    expect(down).toEqual(up.map((speed) => -speed));
  });

  it('keeps full speed past the edge and a still area in a low frame', () => {
    expect(edgeScrollSpeed(20, frame)).toBe(edgeScrollSpeed(100, frame));
    expect(edgeScrollSpeed(60, { top: 0, bottom: 120 })).toBe(0);
    expect(edgeScrollSpeed(0, { top: 0, bottom: 0 })).toBe(0);
  });
});

describe('dragging a block by its handle', () => {
  let editor: Editor;
  let page: HTMLElement;
  let modal: HTMLElement;

  // A page with another one open over it in a modal. The editor is in the modal.
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: [
        'requestAnimationFrame',
        'cancelAnimationFrame',
        'performance',
        'setTimeout',
        'clearTimeout',
      ],
    });
    document.body.innerHTML = `
      <div data-slot="scroll-area-viewport" id="page">
        <div data-slot="scroll-area-viewport" id="modal"></div>
      </div>`;
    page = document.getElementById('page')!;
    modal = document.getElementById('modal')!;
    for (const element of [page, modal]) {
      element.scrollTop = 500;
      element.getBoundingClientRect = () => new DOMRect(0, 100, 800, 600);
    }
    editor = new Editor({
      element: modal,
      extensions: [TiptapDocument, TiptapText, ParagraphNode, IdExtension],
      content: '<p>one</p><p>two</p>',
    });
    editor.view.dom.getBoundingClientRect = () => new DOMRect(0, 0, 800, 2000);
    vi.spyOn(editor.view, 'posAtCoords').mockReturnValue({ pos: 1, inside: 0 });
  });
  afterEach(() => {
    editor.destroy();
    vi.useRealTimers();
  });

  const startDrag = () => {
    const result = render(<ActionMenu editor={editor} documentId="page" />);
    fireEvent.mouseMove(editor.view.dom, { clientX: 100, clientY: 300 });
    const handle = screen.getByRole('button', { name: 'Block actions' });
    fireEvent.dragStart(handle, {
      dataTransfer: { clearData() {}, setData() {}, setDragImage() {} },
    });
    return { ...result, handle };
  };
  // jsdom has no DragEvent, so the coordinates are put on a plain event.
  const dragOver = (y: number, target: Element = editor.view.dom, x = 100) => {
    const event = new Event('dragover', { bubbles: true, cancelable: true });
    Object.assign(event, { clientX: x, clientY: y });
    target.dispatchEvent(event);
  };
  const scrolledIn = (ms: number) => {
    const before = modal.scrollTop;
    vi.advanceTimersByTime(ms);
    return modal.scrollTop - before;
  };

  it('scrolls the modal and not the page behind it, faster nearer the edge', () => {
    startDrag();
    dragOver(400);
    expect(scrolledIn(300)).toBe(0);
    dragOver(640);
    const near = scrolledIn(300);
    dragOver(695);
    const nearer = scrolledIn(300);
    expect(near).toBeGreaterThan(0);
    expect(nearer).toBeGreaterThan(near);
    dragOver(105);
    expect(scrolledIn(300)).toBeLessThan(0);
    dragOver(400);
    expect(scrolledIn(300)).toBe(0);
    expect(page.scrollTop).toBe(500);
  });

  it('scrolls over a block that keeps drag events to itself', () => {
    const table = document.createElement('div');
    table.addEventListener('dragover', (event) => event.stopPropagation());
    modal.append(table);
    startDrag();
    dragOver(695, table);
    expect(scrolledIn(300)).toBeGreaterThan(0);
  });

  it('waits while the pointer is beside the frame or has left the window', () => {
    startDrag();
    dragOver(695, document.body, 900);
    expect(scrolledIn(300)).toBe(0);
    dragOver(695);
    expect(scrolledIn(300)).toBeGreaterThan(0);
    vi.advanceTimersByTime(1000);
    expect(scrolledIn(300)).toBe(0);
    dragOver(695);
    expect(scrolledIn(300)).toBeGreaterThan(0);
  });

  it('waits outside the viewport or over the page behind the modal', () => {
    startDrag();
    dragOver(695);
    expect(scrolledIn(300)).toBeGreaterThan(0);
    dragOver(695, page);
    expect(scrolledIn(300)).toBe(0);
    dragOver(80);
    expect(scrolledIn(300)).toBe(0);
    dragOver(720);
    expect(scrolledIn(300)).toBe(0);
    dragOver(695);
    expect(scrolledIn(300)).toBeGreaterThan(0);
    expect(page.scrollTop).toBe(500);
  });

  it.each([
    ['a drop', () => window.dispatchEvent(new Event('drop'))],
    // Escape arrives as the end of the drag, too.
    ['the end of the drag', () => window.dispatchEvent(new Event('dragend'))],
    ['window blur', () => window.dispatchEvent(new Event('blur'))],
    [
      'the pointer moving again, when the end was lost',
      () => window.dispatchEvent(new Event('pointermove')),
    ],
  ])('stops for good on %s', (_, end) => {
    startDrag();
    dragOver(695);
    expect(scrolledIn(300)).toBeGreaterThan(0);
    end();
    dragOver(695);
    expect(scrolledIn(300)).toBe(0);
  });

  it('stops when the editor goes away', () => {
    const { unmount } = startDrag();
    dragOver(695);
    unmount();
    dragOver(695);
    expect(scrolledIn(300)).toBe(0);
  });
});
