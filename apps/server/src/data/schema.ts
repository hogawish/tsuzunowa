import {
  ColumnType,
  Generated,
  GeneratedAlways,
  Insertable,
  JSONColumnType,
  Selectable,
  Updateable,
} from 'kysely';

import type {
  AccessAction,
  AccessActorType,
  AccessChangeKind,
  AccessState,
  AccessSubjectType,
  AccessTargetType,
  Block,
  BrowserStoragePolicy,
  ContentReviewStatus,
  IpRange,
  IpRestrictionAction,
  IpRestrictionState,
  ProviderChangeAction,
  SignInProviderSettings,
  SpaceDownloads,
  StoredResults,
  WorkspaceRequestState,
} from '@colanode/core';
import {
  NodeAttributes,
  NodeRole,
  NodeType,
  WorkspaceRole,
  WorkspaceKind,
  UserStatus,
  DocumentType,
  DocumentContent,
  UpdateMergeMetadata,
} from '@colanode/core';
import type { AccountVerificationType } from '@colanode/server/lib/config/account';
import type { ReviewSnapshot } from '@colanode/server/lib/content-review';
import {
  AccountAttributes,
  type SignInMethod,
} from '@colanode/server/types/accounts';

interface AccountTable {
  id: ColumnType<string, string, never>;
  name: ColumnType<string, string, string>;
  email: ColumnType<string, string, never>;
  avatar: ColumnType<string | null, string | null, string | null>;
  password: ColumnType<string | null, string | null, string | null>;
  attributes: JSONColumnType<
    AccountAttributes | null,
    string | null,
    string | null
  >;
  created_at: ColumnType<Date, Date, never>;
  updated_at: ColumnType<Date | null, Date | null, Date>;
  status: ColumnType<number, number, number>;
}

export type SelectAccount = Selectable<AccountTable>;
export type CreateAccount = Insertable<AccountTable>;
export type UpdateAccount = Updateable<AccountTable>;

interface DeviceTable {
  id: ColumnType<string, string, never>;
  account_id: ColumnType<string, string, never>;
  token_hash: ColumnType<string, string, string>;
  token_salt: ColumnType<string, string, string>;
  token_generated_at: ColumnType<Date, Date, Date>;
  previous_token_hash: ColumnType<string | null, string | null, string | null>;
  previous_token_salt: ColumnType<string | null, string | null, string | null>;
  type: ColumnType<number, number, number>;
  version: ColumnType<string, string, string>;
  platform: ColumnType<string | null, string | null, string | null>;
  ip: ColumnType<string | null, string | null, string | null>;
  created_at: ColumnType<Date, Date, never>;
  synced_at: ColumnType<Date | null, Date | null, Date>;
  /** How this session began. Null for sessions older than this column. */
  sign_in_method: ColumnType<
    SignInMethod | null,
    SignInMethod | null | undefined,
    never
  >;
  /** The connection to the provider that this session was confirmed with. */
  provider_connection_id: ColumnType<
    string | null,
    string | null | undefined,
    string
  >;
  provider_confirmed_at: ColumnType<Date | null, Date | null | undefined, Date>;
  expires_at: ColumnType<Date | null, Date | null | undefined, never>;
}

export type SelectDevice = Selectable<DeviceTable>;
export type CreateDevice = Insertable<DeviceTable>;
export type UpdateDevice = Updateable<DeviceTable>;

interface WorkspaceTable {
  agent_access_enabled: ColumnType<boolean, boolean | undefined, boolean>;
  id: ColumnType<string, string, never>;
  space_creation_admins_only: ColumnType<boolean, boolean | undefined, boolean>;
  /** With `space_creation_admins_only`: chosen people may create them too. */
  space_creation_selected: ColumnType<boolean, boolean | undefined, boolean>;
  kind: ColumnType<
    WorkspaceKind | null,
    WorkspaceKind | null | undefined,
    never
  >;
  name: ColumnType<string, string, string>;
  description: ColumnType<string | null, string | null, string | null>;
  avatar: ColumnType<string | null, string | null, string | null>;
  attrs: ColumnType<string | null, string | null, string | null>;
  created_at: ColumnType<Date, Date, never>;
  updated_at: ColumnType<Date | null, Date | null, Date>;
  created_by: ColumnType<string, string, never>;
  updated_by: ColumnType<string | null, string | null, string>;
  status: ColumnType<number, number, number>;
  max_file_size: ColumnType<string | null, string | null, string | null>;
}

export type SelectWorkspace = Selectable<WorkspaceTable>;
export type CreateWorkspace = Insertable<WorkspaceTable>;
export type UpdateWorkspace = Updateable<WorkspaceTable>;

interface UserTable {
  id: ColumnType<string, string, never>;
  workspace_id: ColumnType<string, string, never>;
  account_id: ColumnType<string, string, never>;
  revision: ColumnType<string, never, never>;
  email: ColumnType<string, string, string>;
  role: ColumnType<WorkspaceRole, WorkspaceRole, WorkspaceRole>;
  name: ColumnType<string, string, string>;
  avatar: ColumnType<string | null, string | null, string | null>;
  custom_name: ColumnType<string | null, string | null, string | null>;
  custom_avatar: ColumnType<string | null, string | null, string | null>;
  storage_limit: ColumnType<string, string, string>;
  max_file_size: ColumnType<string, string, string>;
  created_at: ColumnType<Date, Date, never>;
  created_by: ColumnType<string, string, never>;
  updated_at: ColumnType<Date | null, Date | null, Date>;
  updated_by: ColumnType<string | null, string | null, string>;
  status: ColumnType<UserStatus, UserStatus, UserStatus>;
}

