export type NodeCreatedEvent = {
  type: 'node.created';
  nodeId: string;
  rootId: string;
  workspaceId: string;
};

export type NodeUpdatedEvent = {
  type: 'node.updated';
  nodeId: string;
  rootId: string;
  workspaceId: string;
};

/** A node, with all it holds, left `previousRootId` for `rootId`. */
export type NodeMovedEvent = {
  type: 'node.moved';
  nodeId: string;
  previousRootId: string;
  rootId: string;
  workspaceId: string;
};

/** A node, with all it holds, was archived or restored. */
export type NodeArchivedEvent = {
  type: 'node.archived';
  nodeId: string;
  rootId: string;
  workspaceId: string;
};

export type NodeDeletedEvent = {
  type: 'node.deleted';
  nodeId: string;
  rootId: string;
  workspaceId: string;
};

export type NodeInteractionUpdatedEvent = {
  type: 'node.interaction.updated';
  nodeId: string;
  collaboratorId: string;
  rootId: string;
  workspaceId: string;
};

export type NodeReactionCreatedEvent = {
  type: 'node.reaction.created';
  nodeId: string;
  collaboratorId: string;
  rootId: string;
  workspaceId: string;
};

export type NodeReactionDeletedEvent = {
  type: 'node.reaction.deleted';
  nodeId: string;
  collaboratorId: string;
  rootId: string;
  workspaceId: string;
};

/** New results of calculated fields are saved. */
export type RecordResultsUpdatedEvent = {
  type: 'record.results.updated';
  rootId: string;
  workspaceId: string;
};

export type CollaborationCreatedEvent = {
  type: 'collaboration.created';
  collaboratorId: string;
  nodeId: string;
  workspaceId: string;
};

export type CollaborationUpdatedEvent = {
  type: 'collaboration.updated';
  collaboratorId: string;
  nodeId: string;
  workspaceId: string;
};

export type FileCreatedEvent = {
  type: 'file.created';
  fileId: string;
  rootId: string;
  workspaceId: string;
};

export type FileUpdatedEvent = {
  type: 'file.updated';
  fileId: string;
  rootId: string;
  workspaceId: string;
};

export type FileDeletedEvent = {
  type: 'file.deleted';
  fileId: string;
  rootId: string;
  workspaceId: string;
};

export type FileInteractionUpdatedEvent = {
  type: 'file.interaction.updated';
  fileId: string;
  collaboratorId: string;
  rootId: string;
  workspaceId: string;
};

export type UserCreatedEvent = {
  type: 'user.created';
  userId: string;
  workspaceId: string;
  accountId: string;
};

export type UserUpdatedEvent = {
  type: 'user.updated';
  userId: string;
  workspaceId: string;
  accountId: string;
};

export type AccountUpdatedEvent = {
  type: 'account.updated';
  accountId: string;
};

export type WorkspaceCreatedEvent = {
  type: 'workspace.created';
  workspaceId: string;
};

export type WorkspaceUpdatedEvent = {
  type: 'workspace.updated';
  workspaceId: string;
};

export type WorkspaceDeletedEvent = {
  type: 'workspace.deleted';
  workspaceId: string;
};

export type DeviceDeletedEvent = {
  type: 'device.deleted';
  accountId: string;
  deviceId: string;
  reason?: 'password-change' | 'account-suspended';
};

export type DocumentUpdatedEvent = {
  type: 'document.updated';
  documentId: string;
  workspaceId: string;
};

export type DocumentUpdateCreatedEvent = {
  type: 'document.update.created';
  documentId: string;
  rootId: string;
  workspaceId: string;
};

export type IpRestrictionUpdatedEvent = {
  type: 'ip-restriction.updated';
};

/** Who has to use the sign-in provider may have changed. */
export type SignInProviderUpdatedEvent = {
  type: 'sign-in-provider.updated';
};

/**
 * Events of other servers may not have arrived. Whoever keeps something that
 * an event would change reads it again.
 */
export type EventsMissedEvent = {
  type: 'events.missed';
};

export type Event =
  | NodeCreatedEvent
  | NodeUpdatedEvent
  | NodeMovedEvent
  | NodeArchivedEvent
  | NodeDeletedEvent
  | CollaborationCreatedEvent
  | CollaborationUpdatedEvent
  | NodeInteractionUpdatedEvent
  | NodeReactionCreatedEvent
  | NodeReactionDeletedEvent
  | RecordResultsUpdatedEvent
  | UserCreatedEvent
  | UserUpdatedEvent
  | AccountUpdatedEvent
  | WorkspaceCreatedEvent
  | WorkspaceUpdatedEvent
  | WorkspaceDeletedEvent
  | DeviceDeletedEvent
  | SignInProviderUpdatedEvent
  | FileCreatedEvent
  | FileUpdatedEvent
  | FileDeletedEvent
  | FileInteractionUpdatedEvent
  | DocumentUpdatedEvent
  | DocumentUpdateCreatedEvent
  | IpRestrictionUpdatedEvent
  | EventsMissedEvent;
