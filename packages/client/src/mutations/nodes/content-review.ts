import type {
  ContentReviewAction,
  ContentReviewResponse,
} from '@colanode/core';

export type ContentReviewMutationInput = {
  type: 'content.review';
  userId: string;
  nodeId: string;
  operation: ContentReviewAction | { action: 'list' };
};
declare module '@colanode/client/mutations' {
  interface MutationMap {
    'content.review': {
      input: ContentReviewMutationInput;
      output: ContentReviewResponse;
    };
  }
}