export type SelectUser = Selectable<UserTable>;
export type CreateUser = Insertable<UserTable>;
export type UpdateUser = Updateable<UserTable>;

interface NodeTable {
  id: ColumnType<string, string, never>;
  type: ColumnType<NodeType, never, never>;
  parent_id: ColumnType<string | null, never, never>;
  root_id: ColumnType<string, string, string>;
  workspace_id: ColumnType<string, string, never>;
  revision: ColumnType<string, string, string>;
  attributes: JSONColumnType<NodeAttributes, string | null, string | null>;
  created_at: ColumnType<Date, Date, never>;
  created_by: ColumnType<string, string, never>;
  updated_at: ColumnType<Date | null, Date | null, Date>;
  updated_by: ColumnType<string | null, string | null, string>;
}

export type SelectNode = Selectable<NodeTable>;
export type CreateNode = Insertable<NodeTable>;
export type UpdateNode = Updateable<NodeTable>;

interface NodeUpdateTable {
  id: ColumnType<string, string, never>;
  node_id: ColumnType<string, string, never>;
  root_id: ColumnType<string, string, never>;
  workspace_id: ColumnType<string, string, never>;
  revision: ColumnType<string, never, never>;
  data: ColumnType<Uint8Array, Uint8Array, Uint8Array>;
  created_at: ColumnType<Date, Date, never>;
  received_at: ColumnType<Date | null, never, never>;
  created_by: ColumnType<string, string, never>;
  merged_updates: ColumnType<
    UpdateMergeMetadata[] | null,
    string | null,
    string | null
  >;
}

export type SelectNodeUpdate = Selectable<NodeUpdateTable>;
export type CreateNodeUpdate = Insertable<NodeUpdateTable>;
export type UpdateNodeUpdate = Updateable<NodeUpdateTable>;

interface NodeInteractionTable {
  node_id: ColumnType<string, string, never>;
  collaborator_id: ColumnType<string, string, never>;
  root_id: ColumnType<string, string, never>;
  workspace_id: ColumnType<string, string, never>;
  revision: ColumnType<string, never, never>;
  first_seen_at: ColumnType<Date | null, Date | null, Date | null>;
  last_seen_at: ColumnType<Date | null, Date | null, Date | null>;
  first_opened_at: ColumnType<Date | null, Date | null, Date | null>;
  last_opened_at: ColumnType<Date | null, Date | null, Date | null>;
}

export type SelectNodeInteraction = Selectable<NodeInteractionTable>;
export type CreateNodeInteraction = Insertable<NodeInteractionTable>;
export type UpdateNodeInteraction = Updateable<NodeInteractionTable>;

interface NodeReactionTable {
  node_id: ColumnType<string, string, never>;
  collaborator_id: ColumnType<string, string, never>;
  root_id: ColumnType<string, string, never>;
  workspace_id: ColumnType<string, string, never>;
  revision: ColumnType<string, never, never>;
  reaction: ColumnType<string, string, string>;
  created_at: ColumnType<Date, Date, Date>;
  deleted_at: ColumnType<Date | null, Date | null, Date | null>;
}

export type SelectNodeReaction = Selectable<NodeReactionTable>;
export type CreateNodeReaction = Insertable<NodeReactionTable>;
export type UpdateNodeReaction = Updateable<NodeReactionTable>;

interface NodeTombstoneTable {
  id: ColumnType<string, string, never>;
  root_id: ColumnType<string, string, never>;
  workspace_id: ColumnType<string, string, never>;
  revision: ColumnType<string, never, never>;
  node_revision: ColumnType<string | null, string | null, never>;
  deleted_at: ColumnType<Date, Date, Date>;
  deleted_by: ColumnType<string, string, never>;
}

export type SelectNodeTombstone = Selectable<NodeTombstoneTable>;
export type CreateNodeTombstone = Insertable<NodeTombstoneTable>;
export type UpdateNodeTombstone = Updateable<NodeTombstoneTable>;

/** A deletion that can be undone. See migration 00100. */
interface NodeDeletionTable {
  node_id: ColumnType<string, string, never>;
  workspace_id: ColumnType<string, string, never>;
  root_id: ColumnType<string, string, string>;
  parent_id: ColumnType<string | null, string | null, string | null>;
  ancestor_ids: ColumnType<string[], string[], string[]>;
  deleted_at: ColumnType<Date, Date | undefined, Date>;
  deleted_by: ColumnType<string, string, string>;
  block: ColumnType<Block | null, string | null | undefined, string | null>;
  collected_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  purging_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  restored_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  restored_by: ColumnType<
    string | null,
    string | null | undefined,
    string | null
  >;
}

export type SelectNodeDeletion = Selectable<NodeDeletionTable>;

type KeptRows<Row> = ColumnType<Row[] | null, string | null, string | null>;

