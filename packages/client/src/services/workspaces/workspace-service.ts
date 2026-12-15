import { Kysely, Migration, Migrator, sql } from 'kysely';
import ms from 'ms';

import {
  WorkspaceDatabaseSchema,
  workspaceDatabaseMigrations,
} from '@colanode/client/databases/workspace';
import { eventBus } from '@colanode/client/lib/event-bus';
import { cachedNodeOutsideChat } from '@colanode/client/lib/chat-policy';
import { mapMetadata } from '@colanode/client/lib/mappers';
import { AccountService } from '@colanode/client/services/accounts/account-service';
import { BrowseCache } from '@colanode/client/services/workspaces/browse-cache';
import { CollaborationService } from '@colanode/client/services/workspaces/collaboration-service';
import { DocumentService } from '@colanode/client/services/workspaces/document-service';
import { FileService } from '@colanode/client/services/workspaces/file-service';
import { MutationService } from '@colanode/client/services/workspaces/mutation-service';
import { NodeCountersService } from '@colanode/client/services/workspaces/node-counters-service';
import { NodeInteractionService } from '@colanode/client/services/workspaces/node-interaction-service';
import { NodeReactionService } from '@colanode/client/services/workspaces/node-reaction-service';
import { NodeService } from '@colanode/client/services/workspaces/node-service';
import { RadarService } from '@colanode/client/services/workspaces/radar-service';
import { SyncService } from '@colanode/client/services/workspaces/sync-service';
import { UserService } from '@colanode/client/services/workspaces/user-service';
import { Workspace } from '@colanode/client/types/workspaces';
import { createDebugger, WorkspaceRole, WorkspaceStatus } from '@colanode/core';

const debug = createDebugger('desktop:service:workspace');

export class WorkspaceService {
  public readonly workspace: Workspace;
  public readonly database: Kysely<WorkspaceDatabaseSchema>;
  public readonly account: AccountService;
  public readonly nodes: NodeService;
  public readonly documents: DocumentService;
  public readonly nodeInteractions: NodeInteractionService;
  public readonly nodeReactions: NodeReactionService;
  public readonly files: FileService;
  public readonly mutations: MutationService;
  public readonly users: UserService;
  public readonly collaborations: CollaborationService;
  public readonly synchronizer: SyncService;
  public readonly radar: RadarService;
  public readonly nodeCounters: NodeCountersService;
  public readonly readOnDemand: boolean;
  public readonly browseCache: BrowseCache;

  private readonly workspaceFilesCleanJobScheduleId: string;

  constructor(workspace: Workspace, account: AccountService) {
    debug(`Initializing workspace service ${workspace.workspaceId}`);

    this.workspace = workspace;
    this.account = account;
    this.readOnDemand =
      account.app.meta.workspaceReadMode === 'on-demand' &&
      account.server.server.attributes.workspaceBrowse === true;

    this.database = account.app.kysely.build<WorkspaceDatabaseSchema>({
      path: account.app.path.workspaceDatabase(this.workspace.userId),
      readonly: false,
    });
    this.browseCache = new BrowseCache(this.database);

    this.nodes = new NodeService(this);
    this.nodeInteractions = new NodeInteractionService(this);
    this.nodeReactions = new NodeReactionService(this);
    this.documents = new DocumentService(this);
    this.files = new FileService(this);
    this.mutations = new MutationService(this);
    this.users = new UserService(this);
    this.collaborations = new CollaborationService(this);
    this.synchronizer = new SyncService(this);
    this.radar = new RadarService(this);
    this.nodeCounters = new NodeCountersService(this);

    this.workspaceFilesCleanJobScheduleId = `workspace.files.clean.${this.account.id}.${this.workspace.workspaceId}`;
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

  public updateWorkspace(workspace: Workspace): void {
    this.workspace.name = workspace.name;
    this.workspace.description = workspace.description;
    this.workspace.avatar = workspace.avatar;
    this.workspace.role = workspace.role;
  }

  public async init() {
    await this.migrate();
    // Account sign-in and workspace settings still use the existing client.
    // Workspace content arrives only through the page and list requests.
    if (this.readOnDemand) {
      await this.browseCache.init();
      return;
    }
    await this.collaborations.init();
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

  private async migrate(): Promise<void> {
    debug(
      `Migrating workspace database for workspace ${this.workspace.workspaceId}`
    );

    const migrator = new Migrator({
      db: this.database,
      provider: {
        getMigrations(): Promise<Record<string, Migration>> {
          return Promise.resolve(workspaceDatabaseMigrations);
        },
      },
    });

    const { results } = await migrator.migrateToLatest();

    // Dropping the node states leaves the pages they used free but still in
    // the file. The point of dropping them is the file's size, so reclaim it
    // once, here, rather than on every start.
    const droppedStates = results?.some(
      (result) =>
        result.migrationName === '00024-drop-unused-node-states' &&
        result.status === 'Success'
    );

    if (droppedStates) {
      await sql`vacuum`.execute(this.database);
    }
  }

  public async delete(): Promise<void> {
    try {
      this.database.destroy();
      this.synchronizer.destroy();
      this.radar.destroy();

      const databasePath = this.account.app.path.workspaceDatabase(
        this.workspace.userId
      );

      await this.account.app.kysely.delete(databasePath);

      const workspacePath = this.account.app.path.workspace(
        this.workspace.userId
      );

      await this.account.app.fs.delete(workspacePath);

      await this.account.app.database
        .deleteFrom('workspaces')
        .where('user_id', '=', this.workspace.userId)
        .execute();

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

      eventBus.publish({
        type: 'workspace.deleted',
        workspace: this.workspace,
      });
    } catch (error) {
      debug(`Error deleting workspace ${this.workspace.workspaceId}: ${error}`);
    }
  }
}
