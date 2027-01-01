import { Migration } from 'kysely';

import { createAccountsTable } from './00001-create-accounts-table';
import { createDevicesTable } from './00002-create-devices-table';
import { createWorkspacesTable } from './00003-create-workspaces-table';
import { createUsersTable } from './00004-create-users-table';
import { createNodesTable } from './00005-create-nodes-table';
import { createNodeUpdatesTable } from './00006-create-node-updates-table';
import { createNodeReactionsTable } from './00007-create-node-reactions-table';
import { createNodeInteractionsTable } from './00008-create-node-interactions-table';
import { createNodeTombstonesTable } from './00009-create-node-tombstones-table';
import { createNodePathsTable } from './00010-create-node-paths-table';
import { createCollaborationsTable } from './00011-create-collaborations-table';
import { createDocumentsTable } from './00012-create-documents-table';
import { createDocumentUpdatesTable } from './00013-create-document-updates-table';
import { createUploadsTable } from './00014-create-uploads-table';
import { createNodePathsIndexes } from './00015-create-node-paths-indexes';
import { createUserAccountIdIndex } from './00016-create-user-account-id-index';
import { createVectorExtension } from './00017-create-vector-extension';
import { createNodeEmbeddingsTable } from './00018-create-node-embeddings-table';
import { createDocumentEmbeddingsTable } from './00019-create-document-embeddings-table';
import { alterDevicesPlatformColumn } from './00020-alter-devices-platform-column';
import { renameAccountAttributesColumn } from './00021-rename-account-attributes-column';
import { createCountersTable } from './00022-create-counters-table';
import { createWorkspaceUserCounterTriggers } from './00023-create-workspace-user-counter-triggers';
import { createWorkspaceNodeCounterTriggers } from './00024-create-workspace-node-counter-triggers';
import { createWorkspaceUploadCounterTriggers } from './00025-create-workspace-upload-counter-triggers';
import { createUserUploadCounterTriggers } from './00026-create-user-upload-counter-triggers';
import { removeNodeUpdateRevisionTrigger } from './00027-remove-node-update-revision-trigger';
import { removeDocumentUpdateRevisionTrigger } from './00028-remove-document-update-revision-trigger';
import { addWorkspaceStorageLimitColumns } from './00029-add-workspace-storage-limit-columns';
import { addWorkspaceIndexToUploads } from './00030-add-workspace-index-to-uploads';
import { addCreatedAtIndexToUploads } from './00031-add-created-at-index-to-uploads';
import { cleanupCounterTriggers } from './00032-cleanup-counter-triggers';
import { createPageSharesTable } from './00033-create-page-shares-table';
import { createPageInvitationsTable } from './00034-create-page-invitations-table';
import { createWorkspaceGroups } from './00035-create-workspace-groups';
import { createContentReviews } from './00036-create-content-reviews';
import { createBodySearchFunctions } from './00037-create-body-search-functions';
import { createBodySearchProjection } from './00038-create-body-search-projection';
import { createWorkspaceCreationAudit } from './00039-create-workspace-creation-audit';
import { addWorkspaceKind } from './00040-add-workspace-kind';
import { addWorkspaceSpaceCreationPolicy } from './00041-add-workspace-space-creation-policy';
import { createSpaceInvitations } from './00042-create-space-invitations';
import { createUsageHistory } from './00043-create-usage-history';
import { createDocumentHistory } from './00044-create-document-history';
import { createNotionMigrations } from './00045-create-notion-migrations';
import { coordinateNodePathWrites } from './00046-coordinate-node-path-writes';
import { createNodesParentIndex } from './00047-create-nodes-parent-index';
import { createAgentKeys } from './00048-create-agent-keys';
import { createAccountApprovalAudit } from './00049-create-account-approval-audit';
import { createAccountVerificationSettings } from './00050-create-account-verification-settings';
import { agentProvisioning } from './00051-agent-provisioning';
import { createNodesMetadataIndex } from './00052-create-nodes-metadata-index';
import { createNotionSync } from './00053-create-notion-sync';
import { alterDevicesVersionColumn } from './00054-alter-devices-version-column';
import { createServerAppearance } from './00055-create-server-appearance';
import { indexSourceBindings } from './00056-index-source-bindings';
import { indexRecordDatabaseMismatches } from './00057-index-record-database-mismatches';
import { createNotionPageTransfers } from './00058-create-notion-page-transfers';
import { pageShareFolderScope } from './00059-page-share-folder-scope';
import { createAccountSuspensions } from './00062-create-account-suspensions';
import { createAccessHistory } from './00063-create-access-history';
import { moveBetweenSpaces } from './00065-move-between-spaces';
import { addAccessHistoryReason } from './00070-add-access-history-reason';
import { createSpaceCreators } from './00075-create-space-creators';
import { addUploadStorageLocation } from './00080-add-upload-storage-location';
import { createStorageTransfers } from './00081-create-storage-transfers';
import { addMovedFileBytes } from './00082-add-moved-file-bytes';
import { createStorageChecks } from './00083-create-storage-checks';
import { createServerNotice } from './00084-create-server-notice';
import { createUsageMeasurements } from './00085-create-usage-measurements';
import { createServerBrowserStorage } from './00086-create-server-browser-storage';
import { createNodeArchives } from './00087-create-node-archives';
import { createRecordResults } from './00088-create-record-results';
import { createIpRestriction } from './00089-create-ip-restriction';
import { indexFormulas } from './00090-index-formulas';
import { createServerSetup } from './00091-create-server-setup';
import { keepContentReviews } from './00092-keep-content-reviews';
import { createSpaceDownloadLimits } from './00093-create-space-download-limits';
import { createServerOperatorVisits } from './00094-create-server-operator-visits';
import { holdSyncPositions } from './00095-hold-sync-positions';
import { createWorkspaceRequests } from './00097-create-workspace-requests';
import { createWorkspaceMoves } from './00098-create-workspace-moves';
import { createDeletedNodes } from './00100-create-deleted-nodes';
import { addUpdateReceivedAt } from './00101-add-update-received-at';
import { createSignInProvider } from './00102-create-sign-in-provider';
import { createServerInstance } from './00103-create-server-instance';
import { addShareEverything } from './00105-add-share-everything';
import { addPartialSyncConsent } from './00106-partial-sync-consent';
import { indexInteractionRecipient } from './00107-index-interaction-recipient';
import { createAccountCaseRepairs } from './00108-account-case-repairs';