interface DeletedNodeTable {
  id: ColumnType<string, string, never>;
  deletion_id: ColumnType<string, string, never>;
  workspace_id: ColumnType<string, string, never>;
  root_id: ColumnType<string, string, never>;
  parent_id: ColumnType<string | null, never, never>;
  revision: ColumnType<string, string, string>;
  attributes: JSONColumnType<NodeAttributes, string, string>;
  created_at: ColumnType<Date, Date, never>;
  created_by: ColumnType<string, string, never>;
  updated_at: ColumnType<Date | null, Date | null, Date | null>;
  updated_by: ColumnType<string | null, string | null, string | null>;
  page_shares: KeptRows<{ viewer_id: string; role: 'viewer' | 'editor' }>;
  group_grants: KeptRows<{ group_id: string; role: 'viewer' | 'editor' }>;
  content_reviews: KeptRows<{ id: string }>;
  download_limit: ColumnType<object | null, string | null, string | null>;
}

export type SelectDeletedNode = Selectable<DeletedNodeTable>;

interface NodeArchiveTable {
  node_id: ColumnType<string, string, never>;
  workspace_id: ColumnType<string, string, never>;
  revision: ColumnType<string, never, string>;
  archived_at: ColumnType<Date | null, Date | null, Date | null>;
  archived_by: ColumnType<string, string, string>;
}

interface RecordResultTable {
  record_id: ColumnType<string, string, never>;
  root_id: ColumnType<string, string, string>;
  workspace_id: ColumnType<string, string, never>;
  data: JSONColumnType<StoredResults, string, string>;
  revision: ColumnType<string, never, never>;
}

interface ResultProgressTable {
  root_id: ColumnType<string, string, never>;
  workspace_id: ColumnType<string, string, never>;
  node_revision: ColumnType<string, string, string>;
  tombstone_revision: ColumnType<string, string, string>;
  definitions: JSONColumnType<Record<string, string>, string, string>;
  revision: ColumnType<string, never, never>;
}

interface NodePathTable {
  ancestor_id: ColumnType<string, string, never>;
  descendant_id: ColumnType<string, string, never>;
  workspace_id: ColumnType<string, string, never>;
  level: ColumnType<number, number, number>;
}

export type SelectNodePath = Selectable<NodePathTable>;
export type CreateNodePath = Insertable<NodePathTable>;
export type UpdateNodePath = Updateable<NodePathTable>;

interface CollaborationTable {
  group_role: ColumnType<
    'viewer' | 'editor' | null,
    'viewer' | 'editor' | null | undefined,
    'viewer' | 'editor' | null
  >;
  node_id: ColumnType<string, string, never>;
  collaborator_id: ColumnType<string, string, never>;
  workspace_id: ColumnType<string, string, never>;
  revision: ColumnType<string, never, never>;
  role: ColumnType<NodeRole, NodeRole, NodeRole>;
  created_at: ColumnType<Date, Date, never>;
  created_by: ColumnType<string, string, never>;
  updated_at: ColumnType<Date | null, Date | null, Date | null>;
  updated_by: ColumnType<string | null, string | null, string | null>;
  deleted_at: ColumnType<Date | null, Date | null, Date | null>;
  deleted_by: ColumnType<string | null, string | null, string | null>;
}

export type SelectCollaboration = Selectable<CollaborationTable>;
export type CreateCollaboration = Insertable<CollaborationTable>;
export type UpdateCollaboration = Updateable<CollaborationTable>;

interface DocumentTable {
  id: ColumnType<string, string, never>;
  type: ColumnType<DocumentType, never, never>;
  workspace_id: ColumnType<string, string, never>;
  revision: ColumnType<string, string, string>;
  content: JSONColumnType<DocumentContent, string, string>;
  created_at: ColumnType<Date, Date, never>;
  created_by: ColumnType<string, string, never>;
  updated_at: ColumnType<Date | null, Date | null, Date>;
  updated_by: ColumnType<string | null, string | null, string>;
}

export type SelectDocument = Selectable<DocumentTable>;
export type CreateDocument = Insertable<DocumentTable>;
export type UpdateDocument = Updateable<DocumentTable>;

interface DocumentHistoryTable {
  document_id: string;
  revision: string;
  captured_at: Date;
  content: JSONColumnType<DocumentContent, string, string>;
}

interface DocumentUpdateTable {
  id: ColumnType<string, string, never>;
  document_id: ColumnType<string, string, never>;
  root_id: ColumnType<string, string, never>;
  workspace_id: ColumnType<string, string, never>;
  revision: ColumnType<string, never, never>;
  data: ColumnType<Uint8Array, Uint8Array, Uint8Array>;
  created_at: ColumnType<Date, Date, never>;
  received_at: ColumnType<Date | null, never, never>;
  created_by: ColumnType<string, string, never>;
  merged_updates: ColumnType<
    UpdateMergeMetadata[] | null,
    string | null,
    string | null
  >;
}

export type SelectDocumentUpdate = Selectable<DocumentUpdateTable>;
export type CreateDocumentUpdate = Insertable<DocumentUpdateTable>;
export type UpdateDocumentUpdate = Updateable<DocumentUpdateTable>;

