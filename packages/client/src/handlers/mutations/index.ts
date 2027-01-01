// Modified in the Tsuzunowa fork.
import { MutationHandler } from '@colanode/client/lib';
import { MutationMap } from '@colanode/client/mutations';
import { AppService } from '@colanode/client/services';

import { AccountApprovalMutationHandler } from './accounts/account-approval';
import { AccountLogoutMutationHandler } from './accounts/account-logout';
import { AccountPasswordChangeMutationHandler } from './accounts/account-password-change';
import { AccountSuspensionMutationHandler } from './accounts/account-suspension';
import { AccountUpdateMutationHandler } from './accounts/account-update';
import { AccountVerificationMutationHandler } from './accounts/account-verification';
import { AgentKeyMutationHandler } from './accounts/agent-key';
import { ConnectionWakeMutationHandler } from './accounts/connection-wake';
import {
  IpRestrictionChangeMutationHandler,
  IpRestrictionFinishMutationHandler,
} from './accounts/ip-restriction';
import {
  PageInvitationAcceptHandler,
  SpaceInvitationAcceptHandler,
} from './accounts/page-invitation-accept';
import { ServerAppearanceMutationHandler } from './accounts/server-appearance';
import { ServerBrowserStorageMutationHandler } from './accounts/server-browser-storage';
import { ServerNoticeMutationHandler } from './accounts/server-notice';
import {
  ServerOperatorChangeMutationHandler,
  ServerOperatorOpenedMutationHandler,
} from './accounts/server-operators';
import { ServerStorageMutationHandler } from './accounts/server-storage';
import {
  SignInProviderChangeMutationHandler,
  SignInProviderConfirmMutationHandler,
} from './accounts/sign-in-provider';
import { WorkspaceCreationGrantMutationHandler } from './accounts/workspace-creation-grant';
import { WorkspaceMoveMutationHandler } from './accounts/workspace-moves';
import {
  WorkspaceRequestDecisionMutationHandler,
  WorkspaceRequestMutationHandler,
} from './accounts/workspace-requests';
import { BrowserStorageClearMutationHandler } from './apps/browser-storage-clear';
import { MetadataDeleteMutationHandler } from './apps/metadata-delete';
import { MetadataUpdateMutationHandler } from './apps/metadata-update';
import { TabCreateMutationHandler } from './apps/tab-create';
import { TabDeleteMutationHandler } from './apps/tab-delete';
import { TabUpdateMutationHandler } from './apps/tab-update';
import { EmailLoginMutationHandler } from './auth/email-login';
import { EmailPasswordResetCompleteMutationHandler } from './auth/email-password-reset-complete';
import { EmailPasswordResetInitMutationHandler } from './auth/email-password-reset-init';
import { EmailRegisterMutationHandler } from './auth/email-register';
import { EmailVerifyMutationHandler } from './auth/email-verify';
import { GoogleLoginMutationHandler } from './auth/google-login';
import {
  ProviderLinkAskMutationHandler,
  ProviderLoginMutationHandler,
} from './auth/provider-login';
import { AvatarUploadMutationHandler } from './avatars/avatar-upload';
import { KeptValueForgetMutationHandler } from './changes/kept-value-forget';
import { UndoneChangesClearMutationHandler } from './changes/undone-changes-clear';
import { ChatCreateMutationHandler } from './chats/chat-create';
import { DocumentRestoreMutationHandler } from './documents/document-restore';
import { DocumentUpdateMutationHandler } from './documents/document-update';
import { FileCreateMutationHandler } from './files/file-create';
import { FileDownloadMutationHandler } from './files/file-download';
import { TempFileCreateMutationHandler } from './files/temp-file-create';
import { GroupManageMutationHandler } from './groups';
import { MessageCreateMutationHandler } from './messages/message-create';
import { BoardCardReorderMutationHandler } from './nodes/board-card-reorder';
import { CanvasUpdateMutationHandler } from './nodes/canvas-update';
import { ContentReviewMutationHandler } from './nodes/content-review';
import { DatabaseAheadFetchMutationHandler } from './nodes/database-ahead-fetch';
import { DatabaseOptionsAddMutationHandler } from './nodes/database-options-add';
import { FieldChangeMutationHandler } from './nodes/field-change';
import { FileAheadFetchMutationHandler } from './nodes/file-ahead-fetch';
import { NodeAheadFetchMutationHandler } from './nodes/node-ahead-fetch';
import { NodeArchiveMutationHandler } from './nodes/node-archive';
import { NodeCollaboratorCreateMutationHandler } from './nodes/node-collaborator-create';
import { NodeCollaboratorDeleteMutationHandler } from './nodes/node-collaborator-delete';
import { NodeCollaboratorUpdateMutationHandler } from './nodes/node-collaborator-update';
import { NodeCreateMutationHandler } from './nodes/node-create';
import { NodeDeleteMutationHandler } from './nodes/node-delete';
import { NodeDuplicateMutationHandler } from './nodes/node-duplicate';
import { NodeDuplicatePrepareMutationHandler } from './nodes/node-duplicate-prepare';
import { NodeInteractionOpenedMutationHandler } from './nodes/node-interaction-opened';
import { NodeInteractionSeenMutationHandler } from './nodes/node-interaction-seen';
import { NodeMoveMutationHandler } from './nodes/node-move';
import { NodeReactionCreateMutationHandler } from './nodes/node-reaction-create';
import { NodeReactionDeleteMutationHandler } from './nodes/node-reaction-delete';
import { NodeTrashMutationHandler } from './nodes/node-trash';
import { NodeUpdateMutationHandler } from './nodes/node-update';
import { PageShareMutationHandler } from './nodes/page-share';
import { RecordFieldSetMutationHandler } from './nodes/record-field-set';
import { RecordFieldsSetMutationHandler } from './nodes/record-fields-set';
import { TableOrderUpdateMutationHandler } from './nodes/table-order-update';
import { ServerCreateMutationHandler } from './servers/server-create';
import { ServerDeleteMutationHandler } from './servers/server-delete';
import { ServerSyncMutationHandler } from './servers/server-sync';
import { SpaceAdminBecomeHandler } from './spaces/space-admin-become';
import { SpaceChildArchiveMutationHandler } from './spaces/space-child-archive';
import { SpaceChildReorderMutationHandler } from './spaces/space-child-reorder';
import { SpaceDownloadsSetHandler } from './spaces/space-downloads-set';
import { SpaceInvitationHandler } from './spaces/space-invitation';
import { InviteeSearchMutationHandler } from './users/invitee-search';
import { UserRoleUpdateMutationHandler } from './users/user-role-update';
import { UserStorageUpdateMutationHandler } from './users/user-storage-update';
import { UsersCreateMutationHandler } from './users/users-create';
import { NotionMigrationHandler } from './workspaces/notion-migration';
import { NotionPageTransferHandler } from './workspaces/notion-page-transfer';
import { SpaceCreationMutationHandler } from './workspaces/space-creation';
import { BrowsePinMutationHandler } from './workspaces/workspace-browse-pin';
import { WorkspaceCreateMutationHandler } from './workspaces/workspace-create';
import { WorkspaceDeleteMutationHandler } from './workspaces/workspace-delete';
import { WorkspaceUpdateMutationHandler } from './workspaces/workspace-update';

