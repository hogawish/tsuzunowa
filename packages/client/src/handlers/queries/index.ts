import { QueryHandler } from '@colanode/client/lib/types';
import { QueryMap } from '@colanode/client/queries';
import type {
  GroupListQueryInput,
  GroupTargetQueryInput,
  GroupAccessQueryInput,
  GroupSourcesQueryInput,
} from '@colanode/client/queries/groups';
import { AppService } from '@colanode/client/services/app-service';

import { AccessMonitorQueryHandler } from './accounts/access-monitor';
import { AccountApprovalsQueryHandler } from './accounts/account-approvals';
import { AccountSuspensionsQueryHandler } from './accounts/account-suspensions';
import { AccountUnsentChangesQueryHandler } from './accounts/account-unsent-changes';
import { AccountVerificationQueryHandler } from './accounts/account-verification';
import { AccountListQueryHandler } from './accounts/accounts-list';
import { AgentKeysQueryHandler } from './accounts/agent-keys';
import { CreationCapabilityQueryHandler } from './accounts/creation-capabilities';
import {
  IpRestrictionPreviewQueryHandler,
  IpRestrictionQueryHandler,
} from './accounts/ip-restriction';
import { ServerOperatorsQueryHandler } from './accounts/server-operators';
import {
  ServerStoragePreviewQueryHandler,
  ServerStorageQueryHandler,
} from './accounts/server-storage';
import {
  ServerMeasurementPointsQueryHandler,
  ServerReadingsRequestQueryHandler,
  ServerMeasurementsQueryHandler,
  ServerUsageQueryHandler,
  ServerUsageSeriesQueryHandler,
} from './accounts/server-usage';
import {
  OwnSignInProviderQueryHandler,
  SignInProviderPreviewQueryHandler,
  SignInProviderQueryHandler,
} from './accounts/sign-in-provider';
import { WorkspaceCreationGrantsQueryHandler } from './accounts/workspace-creation-grants';
import {
  OwnWorkspaceRequestsQueryHandler,
  WorkspaceRequestsQueryHandler,
} from './accounts/workspace-requests';
import { BrowserStorageUsageQueryHandler } from './apps/browser-storage-usage';
import { MetadataListQueryHandler } from './apps/metadata-list';
import { TabsListQueryHandler } from './apps/tabs-list';
import { AvatarGetQueryHandler } from './avatars/avatar-get';
import { KeptValuesListQueryHandler } from './changes/kept-values-list';
import { UndoneChangesListQueryHandler } from './changes/undone-changes-list';
import { BodySearchQueryHandler } from './documents/body-search';
import {
  ChangeHistoryBodyQueryHandler,
  ChangeHistoryQueryHandler,
} from './documents/change-history';
import { DocumentGetQueryHandler } from './documents/document-get';
import { DocumentOutboxGetQueryHandler } from './documents/document-outbox-get';
import {
  ConnectionQueryHandler,
  DocumentPresenceQueryHandler,
} from './documents/document-presence';
import { DocumentStateGetQueryHandler } from './documents/document-state-get';
import { DocumentUpdatesListQueryHandler } from './documents/document-update-list';
import { SourceSearchHandler } from './documents/source-search';
import { EmojiCategoryListQueryHandler } from './emojis/emoji-category-list';
import { EmojiGetQueryHandler } from './emojis/emoji-get';
import { EmojiGetBySkinIdQueryHandler } from './emojis/emoji-get-by-skin-id';
import { EmojiGetByUnifiedQueryHandler } from './emojis/emoji-get-by-unified';
import { EmojiListQueryHandler } from './emojis/emoji-list';
import { EmojiSearchQueryHandler } from './emojis/emoji-search';
import { EmojiSvgGetQueryHandler } from './emojis/emoji-svg-get';
import { DownloadListQueryHandler } from './files/download-list';
import { FileDownloadPermissionGetQueryHandler } from './files/file-download-permission-get';
import { FileDownloadRequestGetQueryHandler } from './files/file-download-request-get';
import { LocalFileGetQueryHandler } from './files/local-file-get';
import { TempFileListQueryHandler } from './files/temp-file-list';
import { UploadListQueryHandler } from './files/upload-list';
import { GroupQueryHandler } from './groups';
import { IconCategoryListQueryHandler } from './icons/icon-category-list';
import { IconListQueryHandler } from './icons/icon-list';
import { IconSearchQueryHandler } from './icons/icon-search';
import { IconSvgGetQueryHandler } from './icons/icon-svg-get';
import { RadarDataGetQueryHandler } from './interactions/radar-data-get';
import { NodeListQueryHandler } from './nodes/node-list';
import { NodeReactionsListQueryHandler } from './nodes/node-reaction-list';
import { NodeStatesGetQueryHandler } from './nodes/node-states-get';
import { PageSearchQueryHandler } from './nodes/page-search';
import { SharedPagesListQueryHandler } from './nodes/shared-pages-list';
import { MatchingRecordsQueryHandler } from './records/matching-records';
import { RankedRecordsQueryHandler } from './records/ranked-records';
import { RecordFieldValueCountQueryHandler } from './records/record-field-value-count';
import { RecordSearchQueryHandler } from './records/record-search';
import { RollupListQueryHandler } from './records/rollup-list';
import { RollupPendingQueryHandler } from './records/rollup-pending';
import { ServerListQueryHandler } from './servers/server-list';
import { UserListQueryHandler } from './users/user-list';
import { UserPreviousAccessQueryHandler } from './users/user-previous-access';
import { UserSearchQueryHandler } from './users/user-search';
import { SpaceAdminRecordsQueryHandler } from './workspaces/space-admin-records';
import { SpaceCreationQueryHandler } from './workspaces/space-creation';
import { SpaceDownloadsQueryHandler } from './workspaces/space-downloads';
import {
  WorkspaceBrowseQueryHandler,
  WorkspaceReadModeQueryHandler,
} from './workspaces/workspace-browse';
import { WorkspaceListQueryHandler } from './workspaces/workspace-list';
import { WorkspaceRootHeadersQueryHandler } from './workspaces/workspace-root-headers';