interface UploadTable {
  file_id: ColumnType<string, string, never>;
  upload_id: ColumnType<string, string, string>;
  workspace_id: ColumnType<string, string, never>;
  root_id: ColumnType<string, string, never>;
  mime_type: ColumnType<string, string, string>;
  size: ColumnType<number, number, number>;
  path: ColumnType<string, string, string>;
  version_id: ColumnType<string, string, string>;
  created_at: ColumnType<Date, Date, Date>;
  created_by: ColumnType<string, string, string>;
  uploaded_at: ColumnType<Date | null, Date | null, Date | null>;
  storage_id: ColumnType<string, string | undefined, string>;
  object_key: ColumnType<string | null, string | null, string | null>;
  encryption_format: ColumnType<string | null, string | null, string | null>;
  encryption_key_id: ColumnType<string | null, string | null, string | null>;
  encrypted_file_key: ColumnType<Buffer | null, Buffer | null, Buffer | null>;
  stored_size: ColumnType<string | null, string | null, string | null>;
  storage_decided_at: ColumnType<Date | null, Date | null, Date | null>;
}

export type SelectUpload = Selectable<UploadTable>;
export type CreateUpload = Insertable<UploadTable>;
export type UpdateUpload = Updateable<UploadTable>;

interface NodeEmbeddingTable {
  node_id: ColumnType<string, string, never>;
  chunk: ColumnType<number, number, number>;
  revision: ColumnType<string, string, string>;
  workspace_id: ColumnType<string, string, never>;
  text: ColumnType<string, string, string>;
  summary: ColumnType<string | null, string | null, string | null>;
  embedding_vector: ColumnType<number[], number[], number[]>;
  search_vector: ColumnType<never, never, never>;
  created_at: ColumnType<Date, Date, never>;
  updated_at: ColumnType<Date | null, Date | null, Date | null>;
}

export type SelectNodeEmbedding = Selectable<NodeEmbeddingTable>;
export type CreateNodeEmbedding = Insertable<NodeEmbeddingTable>;
export type UpdateNodeEmbedding = Updateable<NodeEmbeddingTable>;

interface DocumentEmbeddingTable {
  document_id: ColumnType<string, string, never>;
  chunk: ColumnType<number, number, number>;
  revision: ColumnType<string, string, string>;
  workspace_id: ColumnType<string, string, never>;
  text: ColumnType<string, string, string>;
  summary: ColumnType<string | null, string | null, string | null>;
  embedding_vector: ColumnType<number[], number[], number[]>;
  search_vector: ColumnType<never, never, never>;
  created_at: ColumnType<Date, Date, never>;
  updated_at: ColumnType<Date | null, Date | null, Date | null>;
}

export type SelectDocumentEmbedding = Selectable<DocumentEmbeddingTable>;
export type CreateDocumentEmbedding = Insertable<DocumentEmbeddingTable>;
export type UpdateDocumentEmbedding = Updateable<DocumentEmbeddingTable>;

interface CounterTable {
  key: ColumnType<string, string, never>;
  value: ColumnType<string, string, string>;
  created_at: ColumnType<Date, Date, never>;
  updated_at: ColumnType<Date | null, Date | null, Date | null>;
}

interface PageShareTable {
  include_folder_descendants: ColumnType<boolean, boolean | undefined, boolean>;
  include_everything: ColumnType<boolean, boolean | undefined, boolean>;
  partial_sync_root_id: ColumnType<
    string | null,
    string | null | undefined,
    string | null
  >;
  page_id: ColumnType<string, string, never>;
  viewer_id: ColumnType<string, string, never>;
  role: ColumnType<
    'viewer' | 'editor',
    'viewer' | 'editor' | undefined,
    'viewer' | 'editor'
  >;
}

interface GroupPartialSyncConsentTable {
  group_id: string;
  page_id: string;
  root_id: string;
}

interface PageInvitationTable {
  page_id: ColumnType<string, string, never>;
  email: ColumnType<string, string, never>;
  token_hash: ColumnType<string, string, string>;
  role: ColumnType<
    'viewer' | 'editor',
    'viewer' | 'editor',
    'viewer' | 'editor'
  >;
  inviter_id: ColumnType<string, string, string>;
  expires_at: ColumnType<Date, Date, Date>;
}

interface SpaceInvitationTable extends Omit<PageInvitationTable, 'page_id'> {
  space_id: ColumnType<string, string, never>;
}

interface WorkspaceGroupTable {
  id: string;
  workspace_id: string;
  name: string;
  description: string;
  created_by: string;
  created_at: ColumnType<Date, Date | undefined, never>;
  updated_by: string;
  updated_at: ColumnType<Date, Date | undefined, Date>;
}
interface WorkspaceGroupMemberTable {
  workspace_id: string;
  group_id: string;
  user_id: string;
  created_by: string;
  created_at: ColumnType<Date, Date | undefined, never>;
}
interface WorkspaceGroupGrantTable {
  include_folder_descendants: ColumnType<boolean, boolean | undefined, boolean>;
  include_everything: ColumnType<boolean, boolean | undefined, boolean>;
  workspace_id: string;
  group_id: string;
  target_id: string;
  role: 'viewer' | 'editor';
  created_by: string;
  created_at: ColumnType<Date, Date | undefined, never>;
}
interface ContentReviewTable {
  id: string;
  workspace_id: string;
  node_id: string;
  target_space_id: string;
  version: number;
  status: ContentReviewStatus;
  snapshot: JSONColumnType<ReviewSnapshot>;
  submitted_by: string;
  submitted_at: Date;
  decided_by: string | null;
  decided_at: Date | null;
  comment: string;
  published_node_id: string | null;
  // Set by a trigger on `nodes`. See migration 00092.
  source_deleted_at: ColumnType<Date | null, never, never>;
  target_deleted_at: ColumnType<Date | null, never, never>;
}

