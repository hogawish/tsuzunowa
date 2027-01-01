// Modified in the Tsuzunowa fork.
import { Kysely, sql } from 'kysely';
import ms from 'ms';

import {
  migrateWorkspaceDatabase,
  WorkspaceDatabaseSchema,
} from '@colanode/client/databases/workspace';
import { cachedNodeOutsideChat } from '@colanode/client/lib/chat-policy';
import { eventBus } from '@colanode/client/lib/event-bus';
import { mapMetadata } from '@colanode/client/lib/mappers';
import { renewOlderEdits } from '@colanode/client/lib/older-edits';
import type {
  BodySearchPage,
  BodySearchQueryInput,
} from '@colanode/client/queries';
import { WorkspaceAccount } from '@colanode/client/services/accounts/workspace-account';
import { PathService } from '@colanode/client/services/path-service';
import { ArchiveService } from '@colanode/client/services/workspaces/archive-service';
import { BrowseCache } from '@colanode/client/services/workspaces/browse-cache';
import { CollaborationService } from '@colanode/client/services/workspaces/collaboration-service';
import { DatabaseAheadService } from '@colanode/client/services/workspaces/database-ahead-service';
import { DocumentService } from '@colanode/client/services/workspaces/document-service';
import { FileAheadService } from '@colanode/client/services/workspaces/file-ahead-service';
import { FileService } from '@colanode/client/services/workspaces/file-service';
import { KeptValueService } from '@colanode/client/services/workspaces/kept-value-service';
import { MutationService } from '@colanode/client/services/workspaces/mutation-service';
import { NodeAheadService } from '@colanode/client/services/workspaces/node-ahead-service';
import { NodeCountersService } from '@colanode/client/services/workspaces/node-counters-service';
import { NodeDuplicateService } from '@colanode/client/services/workspaces/node-duplicate-service';
import { NodeInteractionService } from '@colanode/client/services/workspaces/node-interaction-service';
import { NodeReactionService } from '@colanode/client/services/workspaces/node-reaction-service';
import { NodeService } from '@colanode/client/services/workspaces/node-service';
import { RadarService } from '@colanode/client/services/workspaces/radar-service';
import { RecordBulkService } from '@colanode/client/services/workspaces/record-bulk-service';
import { RootAheadService } from '@colanode/client/services/workspaces/root-ahead-service';
import { SyncRepairService } from '@colanode/client/services/workspaces/sync-repair-service';
import { SyncService } from '@colanode/client/services/workspaces/sync-service';
import { UserService } from '@colanode/client/services/workspaces/user-service';
import { Workspace } from '@colanode/client/types/workspaces';
import {
  createDebugger,
  type PageExportSnapshot,
  type GroupRoles,
  WorkspaceRole,
  WorkspaceStatus,
} from '@colanode/core';

const debug = createDebugger('desktop:service:workspace');

/** Where a workspace keeps its data on this device. */
export type WorkspacePaths = {
  directory: string;
  database: string;
  files: string;
  file: (fileId: string, extension: string) => string;
};

/** The place of a workspace that belongs to an account on a server. */
export const accountWorkspacePaths = (
  path: PathService,
  userId: string
): WorkspacePaths => ({
  directory: path.workspace(userId),
  database: path.workspaceDatabase(userId),
  files: path.workspaceFiles(userId),
  file: (id, extension) => path.workspaceFile(userId, id, extension),
});

/** Decides when the changes made on this device are final. */
export type WorkspaceMutations = Pick<
  MutationService,
  | 'scheduleSync'
  | 'schedulePending'
  | 'sync'
  | 'retryDelay'
  | 'withdraw'
  | 'putBack'
  | 'mayBeOnServer'
>;

/** What a workspace without a server does in its own way. */
export type WorkspaceParts = {
  paths: WorkspacePaths;
  nodes: (workspace: WorkspaceService) => NodeService;
  files: (workspace: WorkspaceService) => FileService;
  mutations: (workspace: WorkspaceService) => WorkspaceMutations;
};

export class WorkspaceService {
  public readonly workspace: Workspace;
  public readonly database: Kysely<WorkspaceDatabaseSchema>;
  public readonly account: WorkspaceAccount;
  public readonly paths: WorkspacePaths;
  public readonly nodes: NodeService;
  public readonly documents: DocumentService;
  public readonly nodeDuplicates: NodeDuplicateService;
  public readonly recordBulk: RecordBulkService;
  public readonly nodeInteractions: NodeInteractionService;
  public readonly nodeReactions: NodeReactionService;
  public readonly files: FileService;
  public readonly mutations: WorkspaceMutations;
  public readonly keptValues: KeptValueService;
  public readonly users: UserService;
  public readonly collaborations: CollaborationService;
  public readonly synchronizer: SyncService;
  public readonly databaseAhead: DatabaseAheadService;
  public readonly nodeAhead: NodeAheadService;
  public readonly rootAhead: RootAheadService;
  public readonly syncRepair: SyncRepairService;
  public readonly fileAhead: FileAheadService;
  public readonly archives: ArchiveService;
  public readonly radar: RadarService;
  public readonly nodeCounters: NodeCountersService;
  public readonly readOnDemand: boolean;
  public readonly browseCache: BrowseCache;

