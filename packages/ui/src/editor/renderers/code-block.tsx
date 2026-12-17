import { JSONContent } from '@tiptap/core';
import { Clipboard } from 'lucide-react';
import { useState } from 'react';

import { defaultClasses } from '@colanode/ui/editor/classes';
import { MermaidBlock } from '@colanode/ui/editor/mermaid-block';
import { blockBackgroundClass } from '@colanode/ui/lib/block-formatting';
import { highlightCode, languages } from '@colanode/ui/lib/lowlight';

interface CodeBlockRendererProps {
  node: JSONContent;
  keyPrefix: string | null;
}

export const CodeBlockRenderer = ({
  node,
  keyPrefix,
}: CodeBlockRendererProps) => {
  const language = node.attrs?.language;

  const [copied, setCopied] = useState(false);

  const isMermaid = language === 'mermaid';
  const code = isMermaid
    ? (node.content ?? []).map((child) => child.text ?? '').join('')
    : (node.content?.[0]?.text ?? '');
  if (!code) {
    return null;
  }

  const highlight = isMermaid ? null : highlightCode(code, language);
  const languageItem = languages?.find((item) => item.code === language);
  const languageName = languageItem?.name ?? language ?? ' ';
  const Block = isMermaid ? 'div' : 'pre';

  return (
    <Block
      data-document-block={node.attrs?.id}
      className={[
        defaultClasses.codeBlock,
        blockBackgroundClass(node.attrs?.blockBackground),
      ].join(' ')}
    >
      <div className={defaultClasses.codeBlockHeader}>
        {<p>{languageName}</p>}
        <div
          className="flex cursor-pointer flex-row items-center gap-1"
          onClick={() => {
            navigator.clipboard.writeText(code).then(() => {
              setCopied(true);
            });
          }}
        >
          <Clipboard className="size-4" />
          <p>{copied ? 'Copied' : 'Copy code'}</p>
        </div>
      </div>
      {isMermaid ? (
        <MermaidBlock source={code}>
          <pre>
            <code>{code}</code>
          </pre>
        </MermaidBlock>
      ) : highlight && highlight.language && highlight.nodes?.length > 0 ? (
        <code
          className={
            highlight?.language ? `language-${highlight?.language}` : ''
          }
        >
          {highlight?.nodes.map((node, index) => (
            <span
              key={`${keyPrefix}-${index}`}
              className={node.classes.join(' ')}
            >
              {node.text}
            </span>
          ))}
        </code>
      ) : (
        <code>{code}</code>
      )}
    </Block>
  );
};