interface PageShareScopePreviewTable {
  token_hash: string;
  workspace_id: string;
  actor_id: string;
  page_id: string;
  subject_type: 'viewer' | 'group';
  subject_id: string;
  snapshot_hash: string;
  expires_at: Date;
}

interface WorkspaceCreationAuditTable {
  sequence: GeneratedAlways<string>;
  target_account_id: ColumnType<string, string, never>;
  allowed: ColumnType<boolean, boolean, never>;
  changed_by: ColumnType<string, string, never>;
  changed_at: ColumnType<Date, never, never>;
}

/** One row for each request. It is kept as the record of what was decided. */
interface WorkspaceRequestTable {
  sequence: GeneratedAlways<string>;
  id: ColumnType<string, string, never>;
  account_id: ColumnType<string, string, never>;
  name: ColumnType<string, string, never>;
  purpose: ColumnType<string, string, never>;
  /** The workspace on a device. Null for a new, empty one. */
  source_id: ColumnType<string | null, string | null, never>;
  item_count: ColumnType<string, number, never>;
  file_count: ColumnType<string, number, never>;
  file_bytes: ColumnType<string, number, never>;
  allowed_items: ColumnType<string | null, never, number>;
  allowed_bytes: ColumnType<string | null, never, number>;
  /** An approval that was not used in time is told by `expires_at`. */
  state: Exclude<WorkspaceRequestState, 'expired'>;
  reason: ColumnType<string | null, never, string>;
  created_at: ColumnType<Date, Date, never>;
  /** Who approved or returned it. */
  decided_by: ColumnType<string | null, never, string>;
  decided_at: ColumnType<Date | null, never, Date>;
  /** Who withdrew it or took the approval back. */
  ended_by: ColumnType<string | null, never, string>;
  ended_at: ColumnType<Date | null, never, Date>;
  expires_at: ColumnType<Date | null, never, Date>;
  workspace_id: ColumnType<string | null, never, string | null>;
}

/** A workspace that came from a device. Hidden until `opened_at` is set. */
interface WorkspaceMoveTable {
  workspace_id: ColumnType<string, string, never>;
  account_id: ColumnType<string, string, never>;
  /** The number of the move on the device. */
  move_id: ColumnType<string, string, never>;
  source_id: ColumnType<string, string, never>;
  request_id: ColumnType<string | null, string | null, never>;
  /** Null when nobody had to approve it. */
  allowed_items: ColumnType<string | null, string | null, never>;
  allowed_bytes: ColumnType<string | null, string | null, never>;
  started_at: ColumnType<Date, Date, never>;
  opened_at: ColumnType<Date | null, never, Date>;
}

interface ServerOperatorTable {
  account_id: ColumnType<string, string, never>;
  added_by: ColumnType<string | null, string | null | undefined, never>;
  added_at: ColumnType<Date, never, never>;
}

interface ServerOperatorVisitTable {
  account_id: ColumnType<string, string, never>;
  opened_at: ColumnType<Date, Date, Date>;
}

interface ServerSetupTable {
  id: ColumnType<number, never, never>;
  state: ColumnType<'new' | 'waiting' | 'done', never, 'waiting' | 'done'>;
  token_hash: ColumnType<string | null, never, string | null>;
  completed_at: ColumnType<Date | null, never, Date>;
}

interface WorkspaceSpaceCreatorTable {
  user_id: ColumnType<string, string, never>;
  workspace_id: ColumnType<string, string, never>;
  added_by: ColumnType<string, string, never>;
  added_at: ColumnType<Date, never, never>;
}

/** A space without a row lets everyone who can see a file download it. */
interface SpaceDownloadLimitTable {
  space_id: ColumnType<string, string, never>;
  workspace_id: ColumnType<string, string, never>;
  downloads: ColumnType<
    Exclude<SpaceDownloads, 'everyone'>,
    Exclude<SpaceDownloads, 'everyone'>,
    Exclude<SpaceDownloads, 'everyone'>
  >;
  updated_by: ColumnType<string, string, string>;
  updated_at: ColumnType<Date, Date | undefined, Date>;
}

/** Written by triggers only. Rows are never updated. */
interface AccessHistoryTable {
  sequence: GeneratedAlways<string>;
  occurred_at: GeneratedAlways<Date>;
  workspace_id: ColumnType<string | null, string | null, never>;
  actor_type: ColumnType<AccessActorType, AccessActorType, never>;
  actor_account_id: ColumnType<string | null, string | null, never>;
  actor_key_id: ColumnType<string | null, string | null, never>;
  actor_source: ColumnType<string | null, string | null, never>;
  kind: ColumnType<AccessChangeKind, AccessChangeKind, never>;
  action: ColumnType<AccessAction, AccessAction, never>;
  subject_type: ColumnType<
    AccessSubjectType | null,
    AccessSubjectType | null,
    never
  >;
  subject_id: ColumnType<string | null, string | null, never>;
  subject_account_id: ColumnType<string | null, string | null, never>;
  target_type: ColumnType<AccessTargetType, AccessTargetType, never>;
  target_id: ColumnType<string | null, string | null, never>;
  before: ColumnType<AccessState | null, string | null, never>;
  after: ColumnType<AccessState | null, string | null, never>;
  /** Only the space's administrators and workspace owners may read it. */
  reason: ColumnType<string | null, never, never>;
}