export type MutationHandlerMap = {
  [K in keyof MutationMap]: MutationHandler<MutationMap[K]['input']>;
};

export const buildMutationHandlerMap = (
  app: AppService
): MutationHandlerMap => {
  return {
    'group.manage': new GroupManageMutationHandler(app),
    'email.login': new EmailLoginMutationHandler(app),
    'email.register': new EmailRegisterMutationHandler(app),
    'email.verify': new EmailVerifyMutationHandler(app),
    'google.login': new GoogleLoginMutationHandler(app),
    'provider.login': new ProviderLoginMutationHandler(app),
    'provider.link.ask': new ProviderLinkAskMutationHandler(app),
    'sign-in-provider.change': new SignInProviderChangeMutationHandler(app),
    'sign-in-provider.confirm': new SignInProviderConfirmMutationHandler(app),
    'node.delete': new NodeDeleteMutationHandler(app),
    'kept.value.forget': new KeptValueForgetMutationHandler(app),
    'undone.changes.clear': new UndoneChangesClearMutationHandler(app),
    'node.create': new NodeCreateMutationHandler(app),
    'node.duplicate': new NodeDuplicateMutationHandler(app),
    'node.duplicate.prepare': new NodeDuplicatePrepareMutationHandler(app),
    'node.update': new NodeUpdateMutationHandler(app),
    'node.move': new NodeMoveMutationHandler(app),
    'field.change': new FieldChangeMutationHandler(app),
    'node.archive': new NodeArchiveMutationHandler(app),
    'node.trash': new NodeTrashMutationHandler(app),
    'content.review': new ContentReviewMutationHandler(app),
    'notion.migration': new NotionMigrationHandler(app),
    'notion.page-transfer': new NotionPageTransferHandler(app),
    'page.share': new PageShareMutationHandler(app),
    'page.invitation.accept': new PageInvitationAcceptHandler(app),
    'space.admin.become': new SpaceAdminBecomeHandler(app),
    'space.downloads.set': new SpaceDownloadsSetHandler(app),
    'space.invitation': new SpaceInvitationHandler(app),
    'invitee.search': new InviteeSearchMutationHandler(app),
    'space.invitation.accept': new SpaceInvitationAcceptHandler(app),
    'canvas.update': new CanvasUpdateMutationHandler(app),
    'board.card.reorder': new BoardCardReorderMutationHandler(app),
    'table.order.update': new TableOrderUpdateMutationHandler(app),
    'database.ahead.fetch': new DatabaseAheadFetchMutationHandler(app),
    'node.ahead.fetch': new NodeAheadFetchMutationHandler(app),
    'file.ahead.fetch': new FileAheadFetchMutationHandler(app),
    'record.field.set': new RecordFieldSetMutationHandler(app),
    'record.fields.set': new RecordFieldsSetMutationHandler(app),
    'database.options.add': new DatabaseOptionsAddMutationHandler(app),
    'chat.create': new ChatCreateMutationHandler(app),
    'message.create': new MessageCreateMutationHandler(app),
    'node.collaborator.create': new NodeCollaboratorCreateMutationHandler(app),
    'node.collaborator.delete': new NodeCollaboratorDeleteMutationHandler(app),
    'node.collaborator.update': new NodeCollaboratorUpdateMutationHandler(app),
    'node.interaction.opened': new NodeInteractionOpenedMutationHandler(app),
    'node.interaction.seen': new NodeInteractionSeenMutationHandler(app),
    'node.reaction.create': new NodeReactionCreateMutationHandler(app),
    'node.reaction.delete': new NodeReactionDeleteMutationHandler(app),
    'server.create': new ServerCreateMutationHandler(app),
    'server.delete': new ServerDeleteMutationHandler(app),
    'server.sync': new ServerSyncMutationHandler(app),
    'user.role.update': new UserRoleUpdateMutationHandler(app),
    'users.create': new UsersCreateMutationHandler(app),
    'workspace.create': new WorkspaceCreateMutationHandler(app),
    'workspace.browse.pin': new BrowsePinMutationHandler(app),
    'workspace.update': new WorkspaceUpdateMutationHandler(app),
    'avatar.upload': new AvatarUploadMutationHandler(app),
    'account.logout': new AccountLogoutMutationHandler(app),
    'file.create': new FileCreateMutationHandler(app),
    'file.download': new FileDownloadMutationHandler(app),
    'space.child.archive': new SpaceChildArchiveMutationHandler(app),
    'space.child.reorder': new SpaceChildReorderMutationHandler(app),
    'account.update': new AccountUpdateMutationHandler(app),
    'account.password.change': new AccountPasswordChangeMutationHandler(app),
    'account.approval': new AccountApprovalMutationHandler(app),
    'workspace.request': new WorkspaceRequestMutationHandler(app),
    'workspace.move': new WorkspaceMoveMutationHandler(app),
    'workspace.request.decide': new WorkspaceRequestDecisionMutationHandler(
      app
    ),
    'account.suspension': new AccountSuspensionMutationHandler(app),
    'account.verification-settings.change':
      new AccountVerificationMutationHandler(app),
    'connection.wake': new ConnectionWakeMutationHandler(app),
    'ip-restriction.change': new IpRestrictionChangeMutationHandler(app),
    'ip-restriction.finish': new IpRestrictionFinishMutationHandler(app),
    'server.appearance.change': new ServerAppearanceMutationHandler(app),
    'server.browser-storage.change': new ServerBrowserStorageMutationHandler(
      app
    ),
    'server.notice.change': new ServerNoticeMutationHandler(app),
    'server-operator.change': new ServerOperatorChangeMutationHandler(app),
    'server-operator.opened': new ServerOperatorOpenedMutationHandler(app),
    'server.storage.change': new ServerStorageMutationHandler(app),
    'agent.key': new AgentKeyMutationHandler(app),
    'workspace.creation-grant': new WorkspaceCreationGrantMutationHandler(app),
    'workspace.space-creation.set': new SpaceCreationMutationHandler(app),
    'document.restore': new DocumentRestoreMutationHandler(app),
    'document.update': new DocumentUpdateMutationHandler(app),
    'metadata.update': new MetadataUpdateMutationHandler(app),
    'browser.storage.clear': new BrowserStorageClearMutationHandler(app),
    'metadata.delete': new MetadataDeleteMutationHandler(app),
    'email.password.reset.init': new EmailPasswordResetInitMutationHandler(app),
    'email.password.reset.complete':
      new EmailPasswordResetCompleteMutationHandler(app),
    'workspace.delete': new WorkspaceDeleteMutationHandler(app),
    'user.storage.update': new UserStorageUpdateMutationHandler(app),
    'temp.file.create': new TempFileCreateMutationHandler(app),
    'tab.create': new TabCreateMutationHandler(app),
    'tab.update': new TabUpdateMutationHandler(app),
    'tab.delete': new TabDeleteMutationHandler(app),
  };
};
