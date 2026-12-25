import { fireEvent, render, screen } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LinkMark } from '@colanode/ui/editor/extensions/link';
import { MarkRenderer } from '@colanode/ui/editor/renderers/mark';

vi.mock('sonner', () => ({ toast: vi.fn() }));

const opened = [
  'http://example.com/a',
  'https://example.com/a',
  'mailto:person@example.com',
  'tel:0300000000',
];
const inApp = ['/testwc/pagepg#block=targetbl', '#block=targetbl'];
const kept = [
  'file://server/share/a.txt',
  ' \u0001FI\nLE://server/share/a.txt',
  'data:text/plain,a',
  'ftp://example.com/a',
];

const marked = (href: unknown, attrs = {}) => ({
  type: 'text',
  text: 'Label',
  marks: [{ type: 'link', attrs: { href, ...attrs } }],
});

const editors: Editor[] = [];
const edit = (href: unknown, attrs = {}, editable = true) => {
  const editor = new Editor({
    element: document.body.appendChild(document.createElement('div')),
    editable,
    extensions: [Document, Paragraph, Text, LinkMark],
    content: {
      type: 'doc',
      content: [{ type: 'paragraph', content: [marked(href, attrs)] }],
    },
  });
  editors.push(editor);
  return editor;
};
const click = (editor: Editor, target: Element) => {
  const event = new MouseEvent('mouseup', { button: 0 });
  Object.defineProperty(event, 'target', { value: target });
  return editor.view.someProp('handleClick', (handler) =>
    handler(editor.view, 1, event)
  );
};

const open = vi.fn();
beforeEach(() => {
  vi.stubGlobal('open', open);
});
afterEach(() => {
  for (const editor of editors.splice(0)) {
    const host = editor.view.dom.parentElement;
    editor.destroy();
    host?.remove();
  }
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('a link in a page that is edited', () => {
  it.each([...opened, ...inApp])('opens %s apart from this tab', (href) => {
    const editor = edit(href);
    const link = editor.view.dom.querySelector('a')!;
    expect(link).toHaveAttribute('href', href);
    expect(click(editor, link)).toBe(true);
    expect(open).toHaveBeenCalledExactlyOnceWith(
      new URL(href, window.location.href).href,
      '_blank',
      'noopener,noreferrer'
    );
  });

  it.each(kept)('keeps %j as text whose address can be copied', (href) => {
    const editor = edit(href);
    expect(editor.view.dom.querySelector('[href]')).toBeNull();
    const text = editor.view.dom.querySelector('[data-link-address]')!;
    expect(text).toHaveTextContent('Label');

    click(editor, text);
    expect(open).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      expect.objectContaining({ description: href })
    );
    expect(editor.getJSON().content[0]).toMatchObject({
      content: [{ text: 'Label', marks: [{ attrs: { href } }] }],
    });
  });

  it('keeps the address when the text is copied to another place', () => {
    const html = edit(kept[0]).getHTML();
    const copy = edit('https://example.com');
    copy.commands.setContent(html);
    expect(copy.getJSON().content[0]).toMatchObject({
      content: [{ text: 'Label', marks: [{ attrs: { href: kept[0] } }] }],
    });
  });

  it.each([null, 1, '', {}])('draws a link to %j without failing', (href) => {
    const editor = edit(href);
    expect(editor.view.dom).toHaveTextContent('Label');
    expect(editor.view.dom.querySelector('[href]')).toBeNull();
  });
});

it('does not let a stored link choose how its page is related to this one', () => {
  const editor = edit('https://example.com', { rel: 'opener' }, false);
  expect(editor.view.dom.querySelector('a')).toHaveAttribute(
    'rel',
    'noopener noreferrer nofollow'
  );
});

describe('a link in a text that is only shown', () => {
  it.each([...opened, ...inApp])('leads to %s', (href) => {
    render(<MarkRenderer node={marked(href)}>Label</MarkRenderer>);
    const link = screen.getByRole('link', { name: 'Label' });
    expect(link).toHaveAttribute('href', href);
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it.each(kept)('keeps %j as text whose address can be copied', (href) => {
    render(<MarkRenderer node={marked(href)}>Label</MarkRenderer>);
    const text = screen.getByText('Label');
    expect(text).not.toHaveAttribute('href');
    fireEvent.click(text);
    expect(toast).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      expect.objectContaining({ description: href })
    );
  });

  it('draws an address that is not text without failing', () => {
    render(<MarkRenderer node={marked({})}>Label</MarkRenderer>);
    expect(screen.getByText('Label')).not.toHaveAttribute('href');
  });
});