export type QueryHandlerMap = {
  [K in keyof QueryMap]: QueryHandler<QueryMap[K]['input']>;
};

export const buildQueryHandlerMap = (app: AppService): QueryHandlerMap => {
  return {
    'group.list': new GroupQueryHandler<GroupListQueryInput>(app),
    'group.target': new GroupQueryHandler<GroupTargetQueryInput>(app),
    'group.access': new GroupQueryHandler<GroupAccessQueryInput>(app),
    'group.sources': new GroupQueryHandler<GroupSourcesQueryInput>(app),
    'browser.storage.usage': new BrowserStorageUsageQueryHandler(app),
    'metadata.list': new MetadataListQueryHandler(app),
    'avatar.get': new AvatarGetQueryHandler(app),
    'account.list': new AccountListQueryHandler(app),
    'account.unsent.changes': new AccountUnsentChangesQueryHandler(app),
    'creation.capability': new CreationCapabilityQueryHandler(app),
    'access.monitor': new AccessMonitorQueryHandler(app),
    'space.admin.records': new SpaceAdminRecordsQueryHandler(app),
    'space.downloads': new SpaceDownloadsQueryHandler(app),
    'account.approvals': new AccountApprovalsQueryHandler(app),
    'workspace.requests.own': new OwnWorkspaceRequestsQueryHandler(app),
    'workspace.requests': new WorkspaceRequestsQueryHandler(app),
    'account.suspensions': new AccountSuspensionsQueryHandler(app),
    'user.previous-access': new UserPreviousAccessQueryHandler(app),
    'account.verification-settings': new AccountVerificationQueryHandler(app),
    'ip-restriction.get': new IpRestrictionQueryHandler(app),
    'server-operators.get': new ServerOperatorsQueryHandler(app),
    'sign-in-provider.get': new SignInProviderQueryHandler(app),
    'sign-in-provider.own': new OwnSignInProviderQueryHandler(app),
    'sign-in-provider.preview': new SignInProviderPreviewQueryHandler(app),
    'ip-restriction.preview': new IpRestrictionPreviewQueryHandler(app),
    'agent.keys': new AgentKeysQueryHandler(app),
    'server.storage': new ServerStorageQueryHandler(app),
    'server.storage.preview': new ServerStoragePreviewQueryHandler(app),
    'server.measurements': new ServerMeasurementsQueryHandler(app),
    'server.measurements.points': new ServerMeasurementPointsQueryHandler(app),
    'server.readings.request': new ServerReadingsRequestQueryHandler(app),
    'server.usage': new ServerUsageQueryHandler(app),
    'server.usage.series': new ServerUsageSeriesQueryHandler(app),
    'workspace.creation-grants': new WorkspaceCreationGrantsQueryHandler(app),
    'workspace.space-creation': new SpaceCreationQueryHandler(app),
    'node.reaction.list': new NodeReactionsListQueryHandler(app),
    'node.list': new NodeListQueryHandler(app),
    'node.states.get': new NodeStatesGetQueryHandler(app),
    'shared.pages.list': new SharedPagesListQueryHandler(app),
    'record.field.value.count': new RecordFieldValueCountQueryHandler(app),
    'page.search': new PageSearchQueryHandler(app),
    'user.search': new UserSearchQueryHandler(app),
    'workspace.list': new WorkspaceListQueryHandler(app),
    'workspace.root-headers': new WorkspaceRootHeadersQueryHandler(app),
    'workspace.browse': new WorkspaceBrowseQueryHandler(app),
    'workspace.read-mode': new WorkspaceReadModeQueryHandler(app),
    'user.list': new UserListQueryHandler(app),
    'emoji.list': new EmojiListQueryHandler(app),
    'emoji.get': new EmojiGetQueryHandler(app),
    'emoji.get.by.skin.id': new EmojiGetBySkinIdQueryHandler(app),
    'emoji.get.by.unified': new EmojiGetByUnifiedQueryHandler(app),
    'emoji.category.list': new EmojiCategoryListQueryHandler(app),
    'emoji.search': new EmojiSearchQueryHandler(app),
    'icon.list': new IconListQueryHandler(app),
    'icon.search': new IconSearchQueryHandler(app),
    'icon.category.list': new IconCategoryListQueryHandler(app),
    'radar.data.get': new RadarDataGetQueryHandler(app),
    'record.search': new RecordSearchQueryHandler(app),
    'record.matching.list': new MatchingRecordsQueryHandler(app),
    'record.ranked.list': new RankedRecordsQueryHandler(app),
    'record.rollup.list': new RollupListQueryHandler(app),
    'record.rollup.pending': new RollupPendingQueryHandler(app),
    'local.file.get': new LocalFileGetQueryHandler(app),
    'file.download.request.get': new FileDownloadRequestGetQueryHandler(app),
    'file.download.permission.get': new FileDownloadPermissionGetQueryHandler(
      app
    ),
    'document.get': new DocumentGetQueryHandler(app),
    'workspace.connection': new ConnectionQueryHandler(app),
    'document.presence': new DocumentPresenceQueryHandler(app),
    'body.search': new BodySearchQueryHandler(app),
    'source.search': new SourceSearchHandler(app),
    'change.history': new ChangeHistoryQueryHandler(app),
    'change.history.body': new ChangeHistoryBodyQueryHandler(app),
    'document.state.get': new DocumentStateGetQueryHandler(app),
    'document.outbox.get': new DocumentOutboxGetQueryHandler(app),
    'kept.values.list': new KeptValuesListQueryHandler(app),
    'undone.changes.list': new UndoneChangesListQueryHandler(app),
    'document.updates.list': new DocumentUpdatesListQueryHandler(app),
    'upload.list': new UploadListQueryHandler(app),
    'download.list': new DownloadListQueryHandler(app),
    'temp.file.list': new TempFileListQueryHandler(app),
    'icon.svg.get': new IconSvgGetQueryHandler(app),
    'emoji.svg.get': new EmojiSvgGetQueryHandler(app),
    'tabs.list': new TabsListQueryHandler(app),
    'server.list': new ServerListQueryHandler(app),
  };
};
