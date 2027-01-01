// Modified in the Tsuzunowa fork.
export * from './accounts/account-logout';
export * from './accounts/account-password-change';
export * from './accounts/page-invitation-accept';
export * from './accounts/account-update';
export * from './accounts/workspace-creation-grant';
export * from './accounts/agent-key';
export * from './accounts/account-approval';
export * from './accounts/account-suspension';
export * from './accounts/account-verification';
export * from './accounts/connection-wake';
export * from './accounts/ip-restriction';
export * from './accounts/server-appearance';
export * from './accounts/server-browser-storage';
export * from './accounts/server-notice';
export * from './accounts/server-operators';
export * from './accounts/sign-in-provider';
export * from './accounts/server-storage';
export * from './auth/email-login';
export * from './auth/email-password-reset-complete';
export * from './auth/email-password-reset-init';
export * from './auth/email-register';
export * from './auth/email-verify';
export * from './auth/google-login';
export * from './auth/provider-login';
export * from './apps/browser-storage-clear';
export * from './apps/metadata-delete';
export * from './apps/metadata-update';
export * from './avatars/avatar-upload';
export * from './changes/kept-value-forget';
export * from './changes/undone-changes-clear';
export * from './chats/chat-create';
export * from './documents/document-restore';
export * from './documents/document-update';
export * from './files/file-create';
export * from './files/file-download';
export * from './messages/message-create';
export * from './nodes/node-collaborator-create';
export * from './nodes/node-collaborator-delete';
export * from './nodes/node-collaborator-update';
export * from './nodes/node-interaction-opened';
export * from './nodes/node-interaction-seen';
export * from './nodes/node-reaction-create';
export * from './nodes/node-reaction-delete';
export * from './nodes/board-card-reorder';
export * from './nodes/table-order-update';
export * from './nodes/database-ahead-fetch';
export * from './nodes/node-ahead-fetch';
export * from './nodes/file-ahead-fetch';
export * from './servers/server-create';
export * from './servers/server-delete';
export * from './spaces/space-admin-become';
export * from './spaces/space-downloads-set';
export * from './spaces/space-child-archive';
export * from './spaces/space-invitation';
export * from './users/invitee-search';
export * from './spaces/space-child-reorder';
export * from './workspaces/workspace-create';
export * from './workspaces/space-creation';
export * from './workspaces/workspace-browse-pin';
export * from './workspaces/workspace-delete';
export * from './workspaces/workspace-update';
export * from './users/user-role-update';
export * from './users/user-storage-update';
export * from './users/users-create';
export * from './files/temp-file-create';
export * from './apps/tab-create';
export * from './apps/tab-update';
export * from './servers/server-sync';
export * from './apps/tab-delete';
export * from './nodes/node-delete';
export * from './nodes/node-create';
export * from './nodes/node-duplicate';
export * from './nodes/node-duplicate-prepare';
export * from './nodes/node-update';
export * from './nodes/node-move';
export * from './nodes/field-change';
export * from './nodes/node-archive';
export * from './nodes/node-trash';
export * from './nodes/page-share';
export * from './nodes/record-field-set';
export * from './nodes/record-fields-set';
export * from './nodes/database-options-add';

export * from './groups';

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface MutationMap {}

export type MutationInput = MutationMap[keyof MutationMap]['input'];

export type MutationErrorData = {
  code: MutationErrorCode;
  message: string;
  /** Milliseconds the server asks to wait, with TooManyRequests. */
  retryAfter?: number;
};

export type SuccessMutationResult<T extends MutationInput> = {
  success: true;
  output: MutationMap[T['type']]['output'];
};

export type ErrorMutationResult = {
  success: false;
  error: MutationErrorData;
};

export type MutationResult<T extends MutationInput> =
  | SuccessMutationResult<T>
  | ErrorMutationResult;

export class MutationError extends Error {
  constructor(
    public code: MutationErrorCode,
    message: string,
    public retryAfter?: number
  ) {
    super(message);
  }
}

