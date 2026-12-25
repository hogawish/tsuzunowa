import { JSONContent } from '@tiptap/core';
import { Fragment } from 'react';

import { isLinkAddress } from '@colanode/core';
import { defaultClasses } from '@colanode/ui/editor/classes';
import { fixedEditorTextColors } from '@colanode/ui/lib/editor';
import {
  plainLinkAttributes,
  showLinkAddress,
} from '@colanode/ui/lib/link-address';

interface MarkRendererProps {
  node: JSONContent;
  children: React.ReactNode | React.ReactNode[];
}

export const MarkRenderer = ({ node, children }: MarkRendererProps) => {
  let result = <Fragment>{children}</Fragment>;

  if (node.marks && node.marks.length > 0) {
    node.marks.forEach((mark) => {
      if (mark.type === 'bold') {
        result = <strong>{result}</strong>;
      } else if (mark.type === 'italic') {
        result = <em>{result}</em>;
      } else if (mark.type === 'underline') {
        result = <u>{result}</u>;
      } else if (mark.type === 'strike') {
        result = <s>{result}</s>;
      } else if (mark.type === 'code') {
        result = <code className={defaultClasses.code}>{result}</code>;
      } else if (mark.type === 'color' && mark.attrs?.color) {
        const fixedColor = fixedEditorTextColors.find(
          (color) => color.color === mark.attrs?.color
        );
        result = (
          <span
            data-color={mark.attrs.color}
            className={fixedColor?.textClass ?? `text-${mark.attrs.color}-600`}
          >
            {result}
          </span>
        );
      } else if (mark.type === 'highlight' && mark.attrs?.highlight) {
        result = (
          <span
            data-highlight={mark.attrs.highlight}
            className={`bg-${mark.attrs.highlight}-200`}
          >
            {result}
          </span>
        );
      } else if (mark.type === 'link' && mark.attrs?.href) {
        const address: unknown = mark.attrs.href;
        if (isLinkAddress(address)) {
          result = (
            <a
              href={address}
              target="_blank"
              className={defaultClasses.link}
              rel="noopener noreferrer"
            >
              {result}
            </a>
          );
        } else {
          const { class: className, ...attributes } =
            plainLinkAttributes(address);
          result = (
            <span
              {...attributes}
              className={className}
              onClick={() => showLinkAddress(String(address))}
            >
              {result}
            </span>
          );
        }
      }
    });
  }

  return result;
};