  private readonly workspaceFilesCleanJobScheduleId: string;
  private disposed = false;

  constructor(
    workspace: Workspace,
    account: WorkspaceAccount,
    parts?: WorkspaceParts
  ) {
    debug(`Initializing workspace service ${workspace.workspaceId}`);

    this.workspace = workspace;
    this.account = account;
    this.paths =
      parts?.paths ?? accountWorkspacePaths(account.app.path, workspace.userId);
    this.readOnDemand =
      account.app.meta.workspaceReadMode === 'on-demand' &&
      account.server.server.attributes.workspaceBrowse === true;

    this.database = account.app.kysely.build<WorkspaceDatabaseSchema>({
      path: this.paths.database,
      readonly: false,
    });
    this.browseCache = new BrowseCache(
      this.database,
      async () => (await account.app.storage.getLimits(this)).text
    );

    this.nodes = parts?.nodes(this) ?? new NodeService(this);
    this.nodeDuplicates = new NodeDuplicateService(this);
    this.recordBulk = new RecordBulkService(this);
    this.nodeInteractions = new NodeInteractionService(this);
    this.nodeReactions = new NodeReactionService(this);
    this.documents = new DocumentService(this);
    this.files = parts?.files(this) ?? new FileService(this);
    this.mutations = parts?.mutations(this) ?? new MutationService(this);
    this.keptValues = new KeptValueService(this);
    this.users = new UserService(this);
    this.collaborations = new CollaborationService(this);
    this.synchronizer = new SyncService(this);
    this.databaseAhead = new DatabaseAheadService(this);
    this.nodeAhead = new NodeAheadService(this);
    this.rootAhead = new RootAheadService(this);
    this.syncRepair = new SyncRepairService(this);
    this.fileAhead = new FileAheadService(this);
    this.archives = new ArchiveService(this);
    this.radar = new RadarService(this);
    this.nodeCounters = new NodeCountersService(this);

    this.workspaceFilesCleanJobScheduleId = `workspace.files.clean.${this.account.id}.${this.workspace.workspaceId}`;
  }

  /**
   * Whether this device holds the only copy of the workspace. Nothing is
   * missing from it then, and nothing in it may be dropped as a cache.
   */
  public get holdsEverything(): boolean {
    return false;
  }

  /** Searches where no server does it. Null: ask the server. */
  public searchHere(
    _input: BodySearchQueryInput
  ): Promise<BodySearchPage> | null {
    return null;
  }

  /** Reads a page for an export where no server does it. Null: ask the server. */
  public readExportHere(_nodeId: string): Promise<PageExportSnapshot> | null {
    return null;
  }

  /**
   * Whether this server hands a node's state back on request. Without it
   * this device keeps every state, as it did before, because nothing else
   * can give one back.
   */
  public get fetchesNodeStates(): boolean {
    return this.account.server.server.attributes.nodeStates === true;
  }

  public get syncOpenDocuments(): boolean {
    return (
      this.account.app.meta.type === 'web' &&
      !this.readOnDemand &&
      this.account.server.server.attributes.scopedDocumentSync === true
    );
  }

  public get workspaceId(): string {
    return this.workspace.workspaceId;
  }

  public get accountId(): string {
    return this.workspace.accountId;
  }

  public get userId(): string {
    return this.workspace.userId;
  }

  public get role(): WorkspaceRole {
    return this.workspace.role;
  }

  public get pageRoles(): GroupRoles {
    return this.workspace.pageRoles ?? {};
  }

  public get maxFileSize(): string | null | undefined {
    return this.workspace.maxFileSize;
  }

  public get status(): WorkspaceStatus {
    return this.workspace.status;
  }

  public get chatEnabled(): boolean {
    return (
      this.account.socket.chatEnabled &&
      this.account.server.server.attributes.chatEnabled !== false
    );
  }

  public get requiresVerifiedOfflineBody(): boolean {
    return (
      this.account.server.server.attributes.chatEnabled !== undefined ||
      this.account.socket.chatEnabled === false
    );
  }

  public async canReadCachedNode(nodeId: string): Promise<boolean> {
    if (this.chatEnabled) return true;
    const scope = await this.database
      .selectNoFrom(cachedNodeOutsideChat(nodeId).as('visible'))
      .executeTakeFirstOrThrow();
    return !!scope.visible;
  }