export const databaseMigrations: Record<string, Migration> = {
  '00001_create_accounts_table': createAccountsTable,
  '00002_create_devices_table': createDevicesTable,
  '00003_create_workspaces_table': createWorkspacesTable,
  '00004_create_users_table': createUsersTable,
  '00005_create_nodes_table': createNodesTable,
  '00006_create_node_updates_table': createNodeUpdatesTable,
  '00007_create_node_reactions_table': createNodeReactionsTable,
  '00008_create_node_interactions_table': createNodeInteractionsTable,
  '00009_create_node_tombstones_table': createNodeTombstonesTable,
  '00010_create_node_paths_table': createNodePathsTable,
  '00011_create_collaborations_table': createCollaborationsTable,
  '00012_create_documents_table': createDocumentsTable,
  '00013_create_document_updates_table': createDocumentUpdatesTable,
  '00014_create_uploads_table': createUploadsTable,
  '00015_create_node_paths_indexes': createNodePathsIndexes,
  '00016_create_user_account_id_index': createUserAccountIdIndex,
  '00017_create_vector_extension': createVectorExtension,
  '00018_create_node_embeddings_table': createNodeEmbeddingsTable,
  '00019_create_document_embeddings_table': createDocumentEmbeddingsTable,
  '00020_alter_devices_platform_column': alterDevicesPlatformColumn,
  '00021_rename_account_attributes_column': renameAccountAttributesColumn,
  '00022_create_counters_table': createCountersTable,
  '00023_create_workspace_user_counter_triggers':
    createWorkspaceUserCounterTriggers,
  '00024_create_workspace_node_counter_triggers':
    createWorkspaceNodeCounterTriggers,
  '00025_create_workspace_upload_counter_triggers':
    createWorkspaceUploadCounterTriggers,
  '00026_create_user_upload_counter_triggers': createUserUploadCounterTriggers,
  '00027_remove_node_update_revision_trigger': removeNodeUpdateRevisionTrigger,
  '00028_remove_document_update_revision_trigger':
    removeDocumentUpdateRevisionTrigger,
  '00029_add_workspace_storage_limit_columns': addWorkspaceStorageLimitColumns,
  '00030_add_workspace_index_to_uploads': addWorkspaceIndexToUploads,
  '00031_add_created_at_index_to_uploads': addCreatedAtIndexToUploads,
  '00032_cleanup_counter_triggers': cleanupCounterTriggers,
  '00033_create_page_shares_table': createPageSharesTable,
  '00034_create_page_invitations_table': createPageInvitationsTable,
  '00035_create_workspace_groups': createWorkspaceGroups,
  '00036_create_content_reviews': createContentReviews,
  '00037_create_body_search_functions': createBodySearchFunctions,
  '00038_create_body_search_projection': createBodySearchProjection,
  '00039_create_workspace_creation_audit': createWorkspaceCreationAudit,
  '00040_add_workspace_kind': addWorkspaceKind,
  '00041_add_workspace_space_creation_policy': addWorkspaceSpaceCreationPolicy,
  '00042_create_space_invitations': createSpaceInvitations,
  '00043_create_usage_history': createUsageHistory,
  '00044_create_document_history': createDocumentHistory,
  '00045_create_notion_migrations': createNotionMigrations,
  '00046_coordinate_node_path_writes': coordinateNodePathWrites,
  '00047_create_nodes_parent_index': createNodesParentIndex,
  '00048_create_agent_keys': createAgentKeys,
  '00049_create_account_approval_audit': createAccountApprovalAudit,
  '00050_create_account_verification_settings':
    createAccountVerificationSettings,
  '00051_agent_provisioning': agentProvisioning,
  '00052_create_nodes_metadata_index': createNodesMetadataIndex,
  '00053_create_notion_sync': createNotionSync,
  '00054_alter_devices_version_column': alterDevicesVersionColumn,
  '00055_create_server_appearance': createServerAppearance,
  '00056_index_source_bindings': indexSourceBindings,
  '00057_index_record_database_mismatches': indexRecordDatabaseMismatches,
  '00058_create_notion_page_transfers': createNotionPageTransfers,
  '00059_page_share_folder_scope': pageShareFolderScope,
  '00062_create_account_suspensions': createAccountSuspensions,
  '00063_create_access_history': createAccessHistory,
  '00065_move_between_spaces': moveBetweenSpaces,
  '00070_add_access_history_reason': addAccessHistoryReason,
  '00075_create_space_creators': createSpaceCreators,
  '00080_add_upload_storage_location': addUploadStorageLocation,
  '00081_create_storage_transfers': createStorageTransfers,
  '00082_add_moved_file_bytes': addMovedFileBytes,
  '00083_create_storage_checks': createStorageChecks,
  '00084_create_server_notice': createServerNotice,
  '00085_create_usage_measurements': createUsageMeasurements,
  '00086_create_server_browser_storage': createServerBrowserStorage,
  '00087_create_node_archives': createNodeArchives,
  '00088_create_record_results': createRecordResults,
  '00089_create_ip_restriction': createIpRestriction,
  '00090_index_formulas': indexFormulas,
  '00091_create_server_setup': createServerSetup,
  '00092_keep_content_reviews': keepContentReviews,
  '00093_create_space_download_limits': createSpaceDownloadLimits,
  '00094_create_server_operator_visits': createServerOperatorVisits,
  '00095_hold_sync_positions': holdSyncPositions,
  '00097_create_workspace_requests': createWorkspaceRequests,
  '00098_create_workspace_moves': createWorkspaceMoves,
  '00100_create_deleted_nodes': createDeletedNodes,
  '00101_add_update_received_at': addUpdateReceivedAt,
  '00102_create_sign_in_provider': createSignInProvider,
  '00103_create_server_instance': createServerInstance,
  '00105_add_share_everything': addShareEverything,
  '00106_partial_sync_consent': addPartialSyncConsent,
  '00107_index_interaction_recipient': indexInteractionRecipient,
  '00108_account_case_repairs': createAccountCaseRepairs,
};
