import type { NodeRole } from '@colanode/core/registry/nodes/core';
import type { WorkspaceRole } from '@colanode/core/types/workspaces';

/** Who made a change to someone's access. */
export type AccessActorType =
  | 'account'
  | 'agent_key'
  | 'management_key'
  | 'server'
  | 'unknown';

export const accessChangeKinds = [
  'workspace_role',
  'account_status',
  'space_access',
  'page_share',
  'page_invitation',
  'space_invitation',
  'group',
  'group_member',
  'group_access',
  'agent_key',
  'management_key',
  'membership_delegation',
  'workspace_policy',
  'workspace_creation',
  'space_creation',
  'download_limit',
  'verification_mode',
  'ip_restriction',
  'sign_in_provider',
  'server_operator',
  'location',
] as const;
export type AccessChangeKind = (typeof accessChangeKinds)[number];

export type AccessAction = 'added' | 'changed' | 'removed';
export type AccessSubjectType =
  | 'user'
  | 'account'
  | 'group'
  | 'email'
  | 'agent_key'
  | 'management_key';
export type AccessTargetType =
  | 'server'
  | 'workspace'
  | 'space'
  | 'chat'
  | 'page'
  | 'folder'
  | 'database'
  | 'group';
/** The access itself, before or after a change. */
export type AccessState = Record<string, unknown>;

/**
 * A space, chat, page or similar. `hidden` means that the reader cannot open
 * it, so its name is withheld. `deleted` means that it no longer exists.
 */
export type AccessItem = {
  id: string;
  type: AccessTargetType;
  name: string | null;
  hidden?: boolean;
  deleted?: boolean;
};

export type AccessPerson = {
  userId: string;
  accountId: string;
  name: string;
  email: string;
  role: WorkspaceRole;
  /** False when they have been removed, are suspended or have not joined yet. */
  canEnter: boolean;
  /** The account is suspended on the whole server. */
  suspended: boolean;
  /** Whether the server would let them create a space here now. */
  canCreateSpaces: boolean;
  /** Latest sign-in or sync of a device that is still signed in. */
  lastActiveAt: string | null;
};

export type AccessReason =
  | { via: 'direct'; role: NodeRole }
  | { via: 'group'; role: NodeRole; groupId: string; groupName: string }
  | {
      via: 'share';
      role: 'viewer' | 'editor';
      page: AccessItem;
      /** Reaches pages inside the shared page's folders too. */
      includesFolders: boolean;
      /** Reaches everything below it, for people who can see its space. */
      includesEverything?: boolean;
      groupId?: string;
      groupName?: string;
    }
  // The server allows it, but nothing listed here explains it.
  | { via: 'other' };

export type AccessGrant = {
  item: AccessItem;
  role: NodeRole;
  reasons: AccessReason[];
};

export type AccessPersonReport = { person: AccessPerson; items: AccessGrant[] };
export type AccessItemReport = {
  item: AccessItem;
  /** The reader is a workspace owner and not yet administrator of this space. */
  canBecomeAdmin: boolean;
  people: { person: AccessPerson; role: NodeRole; reasons: AccessReason[] }[];
};

export type AccessHistoryEntry = {
  id: string;
  occurredAt: string;
  workspace: { id: string; name: string | null } | null;
  actor: {
    type: AccessActorType;
    accountId: string | null;
    name: string | null;
    keyId: string | null;
    keyName: string | null;
    source: string | null;
  };
  kind: AccessChangeKind;
  action: AccessAction;
  subject: {
    type: AccessSubjectType;
    id: string;
    name: string | null;
    email: string | null;
  } | null;
  target: AccessItem | null;
  before: AccessState | null;
  after: AccessState | null;
  /**
   * Set when an owner made themselves administrator of a space. The text is
   * null for readers who are neither its administrator nor an owner.
   */
  reason: { text: string | null } | null;
};

export type AccessHistoryPage = {
  entries: AccessHistoryEntry[];
  /** Pass as `before` to read older entries. */
  nextBefore: string | null;
  recordedSince: string;
  retentionDays: number;
};

export type AccessAttention = {
  unusedDays: number;
  recentDays: number;
  guests: AccessPersonReport[];
  admins: {
    accountId: string;
    name: string;
    email: string;
    role: WorkspaceRole | 'operator';
    lastActiveAt: string | null;
    unused: boolean;
  }[];
  keys: {
    id: string;
    type: 'agent_key' | 'management_key';
    name: string;
    accountName: string;
    lastUsedAt: string | null;
    expiresAt: string;
    unused: boolean;
  }[];
  /** Page shares stay until someone removes them. */
  openShares: {
    page: AccessItem;
    subject: { type: 'user' | 'group'; id: string; name: string };
    role: 'viewer' | 'editor';
    includesFolders: boolean;
    includesEverything?: boolean;
  }[];
  recentStrong: AccessHistoryEntry[];
  /** Spaces that one person or nobody can manage now. Those without come first. */
  spacesWithFewAdmins: {
    space: AccessItem;
    admin: { userId: string; name: string; email: string } | null;
  }[];
};

export type AccessWorkspace = { id: string; name: string };
