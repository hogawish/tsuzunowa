import AsyncLock from 'async-lock';
import { sql } from 'kysely';

import {
  STANDARD_STORAGE_LIMITS,
  TextStorageLimits,
} from '@colanode/client/lib/browser-storage';
import { eventBus } from '@colanode/client/lib/event-bus';
import { saveRecordResults } from '@colanode/client/lib/record-results';
import { filesOnOpenCursorKey } from '@colanode/client/services/workspaces/file-ahead-service';
import { Synchronizer } from '@colanode/client/services/workspaces/synchronizer';
import { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import { Event } from '@colanode/client/types/events';
import {
  createDebugger,
  SyncCollaborationsInput,
  SyncUsersInput,
  SyncNodeUpdatesInput,
  SyncNodeInteractionsInput,
  SyncNodeReactionsInput,
  SyncNodeTombstonesInput,
  SyncNodeInteractionData,
  SyncNodeReactionData,
  SyncNodeTombstoneData,
  SyncNodeUpdateData,
  SyncUserData,
  SyncCollaborationData,
  SyncDocumentUpdatesInput,
  SyncOpenDocumentUpdatesInput,
  SyncRecordActivityInput,
  SyncNodeArchivesInput,
  SyncRecordActivityData,
  SyncDocumentUpdateData,
  SyncRecordResultsData,
  SyncRecordResultsInput,
} from '@colanode/core';

interface RootSynchronizers {
  initialComplete?: boolean;
  /** Set when files from before this revision are fetched as they are opened. */
  filesAfter?: string;
  nodeUpdates: Synchronizer<SyncNodeUpdatesInput>;
  nodeInteractions: Synchronizer<SyncNodeInteractionsInput>;
  nodeReactions: Synchronizer<SyncNodeReactionsInput>;
  nodeTombstones: Synchronizer<SyncNodeTombstonesInput>;
  documentUpdates?: Synchronizer<SyncDocumentUpdatesInput>;
  recordActivity?: Synchronizer<SyncRecordActivityInput>;
  nodeArchives?: Synchronizer<SyncNodeArchivesInput>;
  recordResults: Synchronizer<SyncRecordResultsInput>;
}

type SyncHandlers = {
  users: (data: SyncUserData) => Promise<void>;
  collaborations: (data: SyncCollaborationData) => Promise<void>;
  nodeUpdates: (data: SyncNodeUpdateData) => Promise<void>;
  nodeInteractions: (data: SyncNodeInteractionData) => Promise<void>;
  nodeReactions: (data: SyncNodeReactionData) => Promise<void>;
  nodeTombstones: (data: SyncNodeTombstoneData) => Promise<void>;
  documentUpdates: (data: SyncDocumentUpdateData) => Promise<void>;
};

type OpenDocument = {
  rootId?: string;
  stream?: Synchronizer<SyncOpenDocumentUpdatesInput>;
  opening?: boolean;
  closing?: boolean;
};

const debug = createDebugger('desktop:service:sync');
const RESULTS_PER_WRITE = 200;

export class SyncService {
  private readonly workspace: WorkspaceService;
  private readonly eventSubscriptionId: string;

  private readonly rootSynchronizers: Map<string, RootSynchronizers> =
    new Map();

  // Roots whose way of reading is still being decided.
  private readonly startingRoots = new Set<string>();
  private readonly rootFlagWrites = new AsyncLock();
  private readonly openDocuments = new Map<string, OpenDocument>();
  private lastTrim: string | undefined;

  // The root of the page the reader has open. While it is behind, the other
  // roots ask for nothing, so a workspace with many nodes shows the page in
  // front of the reader first instead of last.
  private activeRootId: string | undefined;
  private priorityTimer: ReturnType<typeof setTimeout> | undefined;

  private readonly syncHandlers: SyncHandlers;

  private readonly userSyncChanges = new AsyncLock();
  private userCursorKey: string | undefined;
  private destroyed = false;
  private userSynchronizer: Synchronizer<SyncUsersInput> | undefined;
  private collaborationSynchronizer:
    | Synchronizer<SyncCollaborationsInput>
    | undefined;

  constructor(workspaceService: WorkspaceService) {
    this.workspace = workspaceService;
    this.syncHandlers = {
      users: this.workspace.users.syncServerUser.bind(this.workspace.users),
      collaborations:
        this.workspace.collaborations.syncServerCollaboration.bind(
          this.workspace.collaborations
        ),
      nodeUpdates: this.workspace.nodes.syncServerNodeUpdate.bind(
        this.workspace.nodes
      ),
      nodeInteractions:
        this.workspace.nodeInteractions.syncServerNodeInteraction.bind(
          this.workspace.nodeInteractions
        ),
      nodeReactions: this.workspace.nodeReactions.syncServerNodeReaction.bind(
        this.workspace.nodeReactions
      ),
      nodeTombstones: this.workspace.nodes.syncServerNodeDelete.bind(
        this.workspace.nodes
      ),
      documentUpdates: this.workspace.documents.syncServerDocumentUpdate.bind(
        this.workspace.documents
      ),
    };
    this.eventSubscriptionId = eventBus.subscribe(this.handleEvent.bind(this));
  }

  /** Waits until the nodes of a root are as on the server, or time is up. */
  public async catchUp(rootId: string, limit: number): Promise<void> {
    const end = Date.now() + limit;
    while (
      !this.destroyed &&
      !this.rootSynchronizers.get(rootId)?.nodeUpdates.caughtUp &&
      Date.now() < end
    )
      await new Promise((resolve) => setTimeout(resolve, 100));
  }

  private handleEvent(event: Event): void {
    // A library has all there is, and nobody to ask for more.
    if (this.workspace.readOnDemand || this.workspace.holdsEverything) return;
    if (
      event.type === 'server.updated' &&
      event.server.domain === this.workspace.account.server.domain
    )
      for (const [rootId, { nodeUpdates, filesAfter }] of this
        .rootSynchronizers)
        if (nodeUpdates.caughtUp)
          this.workspace.syncRepair?.checkLater(rootId, filesAfter);
    if (
      event.type === 'account.connection.opened' &&
      event.accountId === this.workspace.accountId
    ) {
      void this.workspace.nodes.restoreMissedDeletions();
      this.workspace.syncRepair?.retry();
      this.readRootsAhead();
    }
    if (
      event.type === 'account.connection.opened' &&
      event.accountId === this.workspace.accountId &&
      this.workspace.syncOpenDocuments
    ) {
      this.workspace.mutations
        .schedulePending()
        .catch((error) => debug('Could not resume queued edits', error));
    } else if (
      event.type === 'collaboration.created' &&
      event.workspace.userId === this.workspace.userId
    ) {
      // The access can be new or changed. While the space is still on its way
      // here, the stream would only tell at the end.
      if (!this.rootSynchronizers.get(event.nodeId)?.nodeUpdates.caughtUp)
        this.workspace.rootAhead?.fetch(event.nodeId);
      this.initRootSynchronizers(event.nodeId, true);
    } else if (
      event.type === 'server.updated' &&
      event.server.domain === this.workspace.account.server.domain &&
      this.workspace.account.app.meta.type === 'web'
    ) {
      this.refreshDocumentSync().catch((error) =>
        debug('Could not refresh document sync', error)
      );
    } else if (
      event.type === 'collaboration.deleted' &&
      event.workspace.userId === this.workspace.userId
    ) {
      this.removeRootSynchronizers(event.nodeId);
    }
  }

  public async init() {
    debug(
      `Initializing sync service for workspace ${this.workspace.workspaceId}`
    );

    if (!this.userSynchronizer && !this.collaborationSynchronizer)
      await this.workspace.syncRepair?.prepareWorkspace();

    await this.userSyncChanges.acquire('users', async () => {
      if (!this.userSynchronizer) await this.startUserSynchronizer();
    });

    if (!this.collaborationSynchronizer) {
      this.collaborationSynchronizer = new Synchronizer(
        this.workspace,
        { type: 'collaborations' },
        'collaborations',
        this.syncHandlers.collaborations
      );

      await this.collaborationSynchronizer.init();
    }

    const collaborations =
      this.workspace.collaborations.getActiveCollaborations();

    for (const collaboration of collaborations) {
      // An earlier root can take long enough for another to be revoked.
      if (this.workspace.collaborations.getCollaboration(collaboration.node_id))
        await this.initRootSynchronizers(collaboration.node_id);
    }
    await this.clearRevokedPendingRoots();
    if (this.workspace.account.socket.isConnected())
      void this.workspace.nodes.restoreMissedDeletions();
    if (this.workspace.syncOpenDocuments)
      await this.workspace.mutations.schedulePending();
  }

  private getUserCursorKey(): string {
    return this.workspace.users.hidesContactDetails ? 'users.guest' : 'users';
  }

  // The server leaves email addresses out for a guest, so how far a guest has
  // read says nothing about what a member has. With a position of its own each
  // stream also has its own id, and a late answer to one never moves the other.
  private async startUserSynchronizer(): Promise<void> {
    const key = this.getUserCursorKey();
    if (key === 'users' && (await this.workspace.users.lacksContactDetails())) {
      await this.workspace.database
        .deleteFrom('cursors')
        .where('key', '=', key)
        .execute();
    }
    if (this.destroyed) return;
    this.userCursorKey = key;
    this.userSynchronizer = new Synchronizer(
      this.workspace,
      { type: 'users' },
      key,
      this.syncHandlers.users
    );
    await this.userSynchronizer.init();
  }

  /** Brings the people stored here in line with what this person may see. */
  public async applyRole(): Promise<void> {
    await this.userSyncChanges.acquire('users', async () => {
      if (this.destroyed) return;
      if (this.workspace.users.hidesContactDetails)
        await this.workspace.users.removeContactDetails();
      if (
        !this.userSynchronizer ||
        this.userCursorKey === this.getUserCursorKey()
      )
        return;
      await this.userSynchronizer.close();
      await this.startUserSynchronizer();
    });
  }

  /** Spaces whose first read is not known to be complete. */
  private readRootsAhead() {
    for (const [rootId, { initialComplete }] of this.rootSynchronizers)
      if (!initialComplete) this.workspace.rootAhead?.fetch(rootId);
  }

  public isReadingFirst(rootId: string) {
    return (
      this.rootSynchronizers.get(rootId)?.nodeUpdates.readingFirst === true
    );
  }

  public isReadingAnyFirst() {
    return [...this.rootSynchronizers.keys()].some((rootId) =>
      this.isReadingFirst(rootId)
    );
  }

  /** Whether something of a space may still be on its way here. */
  public isReadingAny() {
    return [...this.rootSynchronizers.values()].some(
      ({ nodeUpdates }) => !nodeUpdates.caughtUp
    );
  }

  public leavesOutFiles(rootId: string) {
    return this.rootSynchronizers.get(rootId)?.filesAfter !== undefined;
  }

  public leavesOutAnyFiles() {
    return [...this.rootSynchronizers.keys()].some((rootId) =>
      this.leavesOutFiles(rootId)
    );
  }

  public destroy(): void {
    this.destroyed = true;
    this.workspace.databaseAhead?.invalidate();
    this.workspace.nodeAhead?.invalidate();
    void this.workspace.rootAhead?.invalidate();
    void this.workspace.syncRepair?.invalidate();
    this.workspace.fileAhead?.invalidate();
    this.stopPriorityWatch();
    eventBus.unsubscribe(this.eventSubscriptionId);
    this.userSynchronizer?.destroy();
    this.collaborationSynchronizer?.destroy();

    for (const lease of this.openDocuments.values()) lease.stream?.destroy();
    this.openDocuments.clear();

    for (const rootSynchronizers of this.rootSynchronizers.values()) {
      this.destroyRootSynchronizers(rootSynchronizers);
    }
    this.rootSynchronizers.clear();
  }

  // No reordering survives a root that never drains, so the others wait at
  // most this long before they are let go again.
  private static readonly PRIORITY_LIMIT_MS = 60_000;

  // What the reader is shown depends on this: a node that has not arrived
  // yet must not be reported as a node that does not exist.
  private async recordRootSync(
    rootId: string,
    caughtUp?: boolean,
    opening?: { ready: Promise<void>; fresh: boolean }
  ) {
    // A stale write must finish before removal, and a new generation must
    // publish its own state after any delete already in progress.
    const owner = this.rootSynchronizers.get(rootId);
    const key = this.workspace.userId + '.' + rootId;
    try {
      await this.rootFlagWrites.acquire(rootId, async () => {
        if (this.rootSynchronizers.get(rootId) !== owner) return;
        const metadata = this.workspace.account.app.metadata;
        if (caughtUp === undefined) {
          if (!owner) {
            await metadata.delete('sync.root', key);
            await metadata.delete('sync.root.initial', key);
          }
        } else if (owner) {
          // The live indicator also goes false offline. Keep evidence of the
          // first complete local snapshot separately, under the same lock.
          if (opening) {
            await opening.ready;
            if (this.rootSynchronizers.get(rootId) !== owner) return;
            if (opening.fresh || owner.nodeUpdates.readingFirst) {
              await metadata.set('sync.root.initial', key, false);
            } else if (
              (await metadata.get('sync.root', key))?.value === 'true'
            ) {
              // Older clients never stored initial progress. A non-zero
              // checkpoint alone proves neither completion nor incompleteness.
              await metadata.set('sync.root.initial', key, true);
              owner.initialComplete = true;
            } else {
              const initial = await metadata.get('sync.root.initial', key);
              if (initial?.value === 'true') owner.initialComplete = true;
              // Closed halfway through the first read. A page that is opened
              // before the read gets to it is still asked for by itself.
              else if (initial?.value === 'false')
                owner.nodeUpdates.continueFirstRead();
            }
            if (!opening.fresh && !owner.initialComplete)
              this.workspace.rootAhead?.fetch(rootId);
          } else if (caughtUp && !owner.initialComplete) {
            await metadata.set('sync.root.initial', key, true);
            owner.initialComplete = true;
          }
          if (this.rootSynchronizers.get(rootId) === owner)
            await metadata.set('sync.root', key, caughtUp);
        }
      });
    } catch (error) {
      debug(`Could not record sync state for root ${rootId}: ${error}`);
    }
  }

  // Earlier clients could leave pending flags behind after access ended.
  // Membership is authoritative even before the first root node arrives.
  private async clearRevokedPendingRoots() {
    const prefix = this.workspace.userId + '.';
    try {
      const pending = await this.workspace.account.app.database
        .selectFrom('metadata')
        .select('key')
        .where('namespace', '=', 'sync.root')
        .where('value', '=', 'false')
        .where('key', 'like', prefix + '%')
        .execute();
      for (const { key } of pending) {
        if (!key.startsWith(prefix)) continue;
        const id = key.slice(prefix.length);
        const collaboration =
          this.workspace.collaborations.getCollaboration(id);
        if (!collaboration || collaboration.deleted_at)
          await this.recordRootSync(id);
      }
    } catch (error) {
      debug('Could not check pending root flags', error);
    }
  }

  private prioritizeRoot(rootId: string | undefined): void {
    if (this.activeRootId === rootId) return;
    this.activeRootId = rootId;
    this.stopPriorityWatch();
    const active = rootId && this.rootSynchronizers.get(rootId);
    if (!active || active.nodeUpdates.caughtUp) {
      this.releaseRoots();
      return;
    }
    for (const [id, synchronizers] of this.rootSynchronizers) {
      if (id === rootId) synchronizers.nodeUpdates.resume();
      else synchronizers.nodeUpdates.defer();
    }
    this.priorityTimer = setTimeout(() => {
      this.priorityTimer = undefined;
      this.releaseRoots();
    }, SyncService.PRIORITY_LIMIT_MS);
  }

  private stopPriorityWatch(): void {
    clearTimeout(this.priorityTimer);
    this.priorityTimer = undefined;
  }

  private releaseRoots(): void {
    for (const synchronizers of this.rootSynchronizers.values())
      synchronizers.nodeUpdates.resume();
  }

  private destroyRootSynchronizers(rootSynchronizers: RootSynchronizers): void {
    rootSynchronizers.nodeUpdates.destroy();
    rootSynchronizers.nodeInteractions.destroy();
    rootSynchronizers.nodeReactions.destroy();
    rootSynchronizers.nodeTombstones.destroy();
    rootSynchronizers.documentUpdates?.destroy();
    rootSynchronizers.recordActivity?.destroy();
    rootSynchronizers.nodeArchives?.destroy();
    rootSynchronizers.recordResults.destroy();
  }

  private async initRootSynchronizers(
    rootId: string,
    fresh = false
  ): Promise<void> {
    if (this.rootSynchronizers.has(rootId) || this.startingRoots.has(rootId)) {
      return;
    }

    let filesAfter: string | undefined;
    const { filesOnOpen, nodeCheck } =
      this.workspace.account.server?.server.attributes ?? {};
    if (filesOnOpen || nodeCheck) {
      this.startingRoots.add(rootId);
      try {
        await this.workspace.syncRepair?.prepareRoot(rootId);
        if (filesOnOpen)
          filesAfter = await this.workspace.fileAhead.chooseStart(rootId);
      } finally {
        this.startingRoots.delete(rootId);
      }
      // Access can have ended in the meantime.
      if (
        this.destroyed ||
        !this.workspace.collaborations.getCollaboration(rootId)
      )
        return;
    }

    debug(
      `Initializing root synchronizers for root ${rootId} in workspace ${this.workspace.workspaceId}`
    );

    const rootSynchronizers: RootSynchronizers = {
      filesAfter,
      nodeUpdates: new Synchronizer<SyncNodeUpdatesInput>(
        this.workspace,
        {
          type: 'node.updates',
          rootId,
          ...(filesAfter && { filesAfter }),
          ...(this.workspace.archives?.leavesOutContents && {
            archives: true,
          }),
        },
        filesAfter ? filesOnOpenCursorKey(rootId) : `${rootId}.node.updates`,
        this.syncHandlers.nodeUpdates
      ),
      nodeInteractions: new Synchronizer(
        this.workspace,
        { type: 'node.interactions', rootId },
        `${rootId}.node.interactions`,
        this.syncHandlers.nodeInteractions
      ),
      nodeReactions: new Synchronizer(
        this.workspace,
        { type: 'node.reactions', rootId },
        `${rootId}.node.reactions`,
        this.syncHandlers.nodeReactions
      ),
      nodeTombstones: new Synchronizer<SyncNodeTombstonesInput>(
        this.workspace,
        { type: 'node.tombstones', rootId, moves: true },
        `${rootId}.node.tombstones`,
        this.syncHandlers.nodeTombstones
      ),
      documentUpdates: this.syncLegacyDocuments
        ? this.createLegacyDocumentStream(rootId)
        : undefined,
      recordActivity: this.workspace.syncOpenDocuments
        ? this.createRecordActivityStream(rootId)
        : undefined,
      nodeArchives: this.workspace.archives?.isSupported
        ? new Synchronizer<SyncNodeArchivesInput>(
            this.workspace,
            { type: 'node.archives', rootId },
            `${rootId}.node.archives`,
            (data) => this.workspace.archives.syncServerArchive(data)
          )
        : undefined,
      recordResults: new Synchronizer<SyncRecordResultsInput>(
        this.workspace,
        { type: 'record.results', rootId },
        `${rootId}.record.results`,
        (item) => this.applyRecordResults([item])
      ),
    };
    // New settings give every row of a database a new result.
    rootSynchronizers.recordResults.applyBatchSize = RESULTS_PER_WRITE;
    rootSynchronizers.recordResults.onApplyBatch = async (
      items,
      canContinue
    ) => {
      if (!canContinue()) return 0;
      await this.applyRecordResults(items);
      return items.length;
    };

    rootSynchronizers.nodeTombstones.onApplyBatch = (items, canContinue) =>
      this.workspace.nodes.trySyncServerNodeDeleteBatch(items, canContinue);

    // An update applies to a state the node may no longer keep here. Ask
    // for the whole batch's states in one request rather than one each.
    rootSynchronizers.nodeUpdates.onBatch = (items, states) =>
      this.workspace.nodes.prepareNodeStates(
        items.map((item) => item.nodeId),
        true,
        states
      );
    if (this.workspace.account.app.meta.type === 'web') {
      rootSynchronizers.nodeUpdates.onApplyBatch = async (items, canContinue) =>
        (await this.workspace.nodes.trySyncServerNodeCreateBatch(
          items,
          canContinue
        )) ||
        this.workspace.nodes.trySyncServerNodeUpdateBatch(items, canContinue);
    }

    rootSynchronizers.nodeUpdates.onCaughtUpChange = (caughtUp) => {
      if (this.rootSynchronizers.get(rootId) !== rootSynchronizers) return;
      if (caughtUp) {
        this.workspace.databaseAhead?.stop(rootId);
        this.workspace.syncRepair?.checkLater(rootId, filesAfter);
      }
      void this.recordRootSync(rootId, caughtUp);
      if (caughtUp && rootId === this.activeRootId) {
        this.stopPriorityWatch();
        this.releaseRoots();
      }
    };
    if (rootSynchronizers.nodeArchives) {
      const { nodeArchives } = rootSynchronizers;
      nodeArchives.onCaughtUpChange = (caughtUp) => {
        if (!caughtUp) return;
        nodeArchives.onCaughtUpChange = undefined;
        void this.workspace.archives.removeLeftContents(rootId);
      };
    }
    this.rootSynchronizers.set(rootId, rootSynchronizers);

    // A root that appears while a page is being read waits its turn too.
    if (this.priorityTimer !== undefined && this.activeRootId !== rootId)
      rootSynchronizers.nodeUpdates.defer();
    const ready = rootSynchronizers.nodeUpdates.init();
    await Promise.all([
      ready,
      this.recordRootSync(rootId, false, { ready, fresh }),
      rootSynchronizers.nodeInteractions.init(),
      rootSynchronizers.nodeReactions.init(),
      rootSynchronizers.nodeTombstones.init(),
      rootSynchronizers.documentUpdates?.init(),
      rootSynchronizers.recordActivity?.init(),
      rootSynchronizers.nodeArchives?.init(),
      rootSynchronizers.recordResults.init(),
    ]);
  }

  private get syncLegacyDocuments(): boolean {
    if (this.workspace.account.app.meta.type !== 'web') return true;
    const { state, attributes } = this.workspace.account.server.server;
    return (
      attributes.scopedDocumentSync !== true &&
      state?.lastCheckedSuccessfullyAt != null
    );
  }

  private createLegacyDocumentStream(rootId: string) {
    return new Synchronizer<SyncDocumentUpdatesInput>(
      this.workspace,
      {
        type: 'document.updates.text',
        rootId,
        ...(this.workspace.archives?.leavesOutContents && {
          archives: true,
        }),
      },
      rootId + '.document.updates',
      this.syncHandlers.documentUpdates
    );
  }

  private createRecordActivityStream(rootId: string) {
    return new Synchronizer<SyncRecordActivityInput>(
      this.workspace,
      { type: 'record.activity', rootId },
      rootId + '.record.activity',
      (data) => this.applyRecordActivity(data)
    );
  }

  private async applyRecordResults(items: SyncRecordResultsData[]) {
    await saveRecordResults(this.workspace.database, items);
    eventBus.publish({
      type: 'record.results.updated',
      workspace: {
        workspaceId: this.workspace.workspaceId,
        userId: this.workspace.userId,
        accountId: this.workspace.accountId,
      },
      rootId: items[0]!.rootId,
    });
  }

  private async applyRecordActivity(data: SyncRecordActivityData) {
    const fields = {
      revision: data.revision,
      updated_at: data.updatedAt,
      updated_by: data.updatedBy,
    };
    const result = await this.workspace.database
      .insertInto('record_activity')
      .values({ id: data.nodeId, ...fields })
      .onConflict((conflict) =>
        conflict
          .column('id')
          .doUpdateSet(fields)
          .where('record_activity.revision', '<', data.revision)
      )
      .returning('id')
      .executeTakeFirst();
    if (!result) return;
    eventBus.publish({
      type: 'record.activity.updated',
      workspace: {
        workspaceId: this.workspace.workspaceId,
        userId: this.workspace.userId,
        accountId: this.workspace.accountId,
      },
      document: {
        id: data.nodeId,
        createdAt: data.updatedAt,
        createdBy: data.updatedBy,
        updatedAt: data.updatedAt,
        updatedBy: data.updatedBy,
      },
    });
  }

  private async refreshDocumentSync() {
    if (this.workspace.syncOpenDocuments) {
      for (const [rootId, root] of this.rootSynchronizers) {
        root.documentUpdates?.destroy();
        root.documentUpdates = undefined;
        if (!root.recordActivity) {
          root.recordActivity = this.createRecordActivityStream(rootId);
          await root.recordActivity.init();
        }
      }
      for (const [id, lease] of this.openDocuments)
        await this.startDocumentStream(id, lease);
    } else if (this.syncLegacyDocuments) {
      for (const lease of this.openDocuments.values()) {
        const stream = lease.stream;
        lease.stream = undefined;
        await stream?.close();
      }
      for (const [rootId, root] of this.rootSynchronizers) {
        root.recordActivity?.destroy();
        root.recordActivity = undefined;
        if (root.documentUpdates) continue;
        root.documentUpdates = this.createLegacyDocumentStream(rootId);
        await root.documentUpdates.init();
      }
    }
  }

  public async openDocument(documentId: string): Promise<void> {
    if (
      this.workspace.account.app.meta.type !== 'web' ||
      this.workspace.readOnDemand
    )
      return;
    const existing = this.openDocuments.get(documentId);
    if (existing && !existing.closing) return;
    const lease: OpenDocument = {};
    this.openDocuments.set(documentId, lease);
    await this.startDocumentStream(documentId, lease);
  }

  private async startDocumentStream(documentId: string, lease: OpenDocument) {
    if (
      !this.workspace.syncOpenDocuments ||
      lease.opening ||
      lease.closing ||
      lease.stream
    )
      return;
    lease.opening = true;
    try {
      const node = await this.workspace.database
        .selectFrom('nodes')
        .select('root_id')
        .where('id', '=', documentId)
        .executeTakeFirst();
      if (this.openDocuments.get(documentId) !== lease || lease.closing) return;
      if (!node) {
        this.openDocuments.delete(documentId);
        return;
      }
      await this.workspace.database
        .updateTable('documents')
        .set({ last_opened_at: new Date().toISOString() })
        .where('id', '=', documentId)
        .execute();
      if (this.openDocuments.get(documentId) !== lease || lease.closing) return;
      if (!this.workspace.syncOpenDocuments) return;
      lease.rootId = node.root_id;
      this.prioritizeRoot(node.root_id);
      // The reader has this page in front of them. Its own row, and the rows
      // of what it holds — a picture, a file — can be several revisions behind
      // while the space is still being read, and the stream reaches them in
      // its own time. Ask for these nodes alone, so the page is whole while it
      // is on screen. Once the space has been read there is nothing to ask.
      const synchronizers = this.rootSynchronizers.get(node.root_id);
      if (!synchronizers || !synchronizers.nodeUpdates.caughtUp) {
        void this.workspace.nodes.catchUpOpenNode(documentId);
      }
      // What it holds shows without waiting for each file to be asked for, and
      // stays here for when there is no connection.
      void this.workspace.fileAhead?.fetch('parent', documentId);
      // Editing this node needs its state. Fetch it while the page opens, so
      // the edit does not wait for a request, and still works offline.
      void this.workspace.nodes.prepareNodeStates([documentId]);
      lease.stream = new Synchronizer<SyncOpenDocumentUpdatesInput>(
        this.workspace,
        {
          type: 'document.scoped.updates.text',
          rootId: node.root_id,
          documentId,
        },
        '',
        this.syncHandlers.documentUpdates
      );
      await lease.stream.init();
    } catch (error) {
      lease.stream?.destroy();
      if (this.openDocuments.get(documentId) === lease)
        this.openDocuments.delete(documentId);
      throw error;
    } finally {
      lease.opening = false;
    }
  }

  /** Reads an open document on from the space its node is in now. */
  public async moveOpenDocument(documentId: string): Promise<void> {
    const lease = this.openDocuments.get(documentId);
    if (!lease?.stream || lease.closing) return;
    lease.stream.destroy();
    lease.stream = undefined;
    await this.startDocumentStream(documentId, lease);
  }

  public isAnyOpen(nodeIds: string[]) {
    return nodeIds.some((id) => this.openDocuments.has(id));
  }

  public async closeDocument(documentId: string): Promise<void> {
    const lease = this.openDocuments.get(documentId);
    if (!lease || lease.closing) return;
    lease.closing = true;
    try {
      await lease.stream?.close();
      await this.workspace.database
        .updateTable('documents')
        .set({ last_opened_at: new Date().toISOString() })
        .where('id', '=', documentId)
        .execute();
    } finally {
      if (this.openDocuments.get(documentId) === lease)
        this.openDocuments.delete(documentId);
      if (lease.rootId === this.activeRootId || this.openDocuments.size === 0) {
        const next = [...this.openDocuments.values()]
          .reverse()
          .find((open) => open.rootId && !open.closing);
        this.prioritizeRoot(next?.rootId);
      }
    }
  }

  /** Bodies with an edit that has not reached the server. */
  private pendingDocuments() {
    return this.workspace.database
      .selectFrom('mutations')
      .select(sql<string>`json_extract(data, '$.documentId')`.as('document_id'))
      .where('type', '=', 'document.update')
      .where(sql`json_extract(data, '$.documentId')`, 'is not', null);
  }

  /** Bodies that are on screen, or that an edit is still being stored in. */
  private get documentsInUse(): string[] {
    return [
      ...this.openDocuments.keys(),
      ...this.workspace.documents.unstoredEdits,
    ];
  }

  /** Removes the bodies opened longest ago, down to the limits. */
  public async trimDocumentCache(
    limits: TextStorageLimits = STANDARD_STORAGE_LIMITS.text
  ): Promise<void> {
    if (!this.workspace.syncOpenDocuments) return;
    const db = this.workspace.database;
    const inUse = this.documentsInUse;
    // Measuring reads through every body, and this runs each minute. The
    // answer is the same while no row has changed and no page was closed.
    const { rows } = await sql<{
      changes: number;
    }>`select total_changes() as changes`.execute(db);
    const marker = [
      rows[0]?.changes,
      limits.bytes,
      limits.pages,
      ...inUse,
    ].join();
    if (marker === this.lastTrim) return;

    const candidates = db
      .selectFrom('documents as doc')
      .leftJoin('document_states as state', 'state.id', 'doc.id')
      .select([
        'doc.id',
        sql<number>`coalesce(length(state.state), 0)
          + octet_length(doc.content)`.as('bytes'),
        sql<string>`coalesce(doc.last_opened_at, doc.updated_at, doc.created_at)`.as(
          'recent'
        ),
      ])
      .where('doc.id', 'not in', this.pendingDocuments())
      .$if(inUse.length > 0, (query) => query.where('doc.id', 'not in', inUse));
    const evictions = await db
      .with('candidates', () => candidates)
      .with('ranked', (query) =>
        query
          .selectFrom('candidates')
          .select([
            'id',
            sql<number>`row_number() over (order by recent desc, id desc)`.as(
              'position'
            ),
            sql<number>`sum(bytes) over (order by recent desc, id desc)`.as(
              'cumulative_bytes'
            ),
          ])
      )
      .selectFrom('ranked')
      .select('id')
      .where((eb) =>
        eb.or([
          ...(limits.pages === null ? [] : [eb('position', '>', limits.pages)]),
          eb('cumulative_bytes', '>', limits.bytes),
        ])
      )
      .execute();
    await this.evictDocuments(evictions.map(({ id }) => id));
    this.lastTrim = marker;
  }

  /**
   * Removes every body that can be fetched again. Returns how many stayed
   * because an edit has not reached the server, or because they are open.
   */
  public async clearDocumentCache(): Promise<{ unsent: number; open: number }> {
    const db = this.workspace.database;
    const kept = { unsent: 0, open: 0 };
    // Without scoped sync every body is streamed here, and would only return.
    if (!this.workspace.syncOpenDocuments) return kept;
    const documents = await db.selectFrom('documents').select('id').execute();
    await this.evictDocuments(documents.map(({ id }) => id));
    const pending = new Set(
      (await this.pendingDocuments().distinct().execute()).map(
        ({ document_id }) => document_id
      )
    );
    for (const id of this.workspace.documents.unstoredEdits) pending.add(id);
    const rest = await db.selectFrom('documents').select('id').execute();
    for (const { id } of rest) {
      if (pending.has(id)) kept.unsent++;
      else kept.open++;
    }
    return kept;
  }

  private async evictDocuments(documentIds: string[]): Promise<void> {
    for (let i = 0; i < documentIds.length; i += 256) {
      await this.workspace.database.transaction().execute(async (trx) => {
        const inUse = new Set(this.documentsInUse);
        const ids = documentIds
          .slice(i, i + 256)
          .filter((id) => !inUse.has(id));
        if (!ids.length) return;
        const removed = await trx
          .deleteFrom('documents')
          .where('id', 'in', ids)
          .where('id', 'not in', this.pendingDocuments())
          .returning('id')
          .execute();
        if (!removed.length) return;
        const removedIds = removed.map(({ id }) => id);
        await trx
          .deleteFrom('document_states')
          .where('id', 'in', removedIds)
          .execute();
        await trx
          .deleteFrom('document_updates')
          .where('document_id', 'in', removedIds)
          .execute();
        // A legacy client must replay these documents if it uses this database again.
        await trx
          .deleteFrom('cursors')
          .where('key', 'like', '%.document.updates')
          .execute();
      });
    }
  }

  public async revokeRoot(rootId: string): Promise<void> {
    this.workspace.databaseAhead?.invalidate(rootId);
    this.workspace.nodeAhead?.invalidate(rootId);
    this.workspace.fileAhead?.invalidate(rootId);
    const rootAhead = this.workspace.rootAhead?.invalidate(rootId);
    const syncRepair = this.workspace.syncRepair?.invalidate(rootId);
    const synchronizers = this.rootSynchronizers.get(rootId);
    this.rootSynchronizers.delete(rootId);
    if (this.activeRootId === rootId) this.prioritizeRoot(undefined);
    const clearFlag = this.recordRootSync(rootId);
    for (const [id, lease] of this.openDocuments) {
      if (lease.rootId !== rootId) continue;
      const stream = lease.stream;
      lease.stream = undefined;
      lease.rootId = undefined;
      await stream?.close();
      if (this.openDocuments.get(id) === lease && lease.closing)
        this.openDocuments.delete(id);
    }
    await Promise.all([
      clearFlag,
      rootAhead,
      syncRepair,
      // The entry also says whether its first read is complete.
      ...Object.values(synchronizers ?? {}).map((synchronizer) =>
        typeof synchronizer === 'object' ? synchronizer.delete() : undefined
      ),
    ]);
    // No answer can arrive any more that would name an archive again.
    await this.workspace.archives?.forget(rootId);
  }

  private removeRootSynchronizers(rootId: string): void {
    this.workspace.databaseAhead?.invalidate(rootId);
    this.workspace.nodeAhead?.invalidate(rootId);
    this.workspace.fileAhead?.invalidate(rootId);
    void this.workspace.rootAhead?.invalidate(rootId);
    void this.workspace.syncRepair?.invalidate(rootId);
    const rootSynchronizers = this.rootSynchronizers.get(rootId);
    this.rootSynchronizers.delete(rootId);
    void this.recordRootSync(rootId);
    if (rootSynchronizers) this.destroyRootSynchronizers(rootSynchronizers);
    if (this.activeRootId === rootId) this.prioritizeRoot(undefined);
  }
}
