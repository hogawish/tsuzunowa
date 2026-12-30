import { EmojiSkin } from '@colanode/client/types/emojis';

export type EmojiGetByUnifiedQueryInput = {
  type: 'emoji.get.by.unified';
  /** Code points in hexadecimal, joined by hyphens. */
  unified: string;
};

declare module '@colanode/client/queries' {
  interface QueryMap {
    'emoji.get.by.unified': {
      input: EmojiGetByUnifiedQueryInput;
      output: EmojiSkin | null;
    };
  }
}
