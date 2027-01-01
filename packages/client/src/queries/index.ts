import { sha256 } from 'js-sha256';

export * from './accounts/account-list';
export * from './accounts/account-unsent-changes';
export * from './accounts/access-monitor';
export * from './accounts/account-approvals';
export * from './accounts/workspace-requests';
export * from './accounts/account-suspensions';
export * from './users/user-previous-access';
export * from './accounts/account-verification';
export * from './accounts/ip-restriction';
export * from './accounts/server-operators';
export * from './accounts/sign-in-provider';
export * from './accounts/agent-keys';
export * from './accounts/creation-capabilities';
export * from './accounts/server-storage';
export * from './accounts/server-usage';
export * from './accounts/workspace-creation-grants';
export * from './apps/browser-storage-usage';
export * from './apps/metadata-list';
export * from './changes/kept-values-list';
export * from './changes/undone-changes-list';
export * from './documents/document-get';
export * from './documents/body-search';
export * from './documents/source-search';
export * from './documents/change-history';
export * from './documents/document-presence';
export * from './documents/document-state-get';
export * from './documents/document-outbox-get';
export * from './documents/document-updates-list';
export * from './emojis/emoji-category-list';
export * from './emojis/emoji-get-by-skin-id';
export * from './emojis/emoji-get-by-unified';
export * from './emojis/emoji-get';
export * from './emojis/emoji-list';
export * from './emojis/emoji-search';
export * from './files/local-file-get';
export * from './files/file-download-request-get';
export * from './files/file-download-permission-get';
export * from './icons/icon-category-list';
export * from './icons/icon-list';
export * from './icons/icon-search';
export * from './interactions/radar-data-get';
export * from './nodes/node-reaction-list';
export * from './records/record-search';
export * from './users/user-list';
export * from './users/user-search';
export * from './workspaces/workspace-list';
export * from './workspaces/space-admin-records';
export * from './workspaces/space-downloads';
export * from './workspaces/space-creation';
export * from './workspaces/workspace-browse';
export * from './workspaces/workspace-root-headers';
export * from './avatars/avatar-get';
export * from './records/record-field-value-count';
export * from './records/rollup-list';
export * from './records/rollup-pending';
export * from './files/upload-list';
export * from './files/download-list';
export * from './files/temp-file-list';
export * from './icons/icon-svg-get';
export * from './emojis/emoji-svg-get';
export * from './apps/tabs-list';
export * from './servers/server-list';
export * from './nodes/node-list';
export * from './nodes/node-states-get';
export * from './nodes/page-search';
export * from './nodes/shared-pages-list';
export * from './groups';

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface QueryMap {}

export type QueryInput = QueryMap[keyof QueryMap]['input'];

export class QueryError extends Error {
  constructor(
    public code: QueryErrorCode,
    message: string
  ) {
    super(message);
  }
}

export enum QueryErrorCode {
  Unknown = 'unknown',
  AccountNotFound = 'account_not_found',
  WorkspaceNotFound = 'workspace_not_found',
  ApiError = 'api_error',
}

export const buildQueryKey = <T extends QueryInput>(input: T): string => {
  const inputJson = JSON.stringify(input);
  const hash = sha256(inputJson);
  return hash;
};

export * from './records/matching-records';
export * from './records/ranked-records';
