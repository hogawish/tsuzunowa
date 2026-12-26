// Modified: stable, single-block links using the existing document block IDs.
import type { Editor } from '@tiptap/core';
import { flushSync } from 'react-dom';

import { IdType, isIdOfType } from '@colanode/core';

export const buildPageLink = (
  origin: string,
  workspaceId: string,
  documentId: string
) =>
  new URL(
    `/${encodeURIComponent(workspaceId)}/${encodeURIComponent(documentId)}`,
    origin
  ).href;

export const buildBlockLink = (
  origin: string,
  workspaceId: string,
  documentId: string,
  blockId: string
) => {
  const url = new URL(buildPageLink(origin, workspaceId, documentId));
  url.hash = `block=${encodeURIComponent(blockId)}`;
  return url.href;
};

export const readBlockHash = (hash: string): string | null => {
  if (!hash.replace(/^#/, '').startsWith('block=')) return null;
  try {
    return decodeURIComponent(hash.replace(/^#/, '').slice(6)) || null;
  } catch {
    return null;
  }
};

// What an address without a block may name. Each opens at its own address.
const linkedTypes = [
  IdType.Page,
  IdType.Database,
  IdType.Record,
  IdType.Folder,
];

export const readLocalDocumentLink = (href: string, base: string) => {
  try {
    const url = new URL(href, base);
    if (url.origin !== new URL(base).origin) {
      return null;
    }
    const path = /^\/([a-z0-9]+wc)\/(?:(shared)\/)?([a-z0-9]+)\/?$/.exec(
      url.pathname
    );
    if (
      !path ||
      (url.hash
        ? !readBlockHash(url.hash)
        : path[2] !== 'shared' &&
          !linkedTypes.some((type) => isIdOfType(path[3]!, type)))
    )
      return null;
    return {
      workspaceId: path[1]!,
      documentId: path[3]!,
      shared: path[2] === 'shared',
      hash: url.hash.slice(1),
      search: url.search,
    };
  } catch {
    return null;
  }
};

export const blockAtTarget = (editor: Editor, target: EventTarget | null) => {
  if (!(target instanceof Node) || !editor.view.dom.contains(target))
    return null;
  try {
    const pos = editor.view.posAtDOM(target, 0);
    const resolved = editor.state.doc.resolve(pos);
    const after = resolved.nodeAfter;
    if (after?.isBlock && after.isAtom && typeof after.attrs.id === 'string') {
      return after.attrs.id;
    }
    for (let depth = resolved.depth; depth > 0; depth--) {
      const node = resolved.node(depth);
      if (node.isBlock && typeof node.attrs.id === 'string')
        return node.attrs.id;
    }
  } catch {
    // A nested editor or a widget outside the document has no block target.
  }
  return null;
};

export const findBlockElement = (
  editor: Editor,
  blockId: string
): HTMLElement | null => {
  let element: HTMLElement | null = null;
  editor.state.doc.descendants((node, pos) => {
    if (node.attrs.id !== blockId) return;
    const dom = editor.view.nodeDOM(pos);
    if (dom instanceof HTMLElement) element = dom;
    return false;
  });
  return element;
};

export const revealEditorToggles = (element: HTMLElement) => {
  const buttons: HTMLButtonElement[] = [];
  let ancestor = element.parentElement;
  while (ancestor) {
    const toggle = ancestor.closest('[data-type="toggle"][data-open="false"]');
    if (!toggle) break;

    const button = toggle.querySelector<HTMLButtonElement>(
      ':scope > button[aria-expanded="false"]'
    );
    if (button) buttons.push(button);
    ancestor = toggle.parentElement;
  }

  if (buttons.length) {
    // Reveal the target before the caller measures or scrolls to it.
    flushSync(() => buttons.forEach((button) => button.click()));
  }
};

export const highlightBlock = (element: HTMLElement) => {
  let details = element.parentElement?.closest('details');
  while (details) {
    details.open = true;
    details = details.parentElement?.closest('details');
  }
  element.scrollIntoView({ block: 'center', behavior: 'auto' });
  // Avoid DOM class/style mutations that ProseMirror can interpret as edits.
  return element.animate?.(
    [
      { outline: '2px solid #3b82f6', outlineOffset: '3px' },
      { outline: '2px solid #3b82f6', outlineOffset: '3px', offset: 0.8 },
      { outline: '2px solid transparent', outlineOffset: '3px' },
    ],
    { duration: 2000 }
  );
};
