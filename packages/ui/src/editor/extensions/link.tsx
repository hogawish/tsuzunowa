import { mergeAttributes } from '@tiptap/core';
import { Link } from '@tiptap/extension-link';
import { Plugin, PluginKey } from '@tiptap/pm/state';

import { isLinkAddress } from '@colanode/core';
import { defaultClasses } from '@colanode/ui/editor/classes';
import { notInCode } from '@colanode/ui/editor/extensions/code';
import { readLocalDocumentLink } from '@colanode/ui/lib/block-links';
import { openExternalUrl } from '@colanode/ui/lib/external-url';
import {
  linkAddressAttribute,
  plainLinkAttributes,
  showLinkAddress,
} from '@colanode/ui/lib/link-address';

export const LinkMark = Link.extend({
  inclusive: false,
  group: notInCode,
})
  .configure({
    autolink: true,
    enableClickSelection: false,
    // Clicks are handled below, where the address is checked first.
    openOnClick: false,
    HTMLAttributes: {
      class: defaultClasses.link,
    },
  })
  .extend({
    parseHTML() {
      return [
        ...(this.parent?.() ?? []),
        {
          tag: `[${linkAddressAttribute}]`,
          getAttrs: (element) => {
            const href = element.getAttribute(linkAddressAttribute);
            return href ? { href, title: null, class: null } : false;
          },
        },
      ];
    },
    // What is stored decides neither which addresses open nor what the page
    // they open in can reach.
    renderHTML({ HTMLAttributes }) {
      if (!isLinkAddress(HTMLAttributes.href)) {
        return ['span', plainLinkAttributes(HTMLAttributes.href), 0];
      }
      return [
        'a',
        mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, {
          rel: 'noopener noreferrer nofollow',
        }),
        0,
      ];
    },
    addProseMirrorPlugins() {
      const plugins = this.parent?.() || [];

      return [
        new Plugin({
          key: new PluginKey('handleRouterClickLink'),
          props: {
            handleClick: (view, _, event) => {
              // Don't handle clicks on links that are created and handled by Tanstack Router
              // Find the link element that is closest to the target - based on the original Tiptap link implementation

              if (!(event.target instanceof Element)) return false;
              // Tntentionally limit the lookup to the editor root.
              // Using tag names like DIV as boundaries breaks with custom NodeViews,
              const link = event.target.closest<HTMLElement>(
                `a, [${linkAddressAttribute}]`
              );
              if (!link || !this.editor.view.dom.contains(link)) return false;

              const address = link.getAttribute(linkAddressAttribute);
              if (address !== null) {
                if (address && event.button === 0) showLinkAddress(address);
                return false;
              }
              if (!(link instanceof HTMLAnchorElement)) return false;

              // The editor also handles clicks on mouseup. Leave navigation
              // for internal links to the DOM click handler.
              if (
                link.dataset.routerLink === 'true' ||
                (link.closest('[data-document-link-navigation]') !== null &&
                  link.hasAttribute('href') &&
                  readLocalDocumentLink(link.href, window.location.href) !==
                    null)
              ) {
                return true;
              }

              // The browser follows links by itself where nothing is edited.
              if (event.button !== 0 || !view.editable || !link.href) {
                return false;
              }
              openExternalUrl(link.href);
              return true;
            },
          },
        }),
        ...plugins,
      ];
    },
  });
