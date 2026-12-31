import { JSONContent } from '@tiptap/core';

export type MessageCreateMutationInput = {
  type: 'message.create';
  userId: string;
  parentId: string;
  content: JSONContent;
  referenceId?: string;
  /** The id it gets. Asking again with the same id makes no second message. */
  messageId?: string;
  /** The ids its attachments get, by the id of the temporary file. */
  fileIds?: Record<string, string>;
};

export type MessageCreateMutationOutput = {
  id: string;
};

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'message.create': {
      input: MessageCreateMutationInput;
      output: MessageCreateMutationOutput;
    };
  }
}