  /** The new values count at once. The promise follows the stored people. */
  public updateWorkspace(workspace: Workspace): Promise<void> {
    this.workspace.name = workspace.name;
    this.workspace.description = workspace.description;
    this.workspace.avatar = workspace.avatar;
    this.workspace.role = workspace.role;
    this.workspace.status = workspace.status;
    this.workspace.pageRoles = workspace.pageRoles;
    return this.applyRole();
  }

  // Runs at every start and account sync, so a failure is made good later.
  private async applyRole(): Promise<void> {
    try {
      await this.synchronizer.applyRole();
    } catch (error) {
      debug(`Could not apply the role to the stored people: ${error}`);
    }
  }

  public async init() {
    await this.migrate();
    await this.applyRole();
    await this.pruneNodeStates();
    // Before anything newer arrives, which they were not made in.
    await renewOlderEdits(this);
    await this.keptValues.init();
    // Account sign-in and workspace settings still use the existing client.
    // Workspace content arrives only through the page and list requests.
    if (this.readOnDemand) {
      await this.browseCache.init();
      return;
    }
    await this.collaborations.init();
    // Before changes arrive: a space that is shared again has to stay.
    await this.collaborations.finishRevocations();
    await this.archives.init();
    await this.synchronizer.init();
    await this.radar.init();
    await this.files.init();

    await this.account.app.jobs.upsertJobSchedule(
      this.workspaceFilesCleanJobScheduleId,
      {
        type: 'workspace.files.clean',
        userId: this.workspace.userId,
      },
      ms('1 minute'),
      {
        deduplication: {
          key: this.workspaceFilesCleanJobScheduleId,
          replace: true,
        },
      }
    );
  }

  protected async migrate(): Promise<void> {
    debug(
      `Migrating workspace database for workspace ${this.workspace.workspaceId}`
    );

    await migrateWorkspaceDatabase(this.database);
  }

  /**
   * Drops the states of nodes nothing is waiting to change, once.
   *
   * Every node that arrived from the server used to keep one, and in a
   * workspace built by an import that was the larger half of the database
   * while nothing read it: the screen draws from the attributes in `nodes`.
   *
   * This runs only against a server that can hand a state back, because the
   * copy kept here is otherwise the only one. A node with an unsent local
   * update keeps its state: that update was made against it, and taking the
   * update back needs it.
   */
  private async pruneNodeStates(): Promise<void> {
    const key = `${this.workspace.userId}.node-states`;
    if (
      !this.fetchesNodeStates ||
      !(await this.account.server.confirmNodeStatesAtStartup()) ||
      !this.fetchesNodeStates ||
      (await this.account.app.metadata.get('prune', key))
    ) {
      return;
    }

    try {
      await sql`
        delete from node_states
          where id not in (select node_id from node_updates)
      `.execute(this.database);
      // The pages they used are free but still in the file, and the file's
      // size is the point, so reclaim it once, here.
      await sql`vacuum`.execute(this.database);
      await this.account.app.metadata.set('prune', key, true);
    } catch (error) {
      debug(`Could not prune node states: ${error}`);
    }
  }

  // Close only this local service. Retain saved data and unsent changes.
  public async dispose(): Promise<void> {
    if (this.disposed) return;
    this.keptValues.destroy();
    try {
      this.synchronizer.destroy();
    } finally {
      try {
        this.radar.destroy();
      } finally {
        await this.database.destroy();
        this.disposed = true;
      }
    }
  }

  public async delete(strict = false): Promise<void> {
    try {
      await this.dispose();
      if (strict) this.account.app.retireWorkspace(this.workspace.userId, this);

      await this.account.app.kysely.delete(this.paths.database);
      await this.account.app.fs.delete(this.paths.directory);

      const deletedMetadata = await this.account.app.database
        .deleteFrom('metadata')
        .returningAll()
        .where('namespace', '=', this.workspace.userId)
        .execute();

      if (deletedMetadata.length > 0) {
        for (const metadata of deletedMetadata) {
          eventBus.publish({
            type: 'metadata.deleted',
            metadata: mapMetadata(metadata),
          });
        }
      }

      await this.account.app.jobs.removeJobSchedule(
        this.workspaceFilesCleanJobScheduleId
      );

      await this.account.app.database
        .deleteFrom('workspaces')
        .where('user_id', '=', this.workspace.userId)
        .execute();

      eventBus.publish({
        type: 'workspace.deleted',
        workspace: this.workspace,
      });
    } catch (error) {
      debug(`Error deleting workspace ${this.workspace.workspaceId}: ${error}`);
      if (strict) throw error;
    }
  }
}