interface UsageScope {
  bucket: Date;
  workspace_id: string;
  space_id: string;
}

interface UsageTrafficTable extends UsageScope {
  minutes: 1 | 5 | 60 | 1440;
  rx_bytes: string;
  tx_bytes: string;
}

interface UsageCapacityTable extends UsageScope {
  minutes: 60 | 1440;
  sampled_at: Date;
  nodes: string;
  records: string;
  node_bytes: string;
  document_bytes: string;
  files: string;
  file_bytes: string;
  moved_file_bytes: string;
  history_bytes: string;
}

interface UsageReadingTable {
  at: Date;
  started_at: Date;
  seconds: number | null;
  measured: Record<string, number | null | 'restart'>;
}

interface UsageMeasurementTable {
  minutes: 60 | 1440;
  bucket: Date;
  measure: string;
  average: number;
  weight: number;
  peak: number;
  peak_at: Date;
}

export type AccountCaseMembership = {
  userId: string;
  workspaceId: string;
  originalEmail: string;
  role: WorkspaceRole;
  status: UserStatus;
  action: 'move' | 'retire';
  revisionAfter: string;
};

export interface DatabaseSchema {
  account_case_repairs: {
    source_id: string;
    target_id: string;
    source_email: string;
    target_email: string;
    retired_email: string;
    applied_at: ColumnType<Date, Date | undefined, never>;
    memberships: JSONColumnType<AccountCaseMembership[], string, never>;
    source_member_ids: JSONColumnType<string[], string, never>;
    undone_at: ColumnType<Date | null, Date | null | undefined, Date>;
  };
  access_history: AccessHistoryTable;
  access_history_state: {
    key: 'started' | 'operators';
    value: ColumnType<unknown, string, string>;
  };
  notion_page_links: {
    id: string;
    workspace_id: string;
    page_id: string;
    actor_id: string;
    connection_id: string;
    secret_version: string;
    source_id: string;
    source_workspace: string;
    version: ColumnType<number, number | undefined, number>;
    baseline: JSONColumnType<{
      local: string;
      notion: string;
      kind?: 'observed';
      at?: string;
    } | null>;
  };
  notion_page_reviews: {
    id: string;
    link_id: string;
    actor_id: string;
    kind: string;
    data: JSONColumnType<
      import('@colanode/server/lib/notion-page-transfer').PageReview
    >;
    expires_at: Date;
  };
  notion_page_approvals: {
    id: string;
    link_id: string;
    actor_id: string;
    version: number;
    secret: string | null;
    identity: JSONColumnType<{
      bot_id: string | null;
      external_workspace_id: string | null;
      credential_key?: string | null;
    }>;
    account: JSONColumnType<
      import('@colanode/server/types/api').AccountContext
    >;
    expires_at: Date;
  };
  notion_page_operations: {
    id: string;
    link_id: string;
    actor_id: string;
    preview_id: string;
    status: string;
    data: JSONColumnType<
      import('@colanode/server/lib/notion-page-transfer').PageIntent
    >;
    generation: ColumnType<number, number | undefined, number>;
    lease_until: Date | null;
    next_at: ColumnType<Date, Date | undefined, Date>;
    created_at: ColumnType<Date, Date | undefined, never>;
  };
  notion_page_source_leases: {
    source_id: string;
    operation_id: string;
    generation: number;
    expires_at: Date;
  };
  storage_settings: {
    id: ColumnType<number, number | undefined, never>;
    enabled: boolean;
    enabled_at: Date | null;
    rules: JSONColumnType<unknown[], string, string>;
    version: number;
    updated_by: string | null;
    updated_at: Date | null;
  };
  storage_checks: {
    storage_id: string;
    task: 'check' | 'repair' | null;
    run_id: string;
    alive_at: Date;
    objects: Generated<number>;
    started_at: Date;
    finished_at: Date | null;
    last_error: string | null;
    link_id: string | null;
    number: string | null;
    started: string | null;
    other_server: Generated<boolean>;
    foreign_files: Generated<boolean>;
    report: unknown;
  };
  storage_check_files: {
    storage_id: string;
    file_id: string;
    kind: 'lost' | 'found';
    object_key: string;
  };
  storage_links: {
    storage_id: string;
    link_id: string;
    number: string;
    token: string;
    writer: string;
    next_token: string | null;
    stop_reason: string | null;
    stopped_at: Date | null;
    checked_at: Date;
    created_at: ColumnType<Date, Date | undefined, never>;
  };
  storage_transfers: {
    id: string;
    file_id: string;
    upload_id: string;
    version_id: string;
    workspace_id: string;
    from_storage_id: string;
    to_storage_id: string;
    object_key: string;
    status: ColumnType<
      'pending' | 'copied' | 'done' | 'cancelled' | 'failed',
      'pending' | undefined,
      'pending' | 'copied' | 'done' | 'cancelled' | 'failed'
    >;
    size: string;
    sha256: string | null;
    attempts: ColumnType<number, number | undefined, number>;
    next_at: ColumnType<Date, Date | undefined, Date>;
    lease_id: string | null;
    lease_until: Date | null;
    last_error: string | null;
    created_at: ColumnType<Date, Date | undefined, never>;
    finished_at: Date | null;
  };
  storage_deletions: {
    id: GeneratedAlways<string>;
    storage_id: string;
    object_key: string;
    file_id: string;
    version_id: string;
    workspace_id: string;
    reason: 'moved' | 'file_deleted' | 'move_cancelled';
    delete_after: Date;
    attempts: ColumnType<number, number | undefined, number>;
    next_at: ColumnType<Date, Date | undefined, Date>;
    last_error: string | null;
    created_at: ColumnType<Date, Date | undefined, never>;
    deleted_at: Date | null;
  };
  server_appearance: {
    id: number;
    theme: 'classic' | 'tsuzunowa';
    version: number;
  };
  server_browser_storage: {
    id: number;
    policy: JSONColumnType<BrowserStoragePolicy, string, string>;
    version: number;
  };
  sign_in_provider: {
    id: ColumnType<number, never, never>;
    version: ColumnType<number, never, number>;
    active: JSONColumnType<
      SignInProviderSettings | null,
      string | null,
      string | null
    >;
    /** Changes whenever earlier sign-ins no longer say enough. */
    connection_id: string | null;
    secret: string | null;
    secret_set_at: Date | null;
    draft: JSONColumnType<
      SignInProviderSettings | null,
      string | null,
      string | null
    >;
    draft_secret: string | null;
    draft_version: ColumnType<number, never, number>;
  };
  account_identities: {
    account_id: string;
    issuer: string;
    subject: string;
    /** The number other parts of the provider know this person by. */
    stable_id: string;
    linked_at: Date;
    linked_by: string | null;
    last_sign_in_at: Date;
    last_connection_id: string;
  };
  account_link_requests: {
    id: string;
    issuer: string;
    subject: string;
    stable_id: string;
    name: string | null;
    email: string;
    /** Whether the settings rely on addresses like this one. */
    email_trusted: boolean;
    connection_id: string;
    requested_at: Date;
  };
  operator_sign_in_links: {
    account_id: string;
    token_hash: string;
    created_at: Date;
    expires_at: Date;
  };
  sign_in_provider_audit: {
    sequence: GeneratedAlways<number>;
    action: ProviderChangeAction;
    actor_account_id: string | null;
    subject_account_id: string | null;
    fields: JSONColumnType<string[], string, never>;
    changed_at: Generated<Date>;
  };
  ip_restriction_settings: {
    id: number;
    version: number;
    enabled: boolean;
    ranges: JSONColumnType<IpRange[], string, string>;
    /** With `confirm_by`: what applies again unless somebody confirms. */
    previous: ColumnType<
      IpRestrictionState | null,
      string | null,
      string | null
    >;
    confirm_by: Date | null;
    suspended: Generated<boolean>;
  };
  ip_restriction_settings_audit: {
    sequence: Generated<number>;
    action: IpRestrictionAction;
    actor_account_id: string | null;
    previous: JSONColumnType<IpRestrictionState, string, string>;
    next: JSONColumnType<IpRestrictionState, string, string>;
    changed_at: Generated<Date>;
  };
  /** Which server this is. See migration 00103. */
  server_instance: {
    id: number;
    instance_id: string;
  };
  server_notice: {
    id: number;
    message: string;
    tone: 'info' | 'warning';
    version: number;
  };
  account_verification_settings: {
    id: number;
    mode: AccountVerificationType | null;
    version: number;
  };
  account_verification_settings_audit: {
    version: number;
    previous_mode: AccountVerificationType;
    new_mode: AccountVerificationType;
    actor_account_id: string;
    changed_at: Date;
  };
  account_approval_audit: {
    sequence: GeneratedAlways<string>;
    target_account_id: string;
    approved_by: string;
    approved_at: Date;
  };
  account_suspensions: {
    sequence: GeneratedAlways<string>;
    account_id: string;
    previous_status: number;
    /** Null when the suspension was applied from the server's command line. */
    suspended_by: string | null;
    suspended_at: Date;
    resumed_by: string | null;
    resumed_at: Date | null;
  };
  agent_keys: {
    id: string;
    account_id: string;
    workspace_id: string;
    name: string;
    secret_hash: string | null;
    claimed_at: Date | null;
    scopes: JSONColumnType<Record<string, 'read' | 'write'>>;
    allow_workspace_creation: Generated<boolean>;
    allow_space_creation: Generated<boolean>;
    primary_scope_revoked_at: Date | null;
    membership_version: Generated<number>;
    created_workspace_scopes: ColumnType<
      Record<string, Record<string, 'read' | 'write'>>,
      string | undefined,
      string
    >;
    created_at: Date;
    expires_at: Date;
    revoked_at: Date | null;
    last_used_at: Date | null;
    last_used_ip: Generated<string | null>;
  };
  agent_membership_delegations: {
    account_id: string;
    workspace_id: string;
    enabled: boolean;
    grant_id: string;
    membership_version: number;
    managed_space_ids: Generated<string[]>;
    changed_by: string;
    changed_at: Date;
  };
  agent_management_keys: {
    purpose: Generated<'access' | 'membership'>;
    membership_grant_id: string | null;
    membership_version: Generated<number>;
    id: string;
    account_id: string;
    workspace_id: string | null;
    name: string;
    secret_hash: string;
    created_at: Date;
    expires_at: Date;
    revoked_at: Date | null;
    last_used_at: Date | null;
    last_used_ip: Generated<string | null>;
  };
  agent_key_events: {
    id: string;
    key_id: string;
    workspace_id: string | null;
    actor_account_id: string;
    action: string;
    created_at: Date;
  };
  agent_membership_epochs: {
    account_id: string;
    workspace_id: string;
    version: number;
  };
  notion_migration_tombstones: { id: string; workspace_id: string };
  notion_connections: {
    id: string;
    workspace_id: string;
    name: string;
    secret: string;
    enabled: boolean;
    updated_at: ColumnType<Date, Date | undefined, Date>;
  };
  notion_connection_identities: {
    connection_id: string;
    secret_version: string;
    credential_key: ColumnType<
      string | null,
      string | null | undefined,
      string | null
    >;
    bot_id: string | null;
    external_workspace_id: string | null;
  };
  notion_read_budgets: {
    id: string;
    next_at: ColumnType<Date, Date | undefined, Date>;
    blocked: ColumnType<boolean, boolean | undefined, boolean>;
    version: ColumnType<number, number | undefined, number>;
    probe_id: ColumnType<
      string | null,
      string | null | undefined,
      string | null
    >;
    probe_until: ColumnType<Date | null, Date | null | undefined, Date | null>;
  };
  notion_sync_settings: {
    workspace_id: string;
    enabled: boolean;
    interval_seconds: number;
  };
  notion_sync_targets: {
    database_id: string;
    workspace_id: string;
    connection_id: string;
    actor_id: string;
    approved_by: string;
    approved_at: ColumnType<Date, Date | undefined, Date>;
    secret_version: string;
    external_identity: string;
    grant_revoked: ColumnType<boolean, boolean | undefined, boolean>;
    source_database_id: string;
    data_source_id: string;
    parent_id: string;
    config: JSONColumnType<Record<string, unknown>>;
    policy: 'inherit' | 'on' | 'off';
    version: number;
    baseline_complete: boolean;
    cursor: string | null;
    active_run_id: string | null;
    next_at: ColumnType<Date, Date | undefined, Date>;
  };
  notion_sync_rows: {
    database_id: string;
    source_id: string;
    destination_id: string;
    data: JSONColumnType<Record<string, unknown> | null>;
  };
  notion_migration_runs: {
    id: string;
    workspace_id: string;
    database_id: string;
    connection_id: string | null;
    actor_id: string;
    execution: ColumnType<number, number | undefined, number>;
    kind: 'zip' | 'enrich' | 'sync';
    status: string;
    phase: string;
    config: JSONColumnType<Record<string, unknown>>;
    plan_hash: string | null;
    error: string | null;
    created_at: ColumnType<Date, Date | undefined, never>;
    updated_at: ColumnType<Date, Date | undefined, Date>;
  };
  notion_migration_entries: {
    run_id: string;
    key: string;
    kind: string;
    source_id: string | null;
    destination_id: string | null;
    state: string;
    data: JSONColumnType<Record<string, unknown>>;
  };
  usage_traffic: UsageTrafficTable;
  usage_capacity: UsageCapacityTable;
  usage_readings: UsageReadingTable;
  usage_measurements: UsageMeasurementTable;
  workspace_groups: WorkspaceGroupTable;
  workspace_group_members: WorkspaceGroupMemberTable;
  workspace_group_grants: WorkspaceGroupGrantTable;
  group_partial_sync_consents: GroupPartialSyncConsentTable;
  content_reviews: ContentReviewTable;
  server_operators: ServerOperatorTable;
  server_operator_visits: ServerOperatorVisitTable;
  server_setup: ServerSetupTable;
  workspace_creation_audit: WorkspaceCreationAuditTable;
  workspace_requests: WorkspaceRequestTable;
  workspace_moves: WorkspaceMoveTable;
  workspace_space_creators: WorkspaceSpaceCreatorTable;
  space_download_limits: SpaceDownloadLimitTable;
  accounts: AccountTable;
  devices: DeviceTable;
  workspaces: WorkspaceTable;
  users: UserTable;
  nodes: NodeTable;
  node_updates: NodeUpdateTable;
  node_interactions: NodeInteractionTable;
  node_reactions: NodeReactionTable;
  node_archives: NodeArchiveTable;
  node_deletions: NodeDeletionTable;
  deleted_nodes: DeletedNodeTable;
  node_paths: NodePathTable;
  node_tombstones: NodeTombstoneTable;
  record_results: RecordResultTable;
  result_progress: ResultProgressTable;
  collaborations: CollaborationTable;
  page_shares: PageShareTable;
  page_share_scope_previews: PageShareScopePreviewTable;
  page_invitations: PageInvitationTable;
  space_invitations: SpaceInvitationTable;
  documents: DocumentTable;
  document_history: DocumentHistoryTable;
  document_updates: DocumentUpdateTable;
  uploads: UploadTable;
  node_embeddings: NodeEmbeddingTable;
  document_embeddings: DocumentEmbeddingTable;
  counters: CounterTable;
}
