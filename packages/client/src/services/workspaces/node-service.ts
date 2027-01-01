// Modified in the Tsuzunowa fork.
import { HTTPError } from 'ky';
import { Kysely, sql, type Transaction } from 'kysely';
import { isEqual } from 'lodash-es';

import {
  CreateNodeReference,
  SelectCollaboration,
  SelectNode,
  SelectNodeReference,
  SelectNodeState,
  WorkspaceDatabaseSchema,
} from '@colanode/client/databases/workspace';
import {
  clearDeletedNode,
  queuedDeletions,
} from '@colanode/client/lib/deleted-nodes';
import { eventBus } from '@colanode/client/lib/event-bus';
import {
  takeKeptValues,
  withKeptValues,
} from '@colanode/client/lib/kept-values';
import {
  mapDownload,
  mapNode,
  mapNodeReference,
  mapUpload,
} from '@colanode/client/lib/mappers';
import {
  applyMentionUpdates,
  checkMentionChanges,
} from '@colanode/client/lib/mentions';
import { mergeEdit } from '@colanode/client/lib/merge-edit';
import {
  findNodeEdit,
  listNodeEdits,
  type NodeEdit,
  queueNodeEdit,
} from '@colanode/client/lib/node-edits';
import { readRetryAfter } from '@colanode/client/lib/retry-after';
import { RequestPace, SyncWaitError } from '@colanode/client/lib/sync-wait';
import {
  dropQueuedChanges,
  hasUnsentWriting,
  keepUndoneChange,
  readDocumentContent,
} from '@colanode/client/lib/undone-changes';
import { deleteNodeRelations, fetchNodeTree } from '@colanode/client/lib/utils';
import type {
  NodeMoveMutationInput,
  NodeMoveMutationOutput,
} from '@colanode/client/mutations';
import { MutationError, MutationErrorCode } from '@colanode/client/mutations';
import { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import {
  DownloadStatus,
  LocalNode,
  UploadStatus,
} from '@colanode/client/types';
import {
  generateId,
  getIdType,
  IdType,
  createDebugger,
  NodeAttributes,
  DeleteNodeMutationData,
  SyncNodeUpdateData,
  SyncNodeTombstoneData,
  getNodeModel,
  CreateNodeMutationData,
  UpdateNodeMutationData,
  CanCreateNodeContext,
  CanUpdateAttributesContext,
  CanDeleteNodeContext,
  DatabaseAheadNode,
  NodeCatchUpOutput,
  NodeCatchUpRequest,
  NodeCatchUpUpdate,
  nodeCatchUpPageSize,
  NodeStatesInput,
  NodeStatesOutput,
  type NodeState,
  nodeStatesPageSize,
} from '@colanode/core';
import { decodeState, encodeState, mergeUpdates, YDoc } from '@colanode/crdt';

const UPDATE_RETRIES_LIMIT = 20;
// The web app stops waiting for an answer after 30 seconds.
const UNDO_WAIT = 12_000;
const MAX_CREATE_BATCH = 16;
// After this many, the server is out of reach and not a single node at fault.
const MISSING_STATES_LIMIT = 3;
// The server takes a limited number of requests a minute from one device, 100
// unless it is set otherwise. The rest are for what the user does meanwhile.
const STREAM_STATE_REQUESTS_PER_MINUTE = 60;
const MAX_CREATE_BATCH_BYTES = 256 * 1024;

// A whole node arrives at its current revision rather than at its first, so
// it also says when it was last changed.
type ServerNodeCreation = SyncNodeUpdateData & {
  updatedAt?: string | null;
  updatedBy?: string | null;
};

type CreatedServerNode = {
  createdNode: SelectNode;
  createdNodeReferences: SelectNodeReference[];
};

/** Whether this device is still sending a file. */
const isUploading = async (
  database:
    | Kysely<WorkspaceDatabaseSchema>
    | Transaction<WorkspaceDatabaseSchema>,
  fileId: string
): Promise<boolean> => {
  const upload = await database
    .selectFrom('uploads')
    .innerJoin('local_files', 'local_files.id', 'uploads.file_id')
    .select('file_id')
    .where('file_id', '=', fileId)
    .where('uploads.status', 'in', [
      UploadStatus.Pending,
      UploadStatus.Uploading,
    ])
    .executeTakeFirst();
  return !!upload;
};

type ServerNodeDeletion = {
  deletedNode: SelectNode;
  deletedCollaborations: SelectCollaboration[];
  // Something written here and not sent was put aside for the user.
  isKept: boolean;
  // A file that this device goes on sending.
  isStillSent: boolean;
};

/** What is held here is later than what the tombstone says was deleted. */
type DoubtfulDeletion = {
  tombstone: SyncNodeTombstoneData;
  heldRevision: string;
};

export type CreateNodeInput = {
  id: string;
  attributes: NodeAttributes;
  parentId: string | null;
};

/** A node that was checked and is ready to be written. */
export type PreparedNode = {
  id: string;
  rootId: string;
  attributes: NodeAttributes;
  update: Uint8Array;
  updateId: string;
  createdAt: string;
  references: CreateNodeReference[];
};

export type UpdateNodeOptions = {
  /** The parent may change. The caller has checked where the node goes. */
  moves?: boolean;
};

export type UpdateNodeResult =
  | 'success'
  | 'not_found'
  | 'unauthorized'
  | 'failed'
  | 'invalid_attributes';

/**
 * - `none`: nothing waits for the node.
 * - `settled`: what waited is ready to be sent, or was taken back.
 * - `waiting`: the state of the node could not be asked for.
 */
type NodeEditResult = 'none' | 'settled' | 'waiting';

const debug = createDebugger('desktop:service:node');

/**
 * What came of looking for a node's state. "absent" and "unreachable" are
 * kept apart on purpose: the server having no state for a node is an answer,
 * while not being able to ask is not, and a caller that treats the second as
 * the first either loses an update or waits forever.
 */
export type NodeStateLookup =
  | { status: 'found'; state: SelectNodeState }
  | { status: 'absent' }
  | { status: 'unreachable' };

/** Keeps the sync cursor before an update whose base state is unavailable. */
export class MissingNodeStateError extends Error {
  constructor(public readonly nodeId: string) {
    super(`The state of node ${nodeId} is not available.`);
    this.name = 'MissingNodeStateError';
  }
}

/** The server handed these over, and they could not be stored here. */
export class UnsavedNodesError extends Error {
  constructor(public readonly nodeIds: string[]) {
    super(`Could not store ${nodeIds.length} node(s).`);
    this.name = 'UnsavedNodesError';
  }
}

/** The server answered while the deletion was being taken back. */
class DeletionSentError extends Error {}

/** An update that changes a node, but does not say what the node is. */
class IncompleteNodeError extends Error {}

type PreparedNodeUpdate = NonNullable<
  Awaited<ReturnType<NodeService['prepareServerNodeUpdate']>>
>;

export class NodeService {
  protected readonly workspace: WorkspaceService;
  private readonly streamStatePace = new RequestPace(
    STREAM_STATE_REQUESTS_PER_MINUTE
  );
  private missedDeletions: 'unchecked' | 'checking' | 'checked' = 'unchecked';
  // The last revision of what has left a root while this was running. An
  // update read before that can still be on its way, and would bring it back.
  private readonly leftRoots = new Map<string, bigint>();
  // Whose deletion was taken back while the server may have had it.
  private readonly unsurelyUndone = new Set<string>();

  constructor(workspaceService: WorkspaceService) {
    this.workspace = workspaceService;
  }

  /**
   * Reads a node's CRDT state, asking the server for it when it is not held
   * here.
   *
   * Most nodes carry no state locally: one is kept only once something needs
   * it. Starting from an empty document instead would make the next update
   * rewrite every attribute rather than change the one that moved, so a
   * caller that cannot get a state gives up instead of guessing.
   */
  public async readNodeState(nodeId: string): Promise<NodeStateLookup> {
    const local = await this.readHeldState(nodeId);
    if (local) {
      return { status: 'found', state: local };
    }

    if (!this.workspace.fetchesNodeStates) {
      // Initial sync can already omit states before the one-time cleanup.
      // A rollback gives us no answer about this missing state.
      return { status: 'unreachable' };
    }

    try {
      const fetched = await this.fetchNodeStates([nodeId]);
      const state = fetched.get(nodeId);
      return state ? { status: 'found', state } : { status: 'absent' };
    } catch (error) {
      debug(`Could not ask for the state of node ${nodeId}: ${error}`);
      return { status: 'unreachable' };
    }
  }

  private readHeldState(nodeId: string): Promise<SelectNodeState | undefined> {
    return this.workspace.database
      .selectFrom('node_states')
      .selectAll()
      .where('id', '=', nodeId)
      .executeTakeFirst();
  }

  /**
   * Asks the server for the states of the given nodes and keeps what comes
   * back. An id the server does not answer for is left out: the node is gone,
   * or this user may not read it.
   *
   * `inBackground` is for the readahead, which stores a whole page at once
   * while someone may be waiting on a query. A caller that needs the state
   * to carry on with a read leaves it off, so it is not made to wait for
   * turns it has no use for.
   */
  public async fetchNodeStates(
    nodeIds: string[],
    inBackground = false
  ): Promise<Map<string, SelectNodeState>> {
    const result = new Map<string, SelectNodeState>();
    const ids = [...new Set(nodeIds)];

    for (let index = 0; index < ids.length; index += nodeStatesPageSize) {
      const batch = ids.slice(index, index + nodeStatesPageSize);
      const body: NodeStatesInput = { ids: batch };
      const response = await this.workspace.account.client
        .post(`v1/workspaces/${this.workspace.workspaceId}/node-states`, {
          json: body,
        })
        .json<NodeStatesOutput>();

      for (const row of await this.keepNodeStates(
        response.states,
        inBackground
      ))
        result.set(row.id, row);
    }

    return result;
  }

  private async keepNodeStates(
    states: NodeState[],
    inBackground: boolean
  ): Promise<SelectNodeState[]> {
    const scheduler = inBackground
      ? this.workspace.account.app.syncScheduler
      : undefined;
    const kept: SelectNodeState[] = [];
    // Each write to the disk takes far longer than storing a few rows more.
    for (let at = 0; at < states.length; at += MAX_CREATE_BATCH) {
      const rows = states.slice(at, at + MAX_CREATE_BATCH).map(
        (state): SelectNodeState => ({
          id: state.id,
          revision: state.revision,
          state: decodeState(state.state),
        })
      );
      await this.workspace.database
        .insertInto('node_states')
        .values(rows)
        .onConflict((cb) => cb.doNothing())
        .execute();
      kept.push(...rows);

      // Decoding and storing a state is synchronous work, so a page of
      // them would otherwise run as one uninterrupted turn and keep the
      // worker from reading any query message until the page is done.
      const turn = scheduler?.afterUpdate(rows.length);
      if (turn) await turn;
    }
    return kept;
  }

  /**
   * Fetches, in one request, the states a batch of incoming updates is about
   * to need. Without it each update in the batch would wait for a request of
   * its own. Best effort: a failure here only means they fetch one at a time.
   * For a stream it throws `SyncWaitError` when the server wants no more
   * requests for now, as one request for each update would only add to them.
   *
   * The states that came with the updates are not asked for again. Tells
   * whether any state was missing here.
   */
  public async prepareNodeStates(
    nodeIds: string[],
    forStream = false,
    sent: NodeState[] = []
  ): Promise<boolean> {
    if (!this.workspace.fetchesNodeStates) return false;

    try {
      const ids = [...new Set(nodeIds)];
      if (ids.length === 0) {
        return false;
      }

      const missing = await this.workspace.database
        .selectFrom('nodes')
        .leftJoin('node_states', 'node_states.id', 'nodes.id')
        .select('nodes.id')
        .where('nodes.id', 'in', ids)
        .where('node_states.id', 'is', null)
        .execute();

      if (missing.length === 0) {
        return false;
      }

      const rest = new Set(missing.map((row) => row.id));
      const kept = await this.keepNodeStates(
        sent.filter(({ id }) => rest.has(id)),
        true
      );
      for (const { id } of kept) rest.delete(id);
      if (rest.size === 0) return true;

      const delay = forStream ? this.streamStatePace.take() : 0;
      if (delay > 0) throw new SyncWaitError(delay);

      await this.fetchNodeStates([...rest], true);
      return true;
    } catch (error) {
      if (error instanceof SyncWaitError) throw error;
      if (
        forStream &&
        error instanceof HTTPError &&
        error.response.status === 429
      ) {
        const delay = readRetryAfter(error.response.headers) ?? 15_000;
        throw new SyncWaitError(Math.min(Math.max(delay, 1_000), 300_000));
      }
      debug(`Failed to prepare node states: ${error}`);
      return true;
    }
  }

  public async createNode(input: CreateNodeInput): Promise<SelectNode> {
    debug(`Creating ${Array.isArray(input) ? 'nodes' : 'node'}`);

    const tree = input.parentId
      ? await fetchNodeTree(this.workspace.database, input.parentId)
      : [];

    const prepared = this.prepareNode(input.id, input.attributes, tree);
    const created = await this.workspace.database
      .transaction()
      .execute((trx) => this.writeNode(trx, prepared));

    this.publishNodeCreated(created);
    this.workspace.mutations.scheduleSync();
    return created.createdNode;
  }

  /** Checks that this user may create the node under the given ancestors. */
  public prepareNode(
    id: string,
    attributes: NodeAttributes,
    tree: LocalNode[]
  ): PreparedNode {
    const model = getNodeModel(attributes.type);
    const canCreateNodeContext: CanCreateNodeContext = {
      user: {
        id: this.workspace.userId,
        role: this.workspace.role,
        groupRoles: this.workspace.collaborations.getGroupRoles(),
        workspaceId: this.workspace.workspaceId,
        accountId: this.workspace.accountId,
      },
      tree,
      attributes,
    };

    if (!model.canCreate(canCreateNodeContext)) {
      throw new Error('Insufficient permissions');
    }

    const update = new YDoc().update(model.attributesSchema, attributes);
    if (!update) {
      throw new Error('Invalid attributes');
    }

    const createdAt = new Date().toISOString();
    return {
      id,
      rootId: tree[0]?.id ?? id,
      attributes,
      update,
      updateId: generateId(IdType.Update),
      createdAt,
      references: model.extractMentions(id, attributes).map((mention) => ({
        node_id: id,
        reference_id: mention.target,
        inner_id: mention.id,
        type: 'mention',
        created_at: createdAt,
        created_by: this.workspace.userId,
      })),
    };
  }

  /**
   * Writes a prepared node and queues it for the server. A caller that writes
   * several rows at once passes the mutation ids, because the queue is sent in
   * the order of those ids.
   */
  public async writeNode(
    trx: Transaction<WorkspaceDatabaseSchema>,
    node: PreparedNode,
    mutationId = generateId(IdType.Mutation)
  ): Promise<CreatedServerNode> {
    const createdNode = await trx
      .insertInto('nodes')
      .returningAll()
      .values({
        id: node.id,
        root_id: node.rootId,
        attributes: JSON.stringify(node.attributes),
        created_at: node.createdAt,
        created_by: this.workspace.userId,
        local_revision: '0',
        server_revision: '0',
      })
      .executeTakeFirstOrThrow();

    await trx
      .insertInto('node_updates')
      .values({
        id: node.updateId,
        node_id: node.id,
        data: node.update,
        created_at: node.createdAt,
      })
      .execute();

    const mutationData: CreateNodeMutationData = {
      nodeId: node.id,
      updateId: node.updateId,
      data: encodeState(node.update),
      createdAt: node.createdAt,
    };

    await trx
      .insertInto('mutations')
      .values({
        id: mutationId,
        type: 'node.create',
        data: JSON.stringify(mutationData),
        created_at: node.createdAt,
        retries: 0,
      })
      .execute();

    const createdNodeReferences =
      node.references.length > 0
        ? await trx
            .insertInto('node_references')
            .values(node.references)
            .returningAll()
            .execute()
        : [];

    return { createdNode, createdNodeReferences };
  }

  public publishNodeCreated({
    createdNode,
    createdNodeReferences,
  }: CreatedServerNode): void {
    debug(`Created node ${createdNode.id} with type ${createdNode.type}`);

    const workspace = {
      workspaceId: this.workspace.workspaceId,
      userId: this.workspace.userId,
      accountId: this.workspace.accountId,
    };

    eventBus.publish({
      type: 'node.created',
      workspace,
      node: mapNode(createdNode),
    });

    for (const createdNodeReference of createdNodeReferences) {
      eventBus.publish({
        type: 'node.reference.created',
        workspace,
        nodeReference: mapNodeReference(createdNodeReference),
      });
    }
  }

  public async insertNode(
    id: string,
    attributes: NodeAttributes
  ): Promise<LocalNode> {
    debug(`Inserting node ${id} with type ${attributes.type}`);

    let tree: LocalNode[] = [];
    if (attributes.type !== 'space' && attributes.type !== 'chat') {
      tree = await fetchNodeTree(this.workspace.database, attributes.parentId!);
    }

    const model = getNodeModel(attributes.type);
    const canCreateNodeContext: CanCreateNodeContext = {
      user: {
        id: this.workspace.userId,
        role: this.workspace.role,
        groupRoles: this.workspace.collaborations.getGroupRoles(),
        workspaceId: this.workspace.workspaceId,
        accountId: this.workspace.accountId,
      },
      tree: tree,
      attributes: attributes,
    };

    if (!model.canCreate(canCreateNodeContext)) {
      throw new Error('Insufficient permissions');
    }

    const ydoc = new YDoc();
    const update = ydoc.update(model.attributesSchema, attributes);

    if (!update) {
      throw new Error('Invalid attributes');
    }

    const updateId = generateId(IdType.Update);
    const createdAt = new Date().toISOString();
    const rootId = tree[0]?.id ?? id;
    const mentions = model.extractMentions(id, attributes);
    const nodeReferencesToCreate: CreateNodeReference[] = mentions.map(
      (mention) => ({
        node_id: id,
        reference_id: mention.target,
        inner_id: mention.id,
        type: 'mention',
        created_at: createdAt,
        created_by: this.workspace.userId,
      })
    );

    const { createdNode, createdMutation, createdNodeReferences } =
      await this.workspace.database.transaction().execute(async (trx) => {
        const createdNode = await trx
          .insertInto('nodes')
          .returningAll()
          .values({
            id: id,
            root_id: rootId,
            attributes: JSON.stringify(attributes),
            created_at: createdAt,
            created_by: this.workspace.userId,
            local_revision: '0',
            server_revision: '0',
          })
          .executeTakeFirst();

        if (!createdNode) {
          throw new Error('Failed to create node');
        }

        const createdNodeUpdate = await trx
          .insertInto('node_updates')
          .returningAll()
          .values({
            id: updateId,
            node_id: id,
            data: update,
            created_at: createdAt,
          })
          .executeTakeFirst();

        if (!createdNodeUpdate) {
          throw new Error('Failed to create node update');
        }

        const mutationData: CreateNodeMutationData = {
          nodeId: id,
          updateId: updateId,
          data: encodeState(update),
          createdAt: createdAt,
        };

        const createdMutation = await trx
          .insertInto('mutations')
          .returningAll()
          .values({
            id: generateId(IdType.Mutation),
            type: 'node.create',
            data: JSON.stringify(mutationData),
            created_at: createdAt,
            retries: 0,
          })
          .executeTakeFirst();

        if (!createdMutation) {
          throw new Error('Failed to create mutation');
        }

        let createdNodeReferences: SelectNodeReference[] = [];
        if (nodeReferencesToCreate.length > 0) {
          createdNodeReferences = await trx
            .insertInto('node_references')
            .values(nodeReferencesToCreate)
            .returningAll()
            .execute();
        }

        return {
          createdNode,
          createdMutation,
          createdNodeReferences,
        };
      });

    if (!createdNode) {
      throw new Error('Failed to create node');
    }

    if (!createdMutation) {
      throw new Error('Failed to create mutation');
    }

    debug(`Created node ${createdNode.id} with type ${createdNode.type}`);

    eventBus.publish({
      type: 'node.created',
      workspace: {
        workspaceId: this.workspace.workspaceId,
        userId: this.workspace.userId,
        accountId: this.workspace.accountId,
      },
      node: mapNode(createdNode),
    });

    for (const createdNodeReference of createdNodeReferences) {
      eventBus.publish({
        type: 'node.reference.created',
        workspace: {
          workspaceId: this.workspace.workspaceId,
          userId: this.workspace.userId,
          accountId: this.workspace.accountId,
        },
        nodeReference: mapNodeReference(createdNodeReference),
      });
    }

    this.workspace.mutations.scheduleSync();
    return mapNode(createdNode);
  }

  public async updateNode<T extends NodeAttributes>(
    nodeId: string,
    updater: (attributes: T) => T,
    options: UpdateNodeOptions = {}
  ): Promise<UpdateNodeResult> {
    for (let count = 0; count < UPDATE_RETRIES_LIMIT; count++) {
      const result = await this.tryUpdateNode(nodeId, updater, options);
      if (result) {
        return result;
      }
    }

    return 'failed';
  }

  private async tryUpdateNode<T extends NodeAttributes>(
    nodeId: string,
    updater: (attributes: T) => T,
    { moves = false }: UpdateNodeOptions
  ): Promise<UpdateNodeResult | null> {
    debug(`Updating node ${nodeId}`);

    const tree = await fetchNodeTree(this.workspace.database, nodeId);
    const node = tree[tree.length - 1];
    if (!node || node.id !== nodeId) {
      return 'not_found';
    }

    const nodeUpdates = await this.workspace.database
      .selectFrom('node_updates')
      .where('node_id', '=', nodeId)
      .selectAll()
      .execute();

    // A node that was made here and is not confirmed by the server yet is
    // complete in its own updates. The server may not know it, or may be out
    // of reach, and neither is a reason to refuse the next change to it.
    const isUnconfirmed =
      BigInt(node.serverRevision) === BigInt(0) && nodeUpdates.length > 0;
    let state: Uint8Array | undefined;
    if (!isUnconfirmed) {
      const held = await this.readHeldState(nodeId);
      // Whether the server can be reached must not decide if this is saved.
      if (!held) return this.tryEditNode(tree, node, updater);
      // The state came after an edit that was made without it.
      if (await findNodeEdit(this.workspace.database, nodeId)) {
        await this.settleNodeEdit(nodeId);
        return null;
      }
      state = held.state;
    }

    const ydoc = new YDoc(state);
    for (const update of nodeUpdates) {
      ydoc.applyUpdate(update.data);
    }

    const updateId = generateId(IdType.Update);
    const updatedAt = new Date().toISOString();

    // The change is written against the state, not against the row. A state
    // fetched from the server can be newer than the row here, because a change
    // made elsewhere reached the server before it reached this device. Asking
    // the caller to change the row's attributes and then writing those over
    // the state would express that difference as a change of this user's, and
    // undo it.
    const currentAttributes = ydoc.getObject<NodeAttributes>();
    const updatedAttributes = updater(currentAttributes as T);
    if (
      !this.canUpdateNode(
        tree,
        node,
        currentAttributes,
        updatedAttributes,
        moves
      )
    )
      return 'unauthorized';

    const model = getNodeModel(updatedAttributes.type);
    const update = ydoc.update(model.attributesSchema, updatedAttributes);

    if (!update) {
      return 'success';
    }

    const attributes = ydoc.getObject<NodeAttributes>();
    const localRevision = BigInt(node.localRevision) + BigInt(1);

    const beforeMentions = model.extractMentions(nodeId, node);
    const afterMentions = model.extractMentions(nodeId, attributes);
    const mentionChanges = checkMentionChanges(beforeMentions, afterMentions);

    const {
      updatedNode,
      createdMutation,
      createdNodeReferences,
      deletedNodeReferences,
    } = await this.workspace.database.transaction().execute(async (trx) => {
      const updatedNode = await trx
        .updateTable('nodes')
        .returningAll()
        .set({
          attributes: JSON.stringify(attributes),
          updated_at: updatedAt,
          updated_by: this.workspace.userId,
          local_revision: localRevision.toString(),
        })
        .where('id', '=', nodeId)
        .where('local_revision', '=', node.localRevision)
        .executeTakeFirst();

      // It was changed in the meantime, so the change is made on that.
      if (!updatedNode) {
        return {
          updatedNode,
          createdMutation: undefined,
          createdNodeReferences: [],
          deletedNodeReferences: [],
        };
      }

      const createdUpdate = await trx
        .insertInto('node_updates')
        .returningAll()
        .values({
          id: updateId,
          node_id: nodeId,
          data: update,
          created_at: updatedAt,
        })
        .executeTakeFirst();

      if (!createdUpdate) {
        throw new Error('Failed to create update');
      }

      const mutationData: UpdateNodeMutationData = {
        nodeId: nodeId,
        updateId: updateId,
        data: encodeState(update),
        createdAt: updatedAt,
      };

      const createdMutation = await trx
        .insertInto('mutations')
        .returningAll()
        .values({
          id: generateId(IdType.Mutation),
          type: 'node.update',
          data: JSON.stringify(mutationData),
          created_at: updatedAt,
          retries: 0,
        })
        .executeTakeFirst();

      if (!createdMutation) {
        throw new Error('Failed to create mutation');
      }

      const { createdNodeReferences, deletedNodeReferences } =
        await applyMentionUpdates(
          trx,
          nodeId,
          this.workspace.userId,
          updatedAt,
          mentionChanges
        );

      return {
        updatedNode,
        createdMutation,
        createdNodeReferences,
        deletedNodeReferences,
      };
    });

    if (updatedNode) {
      debug(`Updated node ${updatedNode.id} with type ${updatedNode.type}`);

      eventBus.publish({
        type: 'node.updated',
        workspace: {
          workspaceId: this.workspace.workspaceId,
          userId: this.workspace.userId,
          accountId: this.workspace.accountId,
        },
        node: mapNode(updatedNode),
      });
    } else {
      debug(`Failed to update node ${nodeId}`);
    }

    if (createdMutation) {
      this.workspace.mutations.scheduleSync();
    }

    for (const createdNodeReference of createdNodeReferences) {
      eventBus.publish({
        type: 'node.reference.created',
        workspace: {
          workspaceId: this.workspace.workspaceId,
          userId: this.workspace.userId,
          accountId: this.workspace.accountId,
        },
        nodeReference: mapNodeReference(createdNodeReference),
      });
    }

    for (const deletedNodeReference of deletedNodeReferences) {
      eventBus.publish({
        type: 'node.reference.deleted',
        workspace: {
          workspaceId: this.workspace.workspaceId,
          userId: this.workspace.userId,
          accountId: this.workspace.accountId,
        },
        nodeReference: mapNodeReference(deletedNodeReference),
      });
    }

    if (updatedNode) {
      return 'success';
    }

    return null;
  }

  private canUpdateNode(
    tree: LocalNode[],
    node: LocalNode,
    before: NodeAttributes,
    after: NodeAttributes,
    moves = false
  ): boolean {
    if (
      !moves &&
      ('parentId' in before ? before.parentId : null) !==
        ('parentId' in after ? after.parentId : null)
    )
      return false;

    const context: CanUpdateAttributesContext = {
      user: {
        id: this.workspace.userId,
        role: this.workspace.role,
        groupRoles: this.workspace.collaborations.getGroupRoles(),
        workspaceId: this.workspace.workspaceId,
        accountId: this.workspace.accountId,
      },
      tree,
      node,
      attributes: after,
    };
    return getNodeModel(after.type).canUpdateAttributes(context);
  }

  /**
   * Changes a node whose state is not held here. The values before and after
   * are queued, and the change is written once there is a state for it.
   */
  private async tryEditNode<T extends NodeAttributes>(
    tree: LocalNode[],
    node: LocalNode,
    updater: (attributes: T) => T
  ): Promise<UpdateNodeResult | null> {
    const row = await this.workspace.database
      .selectFrom('nodes')
      .select(['attributes', 'local_revision'])
      .where('id', '=', node.id)
      .executeTakeFirst();
    if (!row || BigInt(row.local_revision) !== BigInt(node.localRevision))
      return null;

    const before = JSON.parse(row.attributes) as NodeAttributes;
    const updated = updater(JSON.parse(row.attributes) as T);
    if (!this.canUpdateNode(tree, node, before, updated)) return 'unauthorized';

    // Checks the values, and gives them the form that every other row has.
    const model = getNodeModel(updated.type);
    const ydoc = new YDoc();
    ydoc.update(model.attributesSchema, updated);
    const after = ydoc.getObject<NodeAttributes>();
    if (isEqual(before, after)) return 'success';

    const createdAt = new Date().toISOString();
    const written = await this.workspace.database
      .transaction()
      .execute(async (trx) => {
        const updatedNode = await trx
          .updateTable('nodes')
          .returningAll()
          .set({
            attributes: JSON.stringify(after),
            updated_at: createdAt,
            updated_by: this.workspace.userId,
            local_revision: (BigInt(row.local_revision) + 1n).toString(),
          })
          .where('id', '=', node.id)
          .where('local_revision', '=', row.local_revision)
          .executeTakeFirst();
        if (!updatedNode) return null;

        await queueNodeEdit(
          trx,
          { nodeId: node.id, before, after, createdAt },
          isEqual
        );
        const references = await applyMentionUpdates(
          trx,
          node.id,
          this.workspace.userId,
          createdAt,
          checkMentionChanges(
            model.extractMentions(node.id, before),
            model.extractMentions(node.id, after)
          )
        );
        return { updatedNode, ...references };
      });
    if (!written) return null;

    this.publishNodeUpdate(written);
    this.workspace.mutations.scheduleSync();
    return 'success';
  }

  /**
   * Makes the edits that wait for a state ready to be sent. Says whether none
   * is left that the server has to be asked for again.
   */
  public async settleNodeEdits(): Promise<boolean> {
    const edits = await listNodeEdits(this.workspace.database);
    let canAsk = this.workspace.fetchesNodeStates;
    let isDone = true;
    for (let at = 0; at < edits.length; at += nodeStatesPageSize) {
      const ids = edits.slice(at, at + nodeStatesPageSize).map((e) => e.nodeId);
      const missing = await this.workspace.database
        .selectFrom('nodes')
        .leftJoin('node_states', 'node_states.id', 'nodes.id')
        .select('nodes.id')
        .where('nodes.id', 'in', ids)
        .where('node_states.id', 'is', null)
        .execute();
      let isAnswered = missing.length === 0;
      if (!isAnswered && canAsk) {
        try {
          await this.fetchNodeStates(missing.map((row) => row.id));
          isAnswered = true;
        } catch (error) {
          debug(`Could not ask for the states of edited nodes: ${error}`);
          // An error of its own says nothing about the others.
          canAsk = error instanceof HTTPError && error.response.status !== 429;
        }
      }
      for (const id of ids) {
        try {
          const result = await this.settleNodeEdit(id, async () => {
            const state = await this.readHeldState(id);
            if (state) return { status: 'found', state };
            return { status: isAnswered ? 'absent' : 'unreachable' };
          });
          if (result === 'waiting') isDone = false;
        } catch (error) {
          // It stays queued. Nothing else has to wait for it.
          debug(`Could not settle the edit of node ${id}: ${error}`);
          isDone = false;
        }
      }
    }
    return isDone;
  }

  /** Turns the edit that waits for a node into an update of its state. */
  private async settleNodeEdit(
    nodeId: string,
    readState = () => this.readNodeState(nodeId)
  ): Promise<NodeEditResult> {
    for (let count = 0; count < UPDATE_RETRIES_LIMIT; count++) {
      const edit = await findNodeEdit(this.workspace.database, nodeId);
      if (!edit) return count === 0 ? 'none' : 'settled';
      const result = await this.trySettleNodeEdit(edit, readState);
      if (result) return result;
    }
    return 'waiting';
  }

  private async trySettleNodeEdit(
    edit: NodeEdit,
    readState: () => Promise<NodeStateLookup>
  ): Promise<NodeEditResult | null> {
    const { database } = this.workspace;
    const { nodeId, before, after, createdAt } = edit.data;
    const node = await database
      .selectFrom('nodes')
      .selectAll()
      .where('id', '=', nodeId)
      .executeTakeFirst();
    if (!node) {
      // Deleted here. The server can refuse that, and the edit is kept for it.
      if (!(await queuedDeletions(database)).has(nodeId))
        await database
          .deleteFrom('mutations')
          .where('id', '=', edit.id)
          .execute();
      return 'none';
    }

    const lookup = await readState();
    if (lookup.status === 'unreachable') return 'waiting';

    let update: Uint8Array | null = null;
    let attributes = before;
    let isTakenBack = lookup.status === 'absent';
    if (lookup.status === 'found') {
      const nodeUpdates = await database
        .selectFrom('node_updates')
        .selectAll()
        .where('node_id', '=', nodeId)
        .orderBy('id', 'asc')
        .execute();
      const ydoc = new YDoc(lookup.state.state);
      for (const { data } of nodeUpdates) ydoc.applyUpdate(data);
      const current = ydoc.getObject<NodeAttributes>();
      try {
        update = ydoc.update(
          getNodeModel(current.type).attributesSchema,
          mergeEdit(current, before, after)
        );
        attributes = ydoc.getObject<NodeAttributes>();
      } catch (error) {
        debug(`Could not write the edit of node ${nodeId}: ${error}`);
        isTakenBack = true;
        attributes = current;
      }
    }

    const model = getNodeModel(attributes.type);
    const mentionChanges = checkMentionChanges(
      model.extractMentions(nodeId, JSON.parse(node.attributes)),
      model.extractMentions(nodeId, attributes)
    );
    const written = await database.transaction().execute(async (trx) => {
      const updatedNode = await trx
        .updateTable('nodes')
        .returningAll()
        .set({
          attributes: JSON.stringify(attributes),
          local_revision: (BigInt(node.local_revision) + 1n).toString(),
        })
        .where('id', '=', nodeId)
        .where('local_revision', '=', node.local_revision)
        .executeTakeFirst();
      // It was changed in the meantime, and the edit with it.
      if (!updatedNode) return null;

      if (update) {
        const updateId = generateId(IdType.Update);
        await trx
          .insertInto('node_updates')
          .values({
            id: updateId,
            node_id: nodeId,
            data: update,
            created_at: createdAt,
          })
          .execute();
        const data: UpdateNodeMutationData = {
          nodeId,
          updateId,
          data: encodeState(update),
          createdAt,
        };
        // The same row, so that it keeps its place and is never sent twice.
        await trx
          .updateTable('mutations')
          .set({ type: 'node.update', data: JSON.stringify(data) })
          .where('id', '=', edit.id)
          .execute();
      } else {
        await trx.deleteFrom('mutations').where('id', '=', edit.id).execute();
      }
      if (isTakenBack)
        await keepUndoneChange(trx, {
          type: 'node.update',
          before: mapNode(updatedNode),
          after: mapNode(node),
        });
      const references = await applyMentionUpdates(
        trx,
        nodeId,
        this.workspace.userId,
        createdAt,
        mentionChanges
      );
      return { updatedNode, ...references };
    });
    if (!written) return null;

    this.publishNodeUpdate(written);
    if (isTakenBack)
      eventBus.publish({
        type: 'undone.changes.added',
        userId: this.workspace.userId,
      });
    return 'settled';
  }

  /** Moves a node where no server decides about it. Null: ask the server. */
  public moveHere(
    _input: NodeMoveMutationInput
  ): Promise<NodeMoveMutationOutput> | null {
    return null;
  }

  /** The node, once it is known that this user may delete it. */
  protected async readDeletable(nodeId: string): Promise<LocalNode | null> {
    const tree = await fetchNodeTree(this.workspace.database, nodeId);
    const node = tree[tree.length - 1];
    if (!node || node.id !== nodeId) {
      return null;
    }

    const model = getNodeModel(node.type);
    const canDeleteNodeContext: CanDeleteNodeContext = {
      user: {
        id: this.workspace.userId,
        role: this.workspace.role,
        groupRoles: this.workspace.collaborations.getGroupRoles(),
        workspaceId: this.workspace.workspaceId,
        accountId: this.workspace.accountId,
      },
      tree: tree,
      node: node,
    };

    if (!model.canDelete(canDeleteNodeContext)) {
      throw new Error('Insufficient permissions');
    }
    return node;
  }

  public async deleteNode(nodeId: string): Promise<'not_found' | undefined> {
    const node = await this.readDeletable(nodeId);
    if (!node) {
      return 'not_found';
    }

    const { deletedNode, createdMutation } = await this.workspace.database
      .transaction()
      .execute(async (trx) => {
        const deletedNode = await trx
          .deleteFrom('nodes')
          .returningAll()
          .where('id', '=', nodeId)
          .executeTakeFirst();

        if (!deletedNode) {
          throw new Error('Failed to delete node');
        }

        const tombstone = {
          data: JSON.stringify(deletedNode),
          deleted_at: new Date().toISOString(),
        };
        await trx
          .insertInto('tombstones')
          .values({ id: deletedNode.id, ...tombstone })
          // One can be left from an earlier deletion of a node that came back.
          .onConflict((cb) => cb.column('id').doUpdateSet(tombstone))
          .execute();

        const deleteMutationData: DeleteNodeMutationData = {
          nodeId: nodeId,
          rootId: node.rootId,
          deletedAt: new Date().toISOString(),
        };

        const createdMutation = await trx
          .insertInto('mutations')
          .returningAll()
          .values({
            id: generateId(IdType.Mutation),
            type: 'node.delete',
            data: JSON.stringify(deleteMutationData),
            created_at: new Date().toISOString(),
            retries: 0,
          })
          .executeTakeFirst();

        return { deletedNode, createdMutation };
      });

    if (!deletedNode || !createdMutation) {
      return;
    }

    debug(`Deleted node ${deletedNode.id} with type ${deletedNode.type}`);
    this.unsurelyUndone.delete(nodeId);

    eventBus.publish({
      type: 'node.deleted',
      workspace: {
        workspaceId: this.workspace.workspaceId,
        userId: this.workspace.userId,
        accountId: this.workspace.accountId,
      },
      node: mapNode(deletedNode),
    });

    if (deletedNode.type === 'file') {
      // It is sent to the end where it can be restored.
      const isStillSent =
        this.workspace.account.server.keepsDeleted &&
        (await isUploading(this.workspace.database, deletedNode.id));
      const deletedUpload = isStillSent
        ? undefined
        : await this.workspace.database
            .deleteFrom('uploads')
            .where('file_id', '=', deletedNode.id)
            .returningAll()
            .executeTakeFirst();

      if (deletedUpload) {
        eventBus.publish({
          type: 'upload.deleted',
          workspace: {
            workspaceId: this.workspace.workspaceId,
            userId: this.workspace.userId,
            accountId: this.workspace.accountId,
          },
          upload: mapUpload(deletedUpload),
        });
      }

      const updatedDownloads = await this.workspace.database
        .updateTable('downloads')
        .set({
          status: DownloadStatus.Failed,
          error_code: 'file_deleted',
          error_message: 'File has been deleted',
        })
        .where('file_id', '=', deletedNode.id)
        .where('status', 'in', [
          DownloadStatus.Pending,
          DownloadStatus.Downloading,
        ])
        .returningAll()
        .execute();

      if (updatedDownloads.length > 0) {
        for (const updatedDownload of updatedDownloads) {
          eventBus.publish({
            type: 'download.updated',
            workspace: {
              workspaceId: this.workspace.workspaceId,
              userId: this.workspace.userId,
              accountId: this.workspace.accountId,
            },
            download: mapDownload(updatedDownload),
          });
        }
      }
    }

    this.workspace.mutations.scheduleSync();
  }

  /**
   * Bring the named nodes up to date now, without waiting for the space's
   * stream to reach them. The stream hands a space out in revision order, so
   * a node late in that order stays stale for as long as the space takes to
   * read, however plainly the reader is looking at it.
   *
   * Everything the server has after what this device holds is applied, in
   * order, through the same path the stream uses, so the node is left exactly
   * where the stream would have left it and the stream has nothing left to do
   * when it gets there. Best effort: a failure leaves the node to the stream.
   */
  /**
   * Bring an open node up to date along with what it holds. The reader has
   * this page in front of them, and a picture or a file on it is a node of
   * its own, which the stream reaches in its own time: a page whose file is
   * still several revisions back is a page with a hole in it. Asking for the
   * children here is what makes the page whole while it is on screen.
   */
  public async catchUpOpenNode(nodeId: string): Promise<void> {
    try {
      const children = await this.workspace.database
        .selectFrom('nodes')
        .select('id')
        .where('parent_id', '=', nodeId)
        .limit(nodeCatchUpPageSize - 1)
        .execute();

      await this.catchUpNodes([nodeId, ...children.map((child) => child.id)]);
    } catch (error) {
      debug(`Could not catch up open node ${nodeId}: ${error}`);
    }
  }
  public async catchUpNodes(nodeIds: string[]): Promise<void> {
    const uniqueIds = [...new Set(nodeIds)].filter((id) => id.length > 0);
    if (uniqueIds.length === 0) {
      return;
    }

    try {
      for (let i = 0; i < uniqueIds.length; i += nodeCatchUpPageSize) {
        const batch = uniqueIds.slice(i, i + nodeCatchUpPageSize);
        const existing = await this.workspace.database
          .selectFrom('nodes')
          .select(['id', 'server_revision'])
          .where('id', 'in', batch)
          .execute();

        const revisions = new Map(
          existing.map((node) => [node.id, node.server_revision])
        );

        const nodes: NodeCatchUpRequest[] = batch.map((id) => ({
          id,
          // SQLite hands a big integer column back as a number, and the
          // server reads a revision as text.
          after: String(revisions.get(id) ?? '0'),
        }));

        const updates = await this.requestNodeCatchUp(nodes);

        for (const update of updates) {
          await this.syncServerNodeUpdate({
            ...update,
            mergedUpdates: update.mergedUpdates ?? null,
          });
        }

        if (updates.length > 0) {
          debug(
            `Caught up ${updates.length} update(s) for ${batch.length} node(s)`
          );
        }
      }
    } catch (error) {
      debug(`Could not catch up nodes: ${error}`);
    }
  }

  /**
   * Brings the named nodes here to where they stand on the server, also ones
   * this device does not hold. Unlike a page that is caught up on the way,
   * the caller learns of a failure, and may take a node back at any time.
   * A node that cannot be stored does not keep the others from it: it is
   * named in an `UnsavedNodesError` at the end.
   *
   * `onWriting` is given each piece of writing as it starts, so that whoever
   * removes a node can wait for it and not have the node return afterwards.
   */
  public async readNodesNow(
    ids: string[],
    canContinue: (id: string) => boolean,
    onWriting: (writing: Promise<void>) => void
  ): Promise<void> {
    const write = async (task: () => Promise<void>) => {
      const writing = task();
      onWriting(writing);
      await writing;
    };
    const readHeld = (ids: string[]) =>
      this.workspace.database
        .selectFrom('nodes')
        .select([
          'id',
          sql<string>`cast(server_revision as text)`.as('revision'),
        ])
        .where('id', 'in', ids)
        .execute();

    const held = new Set((await readHeld(ids)).map((node) => node.id));
    const missing = ids.filter((id) => !held.has(id));
    const created = new Set<string>();
    const unsaved = new Set<string>();
    if (missing.length > 0) {
      const nodes = await this.fetchServerNodes(missing, (id) =>
        unsaved.add(id)
      );
      await write(async () => {
        for (const node of nodes) {
          const { nodeId } = node;
          if (!canContinue(nodeId)) continue;
          try {
            const isCreated = await this.tryCreateServerNode(
              node,
              () => canContinue(nodeId),
              canContinue
            );
            if (isCreated) created.add(nodeId);
          } catch (error) {
            debug(`Could not create node ${nodeId} now: ${error}`);
            unsaved.add(nodeId);
          }
        }
      });
    }
    // The stream can have brought some of them first.
    if (unsaved.size > 0)
      for (const { id } of await readHeld([...unsaved])) unsaved.delete(id);

    // The same updates the stream would bring, so nothing written here and
    // not sent is lost. An answer is limited in size, so ask until it is empty.
    const rest = new Set(
      ids.filter((id) => !created.has(id) && !unsaved.has(id))
    );
    let missingStates = 0;
    while (rest.size > 0) {
      const behind = (await readHeld([...rest])).filter(({ id }) =>
        canContinue(id)
      );
      if (behind.length === 0) break;

      const updates = await this.requestNodeCatchUp(
        behind.map(({ id, revision }) => ({ id, after: revision }))
      );
      if (updates.length === 0) break;
      await write(async () => {
        await this.prepareNodeStates(
          updates.map(({ nodeId }) => nodeId).filter(canContinue)
        );
        for (const update of updates) {
          const { nodeId } = update;
          if (!canContinue(nodeId) || unsaved.has(nodeId)) continue;
          try {
            await this.syncServerNodeUpdate({
              ...update,
              mergedUpdates: update.mergedUpdates ?? null,
            });
          } catch (error) {
            if (
              error instanceof MissingNodeStateError &&
              ++missingStates >= MISSING_STATES_LIMIT
            )
              throw error;
            debug(`Could not update node ${nodeId} now: ${error}`);
            unsaved.add(nodeId);
            rest.delete(nodeId);
          }
        }
      });
      // What an update was no use to would only be given the same again. The
      // ones the answer had no room for are asked for once more.
      const answered = new Set(updates.map(({ nodeId }) => nodeId));
      const before = new Map(behind.map((node) => [node.id, node.revision]));
      for (const { id, revision } of await readHeld([...answered]))
        if (before.get(id) === revision) rest.delete(id);
    }
    if (unsaved.size > 0) throw new UnsavedNodesError([...unsaved]);
  }

  private async requestNodeCatchUp(
    nodes: NodeCatchUpRequest[]
  ): Promise<NodeCatchUpUpdate[]> {
    const { updates } = await this.workspace.account.client
      .post(`v1/workspaces/${this.workspace.workspaceId}/node-catch-up`, {
        json: { nodes },
      })
      .json<NodeCatchUpOutput>();
    return updates;
  }

  /**
   * Add whole nodes the stream has not reached yet. Each comes with the
   * revision it stands at, so the stream passes over the updates it already
   * includes and goes on from there.
   *
   * A node held here is left alone, even an older one: it may carry unsent
   * edits, and the stream brings it up to date in order. So is one deleted
   * here.
   *
   * Returns the nodes that could not be stored.
   */
  public async createNodesAhead(
    nodes: DatabaseAheadNode[],
    canContinue: () => boolean,
    canPublish: (id: string) => boolean
  ): Promise<DatabaseAheadNode[]> {
    if (nodes.length === 0) return [];
    const ids = nodes.map((node) => node.id);
    const held = await this.workspace.database
      .selectFrom('nodes')
      .select('id')
      .where('id', 'in', ids)
      .execute();
    const deleted = await this.workspace.database
      .selectFrom('tombstones')
      .select('id')
      .where('id', 'in', ids)
      .execute();
    const known = new Set([...held, ...deleted].map((row) => row.id));
    const creations = nodes
      .filter((node) => !known.has(node.id))
      .map(
        (node): ServerNodeCreation => ({
          id: node.id,
          nodeId: node.id,
          rootId: node.rootId,
          workspaceId: this.workspace.workspaceId,
          revision: node.revision,
          hasDocument: node.hasDocument,
          data: node.state,
          createdAt: node.createdAt,
          createdBy: node.createdBy,
          updatedAt: node.updatedAt,
          updatedBy: node.updatedBy,
          mergedUpdates: null,
        })
      );

    const failed = new Set<string>();
    for (let index = 0; index < creations.length; ) {
      if (!canContinue()) break;
      const created = await this.trySyncServerNodeCreateBatch(
        creations.slice(index),
        canContinue,
        canPublish
      );
      if (created > 0) {
        index += created;
        continue;
      }
      const creation = creations[index]!;
      try {
        await this.tryCreateServerNode(creation, canContinue, canPublish);
      } catch (error) {
        debug(`Could not create node ${creation.nodeId} ahead: ${error}`);
        if (canContinue()) failed.add(creation.nodeId);
      }
      index++;
    }
    if (failed.size === 0) return [];
    // The stream can have brought some of them first.
    const stored = await this.workspace.database
      .selectFrom('nodes')
      .select('id')
      .where('id', 'in', [...failed])
      .execute();
    for (const { id } of stored) failed.delete(id);
    return nodes.filter((node) => failed.has(node.id));
  }

  private hasLeftRoot(update: {
    nodeId: string;
    rootId: string;
    revision: string;
  }): boolean {
    const last = this.leftRoots.get(`${update.nodeId}.${update.rootId}`);
    return last !== undefined && BigInt(update.revision) <= last;
  }

  public async syncServerNodeUpdate(update: SyncNodeUpdateData) {
    if (this.hasLeftRoot(update)) return;
    let lastError: unknown;
    for (let count = 0; count < UPDATE_RETRIES_LIMIT; count++) {
      try {
        const existingNode = await this.workspace.database
          .selectFrom('nodes')
          .where('id', '=', update.nodeId)
          .selectAll()
          .executeTakeFirst();

        if (!existingNode) {
          const result = await this.tryCreateMissingNode(update);
          if (result) {
            return;
          }
        } else {
          if (BigInt(existingNode.server_revision) >= BigInt(update.revision)) {
            return;
          }
          // An edit from here is in the row, and not in the state yet.
          const edit = await this.settleNodeEdit(update.nodeId);
          if (edit === 'waiting')
            throw new MissingNodeStateError(update.nodeId);
          if (edit === 'settled') continue;
          const result = await this.tryUpdateServerNode(existingNode, update);
          if (result) {
            return;
          }
        }
      } catch (error) {
        if (error instanceof MissingNodeStateError) {
          throw error;
        }

        lastError = error;
        debug(`Failed to update node ${update.id}: ${error}`);
      }
    }
    // The synchronizer checkpoints only the successfully applied prefix.
    throw new Error('Node update retries exhausted.', { cause: lastError });
  }

  /**
   * Creates the node an update is for. The update can be a change to a node
   * that was here once: one deleted on this device, whose deletion never
   * reached the server. That node is asked for whole, as it is on the server.
   */
  private async tryCreateMissingNode(
    update: SyncNodeUpdateData
  ): Promise<boolean> {
    const deleted = await this.workspace.database
      .selectFrom('tombstones')
      .select('id')
      .where('id', '=', update.nodeId)
      .executeTakeFirst();

    if (!deleted) {
      try {
        return await this.tryCreateServerNode(update);
      } catch (error) {
        if (!(error instanceof IncompleteNodeError)) throw error;
      }
    } else if (
      (await queuedDeletions(this.workspace.database)).has(update.nodeId)
    ) {
      // It stays deleted. Should the server refuse that, the state is asked
      // for again, because the one here does not include this update.
      if (this.workspace.fetchesNodeStates) {
        await this.workspace.database
          .deleteFrom('node_states')
          .where('id', '=', update.nodeId)
          .execute();
      }
      return true;
    }

    let node: ServerNodeCreation | undefined;
    try {
      node = (await this.fetchServerNodes([update.nodeId]))[0];
    } catch (error) {
      debug(`Could not ask for node ${update.nodeId}: ${error}`);
      throw new MissingNodeStateError(update.nodeId);
    }

    // The server answered without it: it is gone, or this user may not read
    // it. The stream must not wait for it.
    if (!node) return true;
    const isCreated = await this.tryCreateServerNode(
      node,
      undefined,
      undefined,
      true
    );
    // An update too large for that answer is not in it, and still applies.
    return isCreated && BigInt(node.revision) >= BigInt(update.revision);
  }

  /**
   * Brings back what was deleted here and is still on the server, so that it
   * can be seen, and deleted again. Earlier versions could lose a deletion on
   * its way. Once for each start is enough.
   */
  public async restoreMissedDeletions(): Promise<void> {
    if (this.missedDeletions !== 'unchecked') return;
    this.missedDeletions = 'checking';

    try {
      const tombstones = await this.workspace.database
        .selectFrom('tombstones')
        .select('id')
        .where('id', 'not in', (eb) => eb.selectFrom('nodes').select('id'))
        // The ones of reactions are made of two parts.
        .where('id', 'not like', '%-%')
        .execute();
      const queued = await queuedDeletions(this.workspace.database);
      const ids = tombstones
        .map(({ id }) => id)
        .filter((id) => !queued.has(id));

      for (let i = 0; i < ids.length; i += nodeCatchUpPageSize) {
        const nodes = await this.fetchServerNodes(
          ids.slice(i, i + nodeCatchUpPageSize)
        );
        for (const node of nodes) {
          try {
            await this.tryCreateServerNode(node, undefined, undefined, true);
          } catch (error) {
            debug(`Could not restore node ${node.nodeId}: ${error}`);
          }
        }
      }
      this.missedDeletions = 'checked';
    } catch (error) {
      debug(`Could not look for missed deletions: ${error}`);
      this.missedDeletions = 'unchecked';
    }
  }

  /**
   * Asks for nodes this device does not hold, each made of all its updates.
   * The server leaves out what is gone and what this user may not read. With
   * `onUnreadable`, one that cannot be put together does not stop the others.
   */
  private async fetchServerNodes(
    ids: string[],
    onUnreadable?: (id: string) => void
  ): Promise<ServerNodeCreation[]> {
    const updates = new Map<string, NodeCatchUpUpdate[]>(
      ids.map((id) => [id, []])
    );
    let isComplete = false;
    while (!isComplete) {
      const nodes: NodeCatchUpRequest[] = ids.map((id) => ({
        id,
        after: updates.get(id)!.at(-1)?.revision ?? '0',
      }));
      const answer = await this.requestNodeCatchUp(nodes);
      for (const update of answer) {
        updates.get(update.nodeId)?.push(update);
      }
      // An answer is limited in size, so only an empty one is the end.
      isComplete = answer.length === 0;
    }

    const build = (all: NodeCatchUpUpdate[]): ServerNodeCreation[] => {
      const last = all.at(-1);
      if (!last) return [];
      const data = mergeUpdates(all.map(({ data }) => decodeState(data)));
      if (!new YDoc(data).getObject<Partial<NodeAttributes>>().type) return [];
      const [first] = all
        .flatMap((update) => [update, ...(update.mergedUpdates ?? [])])
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      const isChanged = first!.id !== last.id;
      return [
        {
          ...last,
          data: encodeState(data),
          createdAt: first!.createdAt,
          createdBy: first!.createdBy,
          updatedAt: isChanged ? last.createdAt : null,
          updatedBy: isChanged ? last.createdBy : null,
          mergedUpdates: null,
        },
      ];
    };
    return [...updates].flatMap(([id, all]) => {
      try {
        return build(all);
      } catch (error) {
        if (!onUnreadable) throw error;
        debug(`Could not read node ${id}: ${error}`);
        onUnreadable(id);
        return [];
      }
    });
  }

  private async tryCreateServerNode(
    update: ServerNodeCreation,
    canContinue?: () => boolean,
    canPublish?: (id: string) => boolean,
    isRestored = false
  ): Promise<boolean> {
    const ydoc = new YDoc(update.data);
    const attributes = ydoc.getObject<NodeAttributes>();
    if (!attributes.type) throw new IncompleteNodeError();
    const created = await this.workspace.database
      .transaction()
      .execute(async (trx) => {
        if (canContinue) {
          const deleted = await trx
            .selectFrom('tombstones')
            .select('id')
            .where('id', '=', update.nodeId)
            .executeTakeFirst();
          if (deleted || !canContinue()) return null;
        }
        if (isRestored) {
          // It can have come back, and been deleted again, in the meantime.
          const isHere = await trx
            .selectFrom('nodes')
            .select('id')
            .where('id', '=', update.nodeId)
            .executeTakeFirst();
          if (isHere || (await queuedDeletions(trx)).has(update.nodeId))
            return null;
          await clearDeletedNode(trx, update.nodeId);
        }
        const node = await this.writeServerNodeCreation(
          trx,
          update,
          ydoc,
          attributes
        );
        if (canContinue && !canContinue())
          throw new Error('Synchronization scope changed.');
        return node;
      });
    if (!created) return false;
    if (canPublish) {
      const visible = await this.currentAheadRows([created]);
      if (!visible.has(update.nodeId) || !canPublish(update.nodeId))
        return false;
    }
    this.publishServerNodeCreation(created);
    await this.workspace.nodeCounters.checkCountersForCreatedNode(
      created.createdNode,
      created.createdNodeReferences
    );
    return true;
  }

  /**
   * Commits a bounded prefix of fresh non-message nodes. Existing nodes,
   * local deletions and messages keep their ordinary single-update path.
   * A failed transaction leaves the cursor untouched and lets that path
   * retry the first item, preserving progress through a failing batch.
   */
  public async trySyncServerNodeCreateBatch(
    updates: ServerNodeCreation[],
    canContinue: () => boolean,
    canPublish?: (id: string) => boolean
  ): Promise<number> {
    const candidates: ServerNodeCreation[] = [];
    const ids = new Set<string>();
    let bytes = 0;
    for (const update of updates.slice(0, MAX_CREATE_BATCH)) {
      bytes += update.data.length;
      if (
        bytes > MAX_CREATE_BATCH_BYTES ||
        ids.has(update.nodeId) ||
        getIdType(update.nodeId) === IdType.Message
      )
        break;
      ids.add(update.nodeId);
      candidates.push(update);
    }
    if (candidates.length < 2 || !canContinue()) return 0;
    if (candidates.some((update) => this.hasLeftRoot(update))) return 0;

    let created: CreatedServerNode[];
    try {
      const existing = await this.workspace.database
        .selectFrom('nodes')
        .select('id')
        .where('id', 'in', [...ids])
        .execute();
      const existingIds = new Set(existing.map((node) => node.id));
      const firstExisting = candidates.findIndex((update) =>
        existingIds.has(update.nodeId)
      );
      if (firstExisting !== -1) candidates.splice(firstExisting);
      if (candidates.length < 2 || !canContinue()) return 0;

      created = await this.workspace.database
        .transaction()
        .execute(async (trx) => {
          const candidateIds = candidates.map((update) => update.nodeId);
          // Recheck under the write connection: a local edit or deletion can
          // have arrived while the batch was waiting for its turn.
          const present = await trx
            .selectFrom('nodes')
            .select('id')
            .where('id', 'in', candidateIds)
            .executeTakeFirst();
          const deleted = await trx
            .selectFrom('tombstones')
            .select('id')
            .where('id', 'in', candidateIds)
            .executeTakeFirst();
          if (present || deleted || !canContinue()) return [];

          const result: CreatedServerNode[] = [];
          for (const update of candidates) {
            if (!canContinue())
              throw new Error('Synchronization scope changed.');
            const ydoc = new YDoc(update.data);
            const attributes = ydoc.getObject<NodeAttributes>();
            if (attributes.type === 'message')
              throw new Error('Message requires ordinary synchronization.');
            result.push(
              await this.writeServerNodeCreation(trx, update, ydoc, attributes)
            );
          }
          if (!canContinue()) throw new Error('Synchronization scope changed.');
          return result;
        });
    } catch (error) {
      debug(`Batch creation failed; using ordinary synchronization: ${error}`);
      return 0;
    }

    // A committed batch is durable before subscribers see any of its nodes.
    // One subscriber failure must not hide the remaining committed events.
    const visible =
      canPublish && created.length
        ? await this.currentAheadRows(created)
        : undefined;
    for (const node of created) {
      if (
        canPublish &&
        (!visible?.has(node.createdNode.id) || !canPublish(node.createdNode.id))
      )
        continue;
      try {
        this.publishServerNodeCreation(node);
      } catch (error) {
        debug(
          `Failed to publish created node ${node.createdNode.id}: ${error}`
        );
      }
    }
    return created.length;
  }

  // Recheck only speculative commits. Ordinary stream batches retain their
  // existing publication path and do not pay for this extra read.
  private async currentAheadRows(created: CreatedServerNode[]) {
    const rows = await this.workspace.database
      .selectFrom('nodes')
      .select(['id', 'root_id', 'server_revision', 'local_revision'])
      .where(
        'id',
        'in',
        created.map((item) => item.createdNode.id)
      )
      .execute();
    const current = new Map(rows.map((row) => [row.id, row]));
    return new Set(
      created.flatMap(({ createdNode: node }) => {
        const row = current.get(node.id);
        return row &&
          row.root_id === node.root_id &&
          row.server_revision === node.server_revision &&
          row.local_revision === node.local_revision
          ? [node.id]
          : [];
      })
    );
  }

  private async writeServerNodeCreation(
    trx: Transaction<WorkspaceDatabaseSchema>,
    update: ServerNodeCreation,
    ydoc: YDoc,
    attributes: NodeAttributes
  ): Promise<CreatedServerNode> {
    const model = getNodeModel(attributes.type);
    const mentions = model.extractMentions(update.nodeId, attributes);
    const nodeReferencesToCreate = mentions.map((mention) => ({
      node_id: update.nodeId,
      reference_id: mention.target,
      inner_id: mention.id,
      type: 'mention',
      created_at: update.createdAt,
      created_by: update.createdBy,
    }));

    const createdNode = await trx
      .insertInto('nodes')
      .returningAll()
      .values({
        id: update.nodeId,
        root_id: update.rootId,
        attributes: JSON.stringify(attributes),
        created_at: update.createdAt,
        created_by: update.createdBy,
        updated_at: update.updatedAt,
        updated_by: update.updatedBy,
        local_revision: '0',
        server_revision: update.revision,
        has_document:
          update.hasDocument == null ? null : Number(update.hasDocument),
      })
      .executeTakeFirst();

    if (!createdNode) {
      throw new Error('Failed to create node');
    }

    if (!this.workspace.fetchesNodeStates) {
      // This server cannot hand a state back on request, so the only copy
      // is the one kept here. Keep it, exactly as before this change.
      await trx
        .insertInto('node_states')
        .values({
          id: update.nodeId,
          revision: update.revision,
          state: ydoc.getState(),
        })
        .onConflict((cb) => cb.doNothing())
        .execute();
    }

    let createdNodeReferences: SelectNodeReference[] = [];
    if (nodeReferencesToCreate.length > 0) {
      createdNodeReferences = await trx
        .insertInto('node_references')
        .values(nodeReferencesToCreate)
        .returningAll()
        .execute();
    }

    return { createdNode, createdNodeReferences };
  }

  private publishServerNodeCreation({
    createdNode,
    createdNodeReferences,
  }: CreatedServerNode): void {
    debug(`Created node ${createdNode.id} with type ${createdNode.type}`);

    eventBus.publish({
      type: 'node.created',
      workspace: {
        workspaceId: this.workspace.workspaceId,
        userId: this.workspace.userId,
        accountId: this.workspace.accountId,
      },
      node: mapNode(createdNode),
    });

    for (const createdNodeReference of createdNodeReferences) {
      eventBus.publish({
        type: 'node.reference.created',
        workspace: {
          workspaceId: this.workspace.workspaceId,
          userId: this.workspace.userId,
          accountId: this.workspace.accountId,
        },
        nodeReference: mapNodeReference(createdNodeReference),
      });
    }
  }

  /** Null when the server has no state for the node: there is nothing to do. */
  private async prepareServerNodeUpdate(
    existingNode: SelectNode,
    update: SyncNodeUpdateData
  ) {
    const lookup = await this.readNodeState(existingNode.id);
    if (lookup.status === 'unreachable') {
      // The change is to a state this device does not hold and could not ask
      // for. Applying it to an empty document would replace the node with the
      // change alone, so stop and let the stream try again.
      throw new MissingNodeStateError(existingNode.id);
    }

    if (lookup.status === 'absent') {
      // The server answered and has no state for this node: it has been
      // deleted, or this user may no longer read it. Either way its tombstone
      // or its lost collaboration is on the way, and holding the stream here
      // would stop every other node in the space behind one that is gone.
      debug(
        `Skipping update for node ${existingNode.id}: the server has no state for it`
      );
      return null;
    }

    const nodeState = lookup.state;

    const nodeUpdates = await this.workspace.database
      .selectFrom('node_updates')
      .selectAll()
      .where('node_id', '=', existingNode.id)
      .orderBy('id', 'asc')
      .execute();

    const ydoc = new YDoc(nodeState.state);
    ydoc.applyUpdate(update.data);

    const serverState = ydoc.getState();

    for (const nodeUpdate of nodeUpdates) {
      if (nodeUpdate.id === update.id) {
        continue;
      }

      ydoc.applyUpdate(nodeUpdate.data);
    }

    const attributes = ydoc.getObject<NodeAttributes>();
    const localRevision = BigInt(existingNode.local_revision) + BigInt(1);

    const model = getNodeModel(attributes.type);

    const beforeAttributes = JSON.parse(existingNode.attributes);
    const beforeMentions = model.extractMentions(
      existingNode.id,
      beforeAttributes
    );
    const afterMentions = model.extractMentions(existingNode.id, attributes);
    const mentionChanges = checkMentionChanges(beforeMentions, afterMentions);

    const mergedUpdateIds = update.mergedUpdates?.map((u) => u.id) ?? [];
    const updatesToDelete = [update.id, ...mergedUpdateIds];

    return {
      existingNode,
      update,
      nodeState,
      attributes,
      localRevision,
      serverState,
      updatesToDelete,
      mentionChanges,
    };
  }

  private async writeServerNodeUpdate(
    trx: Transaction<WorkspaceDatabaseSchema>,
    {
      existingNode,
      update,
      nodeState,
      attributes,
      localRevision,
      serverState,
      updatesToDelete,
      mentionChanges,
    }: PreparedNodeUpdate
  ) {
    const updatedNode = await trx
      .updateTable('nodes')
      .returningAll()
      .set({
        attributes: JSON.stringify(attributes),
        updated_at: update.createdAt,
        updated_by: update.createdBy,
        local_revision: localRevision.toString(),
        server_revision: update.revision,
        root_id: update.rootId,
        has_document:
          update.hasDocument == null
            ? existingNode.has_document
            : Number(update.hasDocument),
      })
      .where('id', '=', existingNode.id)
      .where('local_revision', '=', existingNode.local_revision)
      .executeTakeFirst();

    if (!updatedNode) {
      throw new Error('Failed to update node');
    }

    const upsertedState = await trx
      .insertInto('node_states')
      .returningAll()
      .values({
        id: existingNode.id,
        revision: update.revision,
        state: serverState,
      })
      .onConflict((cb) =>
        cb
          .doUpdateSet({
            revision: update.revision,
            state: serverState,
          })
          .where('revision', '=', nodeState.revision)
      )
      .executeTakeFirst();

    if (!upsertedState) {
      throw new Error('Failed to update node state');
    }

    if (updatesToDelete.length > 0) {
      await trx
        .deleteFrom('node_updates')
        .where('id', 'in', updatesToDelete)
        .execute();
    }

    const { createdNodeReferences, deletedNodeReferences } =
      await applyMentionUpdates(
        trx,
        existingNode.id,
        update.createdBy,
        update.createdAt,
        mentionChanges
      );

    return { updatedNode, createdNodeReferences, deletedNodeReferences };
  }

  private publishNodeUpdate({
    updatedNode,
    createdNodeReferences,
    deletedNodeReferences,
  }: Awaited<ReturnType<NodeService['writeServerNodeUpdate']>>): void {
    debug(`Updated node ${updatedNode.id} with type ${updatedNode.type}`);

    eventBus.publish({
      type: 'node.updated',
      workspace: {
        workspaceId: this.workspace.workspaceId,
        userId: this.workspace.userId,
        accountId: this.workspace.accountId,
      },
      node: mapNode(updatedNode),
    });

    for (const createdNodeReference of createdNodeReferences) {
      eventBus.publish({
        type: 'node.reference.created',
        workspace: {
          workspaceId: this.workspace.workspaceId,
          userId: this.workspace.userId,
          accountId: this.workspace.accountId,
        },
        nodeReference: mapNodeReference(createdNodeReference),
      });
    }

    for (const deletedNodeReference of deletedNodeReferences) {
      eventBus.publish({
        type: 'node.reference.deleted',
        workspace: {
          workspaceId: this.workspace.workspaceId,
          userId: this.workspace.userId,
          accountId: this.workspace.accountId,
        },
        nodeReference: mapNodeReference(deletedNodeReference),
      });
    }
  }

  private async tryUpdateServerNode(
    existingNode: SelectNode,
    update: SyncNodeUpdateData
  ): Promise<boolean> {
    const prepared = await this.prepareServerNodeUpdate(existingNode, update);
    if (!prepared) return true;
    const written = await this.workspace.database
      .transaction()
      .execute((trx) => this.writeServerNodeUpdate(trx, prepared));
    this.publishNodeUpdate(written);

    if (written.updatedNode.root_id !== existingNode.root_id)
      await this.workspace.synchronizer.moveOpenDocument(
        written.updatedNode.id
      );

    return true;
  }

  /**
   * Commits changes to several rows at once: a change to a whole column is one
   * update per row, and a transaction for each takes minutes. Anything but a
   * plain change to a row held here ends the batch and keeps its ordinary
   * path, as does the whole batch when something else changed a row meanwhile.
   */
  public async trySyncServerNodeUpdateBatch(
    updates: SyncNodeUpdateData[],
    canContinue: () => boolean
  ): Promise<number> {
    const candidates: SyncNodeUpdateData[] = [];
    const ids = new Set<string>();
    for (const update of updates) {
      if (
        ids.has(update.nodeId) ||
        getIdType(update.nodeId) !== IdType.Record ||
        this.hasLeftRoot(update)
      )
        break;
      ids.add(update.nodeId);
      candidates.push(update);
    }
    if (candidates.length < 2 || !canContinue()) return 0;

    let written;
    try {
      const edits = await listNodeEdits(this.workspace.database, [...ids]);
      for (const { nodeId } of edits)
        if ((await this.settleNodeEdit(nodeId)) === 'waiting') return 0;
      const rows = await this.workspace.database
        .selectFrom('nodes')
        .selectAll()
        .where('id', 'in', [...ids])
        .execute();
      const held = new Map(rows.map((row) => [row.id, row]));
      const prepared: PreparedNodeUpdate[] = [];
      for (const update of candidates) {
        const row = held.get(update.nodeId);
        if (
          !row ||
          row.root_id !== update.rootId ||
          BigInt(row.server_revision) >= BigInt(update.revision)
        )
          break;
        const item = await this.prepareServerNodeUpdate(row, update);
        if (!item) break;
        prepared.push(item);
      }
      if (prepared.length < 2 || !canContinue()) return 0;

      written = await this.workspace.database
        .transaction()
        .execute(async (trx) => {
          const result = [];
          for (const item of prepared)
            result.push(await this.writeServerNodeUpdate(trx, item));
          if (!canContinue()) throw new Error('Synchronization scope changed.');
          return result;
        });
    } catch (error) {
      debug(`Batch update failed; using ordinary synchronization: ${error}`);
      return 0;
    }

    for (const node of written) {
      try {
        this.publishNodeUpdate(node);
      } catch (error) {
        debug(`Failed to publish node ${node.updatedNode.id}: ${error}`);
      }
    }
    return written.length;
  }

  /**
   * Gives nodes the root they were moved to, for a user who may read that
   * root too. What was written here and not sent stays with them. A node that
   * has the next root already came from there first.
   */
  private async moveServerNodes(
    ids: string[],
    rootId: string,
    nextRootId: string
  ): Promise<void> {
    const moved = await this.workspace.database
      .transaction()
      .execute(async (trx) => {
        // One deleted here keeps its row in case the server refuses that.
        await trx
          .updateTable('tombstones')
          .set({
            data: sql<string>`json_set(data, '$.root_id', ${nextRootId})`,
          })
          .where('id', 'in', ids)
          .execute();
        for (const table of ['node_interactions', 'node_reactions'] as const)
          await trx
            .updateTable(table)
            .set({ root_id: nextRootId })
            .where('node_id', 'in', ids)
            .execute();
        return trx
          .updateTable('nodes')
          .set({
            root_id: nextRootId,
            local_revision: sql<string>`local_revision + 1`,
          })
          .where('id', 'in', ids)
          .where('root_id', '=', rootId)
          .returningAll()
          .execute();
      });

    for (const node of moved) {
      eventBus.publish({
        type: 'node.updated',
        workspace: {
          workspaceId: this.workspace.workspaceId,
          userId: this.workspace.userId,
          accountId: this.workspace.accountId,
        },
        node: mapNode(node),
      });
      await this.workspace.synchronizer.moveOpenDocument(node.id);
    }
  }

  private noteServerNodeDelete(tombstone: SyncNodeTombstoneData): void {
    // A reply taken before this delete must not resurrect an absent row.
    this.workspace.databaseAhead?.stop(tombstone.rootId, tombstone.id);
    this.workspace.nodeAhead?.noteDeleted(tombstone.id);
    this.workspace.fileAhead?.noteDeleted(tombstone.id);
    if (tombstone.nodeRevision)
      this.leftRoots.set(
        `${tombstone.id}.${tombstone.rootId}`,
        BigInt(tombstone.nodeRevision)
      );
  }

  /**
   * Applies tombstones in one transaction, as a moved database can bring
   * thousands. Returns how many it applied, or zero to have them applied one
   * at a time.
   */
  public async trySyncServerNodeDeleteBatch(
    tombstones: SyncNodeTombstoneData[],
    canContinue: () => boolean
  ): Promise<number> {
    const { rootId, movedToRootId } = tombstones[0]!;
    const end = tombstones.findIndex(
      (tombstone) => tombstone.movedToRootId !== movedToRootId
    );
    const batch = end === -1 ? tombstones : tombstones.slice(0, end);
    if (batch.length < 2 || !canContinue()) return 0;

    batch.forEach((tombstone) => this.noteServerNodeDelete(tombstone));
    if (movedToRootId) {
      await this.moveServerNodes(
        batch.map((tombstone) => tombstone.id),
        rootId,
        movedToRootId
      );
      return batch.length;
    }

    let doubtful: DoubtfulDeletion[];
    try {
      doubtful = await this.deleteServerNodes(batch);
    } catch (error) {
      debug(`Batch deletion failed; using ordinary deletion: ${error}`);
      return 0;
    }
    await this.deleteGoneNodes(doubtful);
    return batch.length;
  }

  public async syncServerNodeDelete(tombstone: SyncNodeTombstoneData) {
    this.noteServerNodeDelete(tombstone);
    if (tombstone.movedToRootId) {
      await this.moveServerNodes(
        [tombstone.id],
        tombstone.rootId,
        tombstone.movedToRootId
      );
      return;
    }

    debug(
      `Applying server delete transaction ${tombstone.id} for node ${tombstone.id}`
    );

    await this.deleteGoneNodes(await this.deleteServerNodes([tombstone]));
  }

  /**
   * Deletes nodes in one transaction. Leaves out, and returns, those that are
   * held here in a later revision than the one that was deleted, unless
   * `gone` names that revision: the server was asked, and no longer has it.
   */
  private async deleteServerNodes(
    tombstones: SyncNodeTombstoneData[],
    gone = new Map<string, string>()
  ): Promise<DoubtfulDeletion[]> {
    const { deletions, doubtful } = await this.workspace.database
      .transaction()
      .execute(async (trx) => {
        const deletions: ServerNodeDeletion[] = [];
        const doubtful: DoubtfulDeletion[] = [];
        for (const tombstone of tombstones) {
          const { id, rootId, nodeRevision } = tombstone;
          const held = await trx
            .selectFrom('nodes')
            .select(['root_id', 'server_revision as revision'])
            .where('id', '=', id)
            .executeTakeFirst();
          if (
            nodeRevision &&
            held?.root_id === rootId &&
            BigInt(held.revision) > BigInt(nodeRevision) &&
            gone.get(id) !== held.revision
          ) {
            doubtful.push({ tombstone, heldRevision: held.revision });
            continue;
          }
          const deletion = await this.writeServerNodeDeletion(
            trx,
            tombstone,
            held
          );
          if (deletion) deletions.push(deletion);
        }
        return { deletions, doubtful };
      });

    const kept = new Set(doubtful.map(({ tombstone }) => tombstone));
    for (const tombstone of tombstones)
      if (!kept.has(tombstone))
        this.workspace.archives?.noteDeleted(tombstone.id);
    for (const deletion of deletions)
      await this.finishServerNodeDeletion(deletion);
    return doubtful;
  }

  /**
   * A tombstone can arrive after the node has come back, and is out of date
   * then. The revisions alone do not tell: combining older updates gave some
   * a later revision than their node, and with it its tombstone, has. So the
   * server is asked, and only what it no longer has is deleted.
   */
  private async deleteGoneNodes(doubtful: DoubtfulDeletion[]): Promise<void> {
    for (let i = 0; i < doubtful.length; i += nodeCatchUpPageSize) {
      let page = doubtful.slice(i, i + nodeCatchUpPageSize);
      while (page.length > 0) {
        const updates = await this.requestNodeCatchUp(
          page.map(({ tombstone }) => ({
            id: tombstone.id,
            after: tombstone.nodeRevision!,
          }))
        );
        // What is still there has an update later than the one that was
        // deleted. An answer is limited in size, so only an empty one says
        // that the rest is gone.
        const there = new Set(updates.map(({ nodeId }) => nodeId));
        page =
          there.size > 0
            ? page.filter(({ tombstone }) => !there.has(tombstone.id))
            : await this.deleteServerNodes(
                page.map(({ tombstone }) => tombstone),
                new Map(
                  page.map((item) => [item.tombstone.id, item.heldRevision])
                )
              );
      }
    }
  }

  private async writeServerNodeDeletion(
    trx: Transaction<WorkspaceDatabaseSchema>,
    tombstone: SyncNodeTombstoneData,
    held: { root_id: string; revision: string } | undefined
  ): Promise<ServerNodeDeletion | null> {
    // It is gone from a root it has left, and here from the one it is in. A
    // node the server has not sent yet has the root this device gave it. That
    // is the wrong one when its parent had moved, so it says nothing.
    if (
      held &&
      held.root_id !== tombstone.rootId &&
      BigInt(held.revision) !== 0n
    )
      return null;

    const deletedNode = await trx
      .deleteFrom('nodes')
      .returningAll()
      .where('id', '=', tombstone.id)
      .executeTakeFirst();

    // Where it can be restored, what was written here is still sent, to come
    // back with it. Anywhere else the server would only refuse it. Values that
    // the person was still to choose are never sent. They stay if the person
    // deleted it here themselves: they can choose once it is restored.
    const isSent = this.workspace.account.server.keepsDeleted;
    const values =
      deletedNode || !isSent ? await takeKeptValues(trx, tombstone.id) : [];
    const isKept =
      !!deletedNode &&
      ((await dropQueuedChanges(trx, tombstone.id, isSent)) ||
        values.length > 0);
    if (
      isKept ||
      (deletedNode && (await hasUnsentWriting(trx, tombstone.id)))
    ) {
      await keepUndoneChange(trx, {
        type: 'node.gone',
        node: withKeptValues(mapNode(deletedNode), values),
        content: await readDocumentContent(trx, tombstone.id),
        ...(!isKept && { isWaiting: true }),
      });
    }
    const isUndone =
      !!deletedNode &&
      tombstone.deletedBy === this.workspace.userId &&
      this.unsurelyUndone.has(tombstone.id);
    if (isUndone)
      await keepUndoneChange(trx, {
        type: 'node.undelete',
        node: mapNode(deletedNode),
      });
    const isStillSent = isSent && (await isUploading(trx, tombstone.id));

    const deletedCollaborations = await trx
      .deleteFrom('collaborations')
      .where('node_id', '=', tombstone.id)
      .returningAll()
      .execute();

    await deleteNodeRelations(trx, tombstone.id, isStillSent);

    return deletedNode
      ? {
          deletedNode,
          deletedCollaborations,
          isKept: isKept || isUndone,
          isStillSent,
        }
      : null;
  }

  private async finishServerNodeDeletion({
    deletedNode,
    deletedCollaborations,
    isKept,
    isStillSent,
  }: ServerNodeDeletion): Promise<void> {
    this.unsurelyUndone.delete(deletedNode.id);
    if (isKept) {
      eventBus.publish({
        type: 'kept.values.changed',
        userId: this.workspace.userId,
      });
      eventBus.publish({
        type: 'undone.changes.added',
        userId: this.workspace.userId,
      });
    }

    await this.workspace.nodeCounters.checkCountersForDeletedNode(deletedNode);

    if (deletedNode.type === 'file') {
      if (!isStillSent) await this.workspace.files.deleteFile(deletedNode);

      const deletedUpload = isStillSent
        ? undefined
        : await this.workspace.database
            .deleteFrom('uploads')
            .where('file_id', '=', deletedNode.id)
            .returningAll()
            .executeTakeFirst();

      if (deletedUpload) {
        eventBus.publish({
          type: 'upload.deleted',
          workspace: {
            workspaceId: this.workspace.workspaceId,
            userId: this.workspace.userId,
            accountId: this.workspace.accountId,
          },
          upload: mapUpload(deletedUpload),
        });
      }

      const updatedDownloads = await this.workspace.database
        .updateTable('downloads')
        .set({
          status: DownloadStatus.Failed,
          error_code: 'file_deleted',
          error_message: 'File has been deleted',
        })
        .where('file_id', '=', deletedNode.id)
        .where('status', 'in', [
          DownloadStatus.Pending,
          DownloadStatus.Downloading,
        ])
        .returningAll()
        .execute();

      if (updatedDownloads.length > 0) {
        for (const updatedDownload of updatedDownloads) {
          eventBus.publish({
            type: 'download.updated',
            workspace: {
              workspaceId: this.workspace.workspaceId,
              userId: this.workspace.userId,
              accountId: this.workspace.accountId,
            },
            download: mapDownload(updatedDownload),
          });
        }
      }
    }

    eventBus.publish({
      type: 'node.deleted',
      workspace: {
        workspaceId: this.workspace.workspaceId,
        userId: this.workspace.userId,
        accountId: this.workspace.accountId,
      },
      node: mapNode(deletedNode),
    });

    for (const deletedCollaboration of deletedCollaborations) {
      eventBus.publish({
        type: 'collaboration.deleted',
        workspace: {
          workspaceId: this.workspace.workspaceId,
          userId: this.workspace.userId,
          accountId: this.workspace.accountId,
        },
        nodeId: deletedCollaboration.node_id,
      });
    }
  }

  public async revertNodeCreate(mutation: CreateNodeMutationData) {
    const { deletedNode, deletedCollaborations } = await this.workspace.database
      .transaction()
      .execute(async (tx) => {
        const deletedNode = await tx
          .deleteFrom('nodes')
          .where('id', '=', mutation.nodeId)
          .returningAll()
          .executeTakeFirst();

        if (deletedNode) {
          await dropQueuedChanges(tx, mutation.nodeId);
          await keepUndoneChange(tx, {
            type: 'node.create',
            node: mapNode(deletedNode),
            content: await readDocumentContent(tx, mutation.nodeId),
          });
        }

        const deletedCollaborations = await tx
          .deleteFrom('collaborations')
          .where('node_id', '=', mutation.nodeId)
          .returningAll()
          .execute();

        await deleteNodeRelations(tx, mutation.nodeId);

        return { deletedNode, deletedCollaborations };
      });

    if (!deletedNode) {
      return;
    }

    if (deletedNode.type === 'file') {
      this.workspace.files.deleteFile(deletedNode);
    }

    eventBus.publish({
      type: 'node.deleted',
      workspace: {
        workspaceId: this.workspace.workspaceId,
        userId: this.workspace.userId,
        accountId: this.workspace.accountId,
      },
      node: mapNode(deletedNode),
    });

    for (const deletedCollaboration of deletedCollaborations) {
      eventBus.publish({
        type: 'collaboration.deleted',
        workspace: {
          workspaceId: this.workspace.workspaceId,
          userId: this.workspace.userId,
          accountId: this.workspace.accountId,
        },
        nodeId: deletedCollaboration.node_id,
      });
    }
  }

  public async revertNodeUpdate(mutation: UpdateNodeMutationData) {
    for (let count = 0; count < UPDATE_RETRIES_LIMIT; count++) {
      const result = await this.tryRevertNodeUpdate(mutation);

      if (result) {
        return;
      }
    }

    throw new Error(`Could not revert the update of node ${mutation.nodeId}`);
  }

  private async tryRevertNodeUpdate(
    mutation: UpdateNodeMutationData
  ): Promise<boolean> {
    if ((await this.settleNodeEdit(mutation.nodeId)) === 'waiting')
      throw new MissingNodeStateError(mutation.nodeId);

    const node = await this.workspace.database
      .selectFrom('nodes')
      .selectAll()
      .where('id', '=', mutation.nodeId)
      .executeTakeFirst();

    if (!node) {
      await deleteNodeRelations(this.workspace.database, mutation.nodeId);
      return true;
    }

    const updateRow = await this.workspace.database
      .selectFrom('node_updates')
      .selectAll()
      .where('id', '=', mutation.updateId)
      .executeTakeFirst();

    if (!updateRow) {
      return true;
    }

    const nodeUpdates = await this.workspace.database
      .selectFrom('node_updates')
      .selectAll()
      .where('node_id', '=', mutation.nodeId)
      .orderBy('id', 'asc')
      .execute();

    // A node that the server does not have yet is complete in its updates. Any
    // other would lose the rest of its attributes without its state.
    let state: Uint8Array | undefined;
    if (BigInt(node.server_revision) !== BigInt(0)) {
      const lookup = await this.readNodeState(mutation.nodeId);
      if (lookup.status !== 'found') {
        throw new MissingNodeStateError(mutation.nodeId);
      }
      state = lookup.state.state;
    }

    const ydoc = new YDoc(state);
    for (const nodeUpdate of nodeUpdates) {
      if (nodeUpdate.id === mutation.updateId) {
        continue;
      }

      if (nodeUpdate.data) {
        ydoc.applyUpdate(nodeUpdate.data);
      }
    }

    const attributes = ydoc.getObject<NodeAttributes>();
    const model = getNodeModel(attributes.type);
    const localRevision = BigInt(node.local_revision) + BigInt(1);

    const beforeAttributes = JSON.parse(node.attributes);
    const beforeMentions = model.extractMentions(node.id, beforeAttributes);
    const afterMentions = model.extractMentions(node.id, attributes);
    const mentionChanges = checkMentionChanges(beforeMentions, afterMentions);

    const { updatedNode, createdNodeReferences, deletedNodeReferences } =
      await this.workspace.database.transaction().execute(async (trx) => {
        const updatedNode = await trx
          .updateTable('nodes')
          .returningAll()
          .set({
            attributes: JSON.stringify(attributes),
            local_revision: localRevision.toString(),
          })
          .where('id', '=', mutation.nodeId)
          .where('local_revision', '=', node.local_revision)
          .executeTakeFirst();

        // It was changed in the meantime.
        if (!updatedNode) {
          return {
            updatedNode,
            createdNodeReferences: [],
            deletedNodeReferences: [],
          };
        }

        await trx
          .deleteFrom('node_updates')
          .where('id', '=', mutation.updateId)
          .execute();

        // A change that something later has replaced took nothing away.
        if (!isEqual(beforeAttributes, attributes)) {
          await keepUndoneChange(trx, {
            type: 'node.update',
            before: mapNode(updatedNode),
            after: mapNode(node),
          });
        }

        const { createdNodeReferences, deletedNodeReferences } =
          await applyMentionUpdates(
            trx,
            node.id,
            this.workspace.userId,
            mutation.createdAt,
            mentionChanges
          );

        return { updatedNode, createdNodeReferences, deletedNodeReferences };
      });

    if (updatedNode) {
      eventBus.publish({
        type: 'node.updated',
        workspace: {
          workspaceId: this.workspace.workspaceId,
          userId: this.workspace.userId,
          accountId: this.workspace.accountId,
        },
        node: mapNode(updatedNode),
      });

      for (const createdNodeReference of createdNodeReferences) {
        eventBus.publish({
          type: 'node.reference.created',
          workspace: {
            workspaceId: this.workspace.workspaceId,
            userId: this.workspace.userId,
            accountId: this.workspace.accountId,
          },
          nodeReference: mapNodeReference(createdNodeReference),
        });
      }

      for (const deletedNodeReference of deletedNodeReferences) {
        eventBus.publish({
          type: 'node.reference.deleted',
          workspace: {
            workspaceId: this.workspace.workspaceId,
            userId: this.workspace.userId,
            accountId: this.workspace.accountId,
          },
          nodeReference: mapNodeReference(deletedNodeReference),
        });
      }

      return true;
    }

    return false;
  }

  public async revertNodeDelete(mutation: DeleteNodeMutationData) {
    return this.bringBack(mutation.nodeId, (trx, node) =>
      keepUndoneChange(trx, { type: 'node.delete', node })
    );
  }

  /**
   * Takes back a deletion made here. True once the node is here again, and
   * false if the server has deleted it, and has to restore it.
   */
  public async undoDelete(nodeId: string): Promise<boolean> {
    const until = Date.now() + UNDO_WAIT;
    for (;;) {
      const deletion = await this.workspace.database
        .selectFrom('mutations')
        .select(['id', 'created_at'])
        .where('type', '=', 'node.delete')
        .where(sql<string>`json_extract(data, '$.nodeId')`, '=', nodeId)
        .executeTakeFirst();
      if (!deletion) {
        // The server may have refused it, which brings the node back too.
        const node = await this.workspace.database
          .selectFrom('nodes')
          .select('id')
          .where('id', '=', nodeId)
          .executeTakeFirst();
        return !!node;
      }

      const { id, created_at: createdAt } = deletion;
      if (this.workspace.mutations.withdraw({ id })) {
        const isUnsure = this.workspace.mutations.mayBeOnServer({
          id,
          createdAt,
        });
        try {
          const isBack = await this.bringBack(nodeId, async (trx) => {
            const removed = await trx
              .deleteFrom('mutations')
              .where('id', '=', id)
              .returning('id')
              .executeTakeFirst();
            if (!removed) throw new DeletionSentError();
          });
          if (!isBack) {
            // Someone else deleted it too, or it is here already.
            await this.workspace.database
              .deleteFrom('mutations')
              .where('id', '=', id)
              .execute();
            continue;
          }
        } catch (error) {
          if (error instanceof DeletionSentError) continue;
          this.workspace.mutations.putBack(id);
          throw error;
        }
        if (isUnsure) this.unsurelyUndone.add(nodeId);
        // Edits from before the deletion were waiting behind it, and what
        // others changed since then was not taken in.
        void this.workspace.mutations.scheduleSync();
        void this.catchUpNodes([nodeId]);
        return true;
      }

      // It is on its way, and only the answer tells what became of it.
      if (Date.now() > until)
        throw new MutationError(
          MutationErrorCode.Unknown,
          'The server has not answered yet, so this could not be undone. Once you are connected, you can restore it from Trash with your latest edits.'
        );
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  private async bringBack(
    nodeId: string,
    finish: (
      trx: Transaction<WorkspaceDatabaseSchema>,
      node: LocalNode
    ) => Promise<void>
  ) {
    const tombstone = await this.workspace.database
      .selectFrom('tombstones')
      .selectAll()
      .where('id', '=', nodeId)
      .executeTakeFirst();

    if (!tombstone) {
      return;
    }

    const deletedNode = JSON.parse(tombstone.data) as SelectNode;
    const lookup = await this.readNodeState(nodeId);

    const nodeUpdates = await this.workspace.database
      .selectFrom('node_updates')
      .selectAll()
      .where('node_id', '=', nodeId)
      .orderBy('id', 'asc')
      .execute();

    // Without its state, it comes back as it was when it was deleted.
    let attributes = JSON.parse(deletedNode.attributes) as NodeAttributes;
    // Nor does the state have an edit that still waits, and that is sent next.
    const edit = await findNodeEdit(this.workspace.database, nodeId);
    if (lookup.status === 'found' && !edit) {
      const ydoc = new YDoc(lookup.state.state);
      for (const nodeUpdate of nodeUpdates) {
        ydoc.applyUpdate(nodeUpdate.data);
      }
      attributes = ydoc.getObject<NodeAttributes>();
    }

    const createdNode = await this.workspace.database
      .transaction()
      .execute(async (trx) => {
        const createdNode = await trx
          .insertInto('nodes')
          .returningAll()
          .values({
            id: deletedNode.id,
            root_id: deletedNode.root_id,
            created_at: deletedNode.created_at,
            created_by: deletedNode.created_by,
            attributes: JSON.stringify(attributes),
            updated_at: deletedNode.updated_at,
            updated_by: deletedNode.updated_by,
            local_revision: deletedNode.local_revision,
            server_revision: deletedNode.server_revision,
          })
          .onConflict((b) => b.doNothing())
          .executeTakeFirst();

        if (!createdNode) {
          return undefined;
        }

        await trx.deleteFrom('tombstones').where('id', '=', nodeId).execute();

        await finish(trx, mapNode(createdNode));

        return createdNode;
      });

    if (createdNode) {
      eventBus.publish({
        type: 'node.created',
        workspace: {
          workspaceId: this.workspace.workspaceId,
          userId: this.workspace.userId,
          accountId: this.workspace.accountId,
        },
        node: mapNode(createdNode),
      });

      return true;
    }

    return false;
  }
}