export enum MutationErrorCode {
  Unknown = 'unknown',
  ApiError = 'api_error',
  TooManyRequests = 'too_many_requests',
  /** The server answered that this person may not see it, or that it is gone. */
  SharedItemUnavailable = 'shared_item_unavailable',
  AccountNotFound = 'account_not_found',
  AccountLoginFailed = 'account_login_failed',
  AccountRegisterFailed = 'account_register_failed',
  EmailVerificationFailed = 'email_verification_failed',
  ServerNotFound = 'server_not_found',
  WorkspaceNotFound = 'workspace_not_found',
  WorkspaceReadonly = 'workspace_readonly',
  WorkspaceNotCreated = 'workspace_not_created',
  WorkspaceNotUpdated = 'workspace_not_updated',
  SpaceNotFound = 'space_not_found',
  SpaceUpdateForbidden = 'space_update_forbidden',
  SpaceUpdateFailed = 'space_update_failed',
  SpaceCreateForbidden = 'space_create_forbidden',
  SpaceCreateFailed = 'space_create_failed',
  ServerDeleteForbidden = 'server_delete_forbidden',
  ServerUrlInvalid = 'server_url_invalid',
  ServerInitFailed = 'server_init_failed',
  ServerNoticeChanged = 'server_notice_changed',
  ChannelNotFound = 'channel_not_found',
  ChannelUpdateForbidden = 'channel_update_forbidden',
  ChannelUpdateFailed = 'channel_update_failed',
  DatabaseNotFound = 'database_not_found',
  DatabaseUpdateForbidden = 'database_update_forbidden',
  DatabaseUpdateFailed = 'database_update_failed',
  RelationDatabaseNotFound = 'relation_database_not_found',
  FieldNotFound = 'field_not_found',
  FileInvalid = 'file_invalid',
  FieldCreateForbidden = 'field_create_forbidden',
  FieldCreateFailed = 'field_create_failed',
  FieldUpdateForbidden = 'field_update_forbidden',
  FieldUpdateFailed = 'field_update_failed',
  FieldDeleteForbidden = 'field_delete_forbidden',
  FieldDeleteFailed = 'field_delete_failed',
  FieldTypeInvalid = 'field_type_invalid',
  SelectOptionCreateForbidden = 'select_option_create_forbidden',
  SelectOptionCreateFailed = 'select_option_create_failed',
  SelectOptionNotFound = 'select_option_not_found',
  SelectOptionUpdateForbidden = 'select_option_update_forbidden',
  SelectOptionUpdateFailed = 'select_option_update_failed',
  SelectOptionDeleteForbidden = 'select_option_delete_forbidden',
  SelectOptionDeleteFailed = 'select_option_delete_failed',
  ViewNotFound = 'view_not_found',
  ViewCreateForbidden = 'view_create_forbidden',
  ViewCreateFailed = 'view_create_failed',
  ViewUpdateForbidden = 'view_update_forbidden',
  ViewUpdateFailed = 'view_update_failed',
  ViewDeleteForbidden = 'view_delete_forbidden',
  ViewDeleteFailed = 'view_delete_failed',
  RecordUpdateForbidden = 'record_update_forbidden',
  RecordUpdateFailed = 'record_update_failed',
  PageUpdateForbidden = 'page_update_forbidden',
  PageUpdateFailed = 'page_update_failed',
  NodeCollaboratorCreateForbidden = 'node_collaborator_create_forbidden',
  NodeCollaboratorCreateFailed = 'node_collaborator_create_failed',
  NodeCollaboratorDeleteForbidden = 'node_collaborator_delete_forbidden',
  NodeCollaboratorDeleteFailed = 'node_collaborator_delete_failed',
  NodeCollaboratorUpdateForbidden = 'node_collaborator_update_forbidden',
  NodeCollaboratorUpdateFailed = 'node_collaborator_update_failed',
  UserNotFound = 'user_not_found',
  NodeNotFound = 'node_not_found',
  DocumentInvalid = 'document_invalid',
  DocumentUpdateForbidden = 'document_update_forbidden',
  DocumentUpdateFailed = 'document_update_failed',
  RootNotFound = 'root_not_found',
  FileCreateForbidden = 'file_create_forbidden',
  FileCreateFailed = 'file_create_failed',
  FileNotFound = 'file_not_found',
  FileNotReady = 'file_not_ready',
  FileDeleteForbidden = 'file_delete_forbidden',
  FileDeleteFailed = 'file_delete_failed',
  FolderUpdateForbidden = 'folder_update_forbidden',
  StorageLimitExceeded = 'storage_limit_exceeded',
  FileTooLarge = 'file_too_large',
  FolderUpdateFailed = 'folder_update_failed',
  MessageCreateForbidden = 'message_create_forbidden',
  MessageCreateFailed = 'message_create_failed',
  MessageDeleteForbidden = 'message_delete_forbidden',
  MessageDeleteFailed = 'message_delete_failed',
  MessageNotFound = 'message_not_found',
  NodeReactionCreateForbidden = 'node_reaction_create_forbidden',
  DownloadFailed = 'download_failed',
}

export * from './nodes/canvas-update';
export * from './nodes/content-review';
export * from './workspaces/notion-migration';
export * from './workspaces/notion-page-transfer';
