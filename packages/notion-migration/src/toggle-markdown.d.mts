import type { TokenizerExtension, Tokens } from 'marked';

export interface NotionToggleToken extends Tokens.Generic {
  type: 'notionToggle';
  raw: string;
  title: string;
  body: string;
  level: number | null;
}

export const notionToggleMarkdown: TokenizerExtension;
export function readNotionToggle(
  source: string
): Omit<NotionToggleToken, 'type'> | undefined;
