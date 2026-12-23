export type CalloutAppearance = {
  attrs: {
    container: true;
    icon: string | null;
    blockBackground: string | null;
  };
  textColor: string | null;
  differences: string[];
};
export type NotionCalloutToken = {
  type: 'notionCallout';
  raw: string;
  body: string;
  icon?: string;
  color?: string;
  differences: string[];
};
export const calloutColors: string[];
export function safeCalloutLink(value: unknown): string | undefined;
export function calloutAppearance(
  icon: unknown,
  color: unknown
): CalloutAppearance;
export const notionCalloutMarkdown: {
  name: 'notionCallout';
  level: 'block';
  start(src: string): number | undefined;
  tokenizer(src: string): NotionCalloutToken | undefined;
};
