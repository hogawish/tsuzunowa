import ky, { KyInstance } from 'ky';
import { Kysely, Migration, Migrator } from 'kysely';
import ms from 'ms';

import {
  AppDatabaseSchema,
  SelectServer,
  SelectWorkspace,
  appDatabaseMigrations,
} from '@colanode/client/databases/app';
import { Mediator } from '@colanode/client/handlers';
import { eventBus } from '@colanode/client/lib/event-bus';
import { refusalOptions } from '@colanode/client/lib/ky';
import { mapAccount, mapWorkspace } from '@colanode/client/lib/mappers';
import { readInstanceId } from '@colanode/client/lib/server-instance';
import { AccountService } from '@colanode/client/services/accounts/account-service';
import { AccountSessions } from '@colanode/client/services/accounts/account-sessions';
import { AppMeta } from '@colanode/client/services/app-meta';
import { AssetService } from '@colanode/client/services/asset-service';
import { BrowserStorageService } from '@colanode/client/services/browser-storage-service';
import { FileSystem } from '@colanode/client/services/file-system';
import { JobService } from '@colanode/client/services/job-service';
import { KyselyService } from '@colanode/client/services/kysely-service';
import { MetadataService } from '@colanode/client/services/metadata-service';
import { PathService } from '@colanode/client/services/path-service';
import { ServerService } from '@colanode/client/services/server-service';
import { SyncScheduler } from '@colanode/client/services/sync-scheduler';
import { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import { Account } from '@colanode/client/types/accounts';
import { ServerAttributes } from '@colanode/client/types/servers';
import {
  ApiHeader,
  build,
  createDebugger,
  generateFractionalIndex,
  generateId,
  IdType,
  serverIntegrationsConfigSchema,
  serverAppearanceSchema,
  serverBrowserStorageSchema,
  serverDesktopAppSchema,
  serverNoticeSchema,
} from '@colanode/core';

const debug = createDebugger('desktop:service:app');

/**
 * Raised when no stored account can be opened, or stored workspaces fail with no usable account.
 * Having none and failing on all of them are different states: the first is
 * a device with nothing on it yet, the second is a fault worth retrying, so
 * it must not pass for an empty device.
 */
export class AppStartupFailure extends Error {}

/**
 * Starts each entry on its own, so one that fails does not keep the rest
 * from opening. Returns how many were tried and how many failed.
 */
const initEach = async <T>(
  entries: T[],
  describe: (entry: T) => string,
  init: (entry: T) => Promise<unknown>
): Promise<{ attempted: number; failed: number }> => {
  let failed = 0;
  for (const entry of entries) {
    try {
      await init(entry);
    } catch (error) {
      failed += 1;
      debug(`Could not start ${describe(entry)}`, error);
    }
  }
  return { attempted: entries.length, failed };
};

export class AppService {
  private readonly servers: Map<string, ServerService> = new Map();
  private readonly accounts: Map<string, AccountService> = new Map();
  private readonly workspaces: Map<string, WorkspaceService> = new Map();
  private readonly workspaceInitializations = new Map<
    string,
    Promise<WorkspaceService>
  >();
  private readonly adopted = new Set<WorkspaceService>();
  private readonly eventSubscriptionId: string;

  public readonly accountSessions = new AccountSessions();
  public readonly meta: AppMeta;
  public readonly fs: FileSystem;
  public readonly path: PathService;
  public readonly database: Kysely<AppDatabaseSchema>;
  public readonly metadata: MetadataService;
  public readonly storage: BrowserStorageService;
  public readonly kysely: KyselyService;
  public readonly mediator: Mediator;
  public readonly syncScheduler?: SyncScheduler;
  public readonly assets: AssetService;
  public readonly jobs: JobService;
  public readonly client: KyInstance;

  constructor(
    meta: AppMeta,
    fs: FileSystem,
    kysely: KyselyService,
    path: PathService
  ) {
    this.meta = meta;
    this.fs = fs;
    this.path = path;
    this.kysely = kysely;
    if (meta.type === 'web') {
      this.syncScheduler = new SyncScheduler();
    }

    this.database = kysely.build<AppDatabaseSchema>({
      path: path.appDatabase,
      readonly: false,
    });

    this.mediator = new Mediator(this);
    this.assets = new AssetService(this);
    this.jobs = new JobService(this);

    this.client = ky.create({
      ...refusalOptions((url, { address }) => {
        for (const server of this.servers.values())
          if (url.startsWith(`${server.httpBaseUrl}/`))
            server.markRefused(address);
      }),
      headers: {
        [ApiHeader.ClientType]: this.meta.type,
        [ApiHeader.ClientPlatform]: this.meta.platform,
        [ApiHeader.ClientVersion]: build.version,
      },
      timeout: ms('30 seconds'),
    });

    this.metadata = new MetadataService(this);
    this.storage = new BrowserStorageService(this);

    this.eventSubscriptionId = eventBus.subscribe((event) => {
      if (event.type === 'account.deleted') {
        this.accounts.delete(event.account.id);
      } else if (event.type === 'workspace.deleted') {
        this.workspaces.delete(event.workspace.userId);
      }
    });
  }

  public async migrate(): Promise<void> {
    debug('Migrating app database');

    const migrator = new Migrator({
      db: this.database,
      provider: {
        getMigrations(): Promise<Record<string, Migration>> {
          return Promise.resolve(appDatabaseMigrations);
        },
      },
    });

    const { error } = await migrator.migrateToLatest();
    if (error) throw error;
  }

  public getAccount(id: string): AccountService | null {
    return this.accounts.get(id) ?? null;
  }

  public getWorkspace(userId: string): WorkspaceService | null {
    return this.workspaces.get(userId) ?? null;
  }

  /** Serves a workspace that no account on this device lists. */
  public adoptWorkspace(service: WorkspaceService): void {
    if (this.workspaces.has(service.userId))
      throw new Error('This workspace is already open.');
    this.workspaces.set(service.userId, service);
    this.adopted.add(service);
  }

  /** Stop returning a disposed workspace while its durable row awaits cleanup. */
  public retireWorkspace(userId: string, service: WorkspaceService): void {
    if (this.workspaces.get(userId) === service) this.workspaces.delete(userId);
    this.adopted.delete(service);
  }

  /** Those the tables of the app do not know, with an account of their own. */
  public getAdoptedWorkspaces(): WorkspaceService[] {
    return Array.from(this.adopted);
  }

  public getAccounts(): AccountService[] {
    return Array.from(this.accounts.values());
  }

  public getServers(): ServerService[] {
    return Array.from(this.servers.values());
  }

  public getWorkspaces(): WorkspaceService[] {
    return Array.from(this.workspaces.values());
  }

  public getServer(domain: string): ServerService | null {
    return this.servers.get(domain) ?? null;
  }

  public async init(): Promise<void> {
    await this.migrate();
    await this.initServers();
    await this.initAccounts();
    await this.initWorkspaces();
    await this.fs.makeDirectory(this.path.temp);
    await this.jobs.init();
    await this.initJobSchedules();

    // make sure there is at least one tab in desktop app
    if (this.meta.type === 'desktop') {
      const tabs = await this.database.selectFrom('tabs').selectAll().execute();
      if (tabs.length === 0) {
        await this.database
          .insertInto('tabs')
          .values({
            id: generateId(IdType.Tab),
            location: '/',
            index: generateFractionalIndex(),
            last_active_at: new Date().toISOString(),
            created_at: new Date().toISOString(),
          })
          .execute();
      }
    }
  }

  private async initServers(): Promise<void> {
    const servers = await this.database
      .selectFrom('servers')
      .selectAll()
      .execute();

    for (const server of servers) {
      await this.initServer(server);
    }
  }

  private async initAccounts(): Promise<void> {
    // A failure to read the table at all is a fault of the database itself,
    // not of one account, and is left to propagate.
    const accounts = await this.database
      .selectFrom('accounts')
      .selectAll()
      .execute();

    const { attempted, failed } = await initEach(
      accounts,
      (account) => `account ${account.id}`,
      (account) => this.initAccount(mapAccount(account))
    );

    if (attempted > 0 && failed === attempted) {
      throw new AppStartupFailure('No account on this device could be opened.');
    }
  }

  private async initWorkspaces(): Promise<void> {
    const workspaces = await this.database
      .selectFrom('workspaces')
      .selectAll()
      .execute();

    const { attempted, failed } = await initEach(
      workspaces,
      (workspace) => `workspace ${workspace.user_id}`,
      (workspace) => this.initWorkspace(workspace)
    );

    if (attempted > 0 && failed === attempted && this.accounts.size === 0) {
      throw new AppStartupFailure(
        'No workspace on this device could be opened.'
      );
    }
  }

  public async initAccount(account: Account): Promise<AccountService> {
    if (this.accounts.has(account.id)) {
      return this.accounts.get(account.id)!;
    }

    const server = this.servers.get(account.server);
    if (!server) {
      throw new Error('Server not found');
    }

    const accountService = new AccountService(account, server, this);
    try {
      await accountService.init();
    } catch (error) {
      accountService.dispose();
      throw error;
    }

    this.accounts.set(account.id, accountService);
    return accountService;
  }

  public async initServer(server: SelectServer): Promise<ServerService> {
    if (this.servers.has(server.domain)) {
      return this.servers.get(server.domain)!;
    }

    const serverService = new ServerService(this, server);
    await serverService.init();

    this.servers.set(server.domain, serverService);
    return serverService;
  }

  public async initWorkspace(
    workspace: SelectWorkspace
  ): Promise<WorkspaceService> {
    const userId = workspace.user_id;
    const existing = this.workspaces.get(userId);
    if (existing) return existing;

    const pending = this.workspaceInitializations.get(userId);
    if (pending) return pending;

    const account = this.accounts.get(workspace.account_id);
    if (!account) {
      throw new Error('Account not found');
    }

    const workspaceService = new WorkspaceService(
      mapWorkspace(workspace),
      account
    );
    const initialization = workspaceService
      .init()
      .then(() => {
        this.workspaces.set(userId, workspaceService);
        return workspaceService;
      })
      .catch(async (error: unknown) => {
        try {
          await workspaceService.dispose();
        } catch (cleanupError) {
          debug(
            'Could not dispose failed workspace initialization',
            cleanupError
          );
        }
        throw error;
      });
    this.workspaceInitializations.set(userId, initialization);
    try {
      return await initialization;
    } finally {
      this.workspaceInitializations.delete(userId);
    }
  }

  public async createServer(url: URL): Promise<ServerService | null> {
    const domain = url.host;
    if (this.servers.has(domain)) {
      return this.servers.get(domain)!;
    }

    const config = await ServerService.fetchServerConfig(url);
    if (!config) {
      return null;
    }

    const attributes: ServerAttributes = {
      instanceId: readInstanceId(config.instanceId),
      sha: config.sha,
      awaitingSetup: config.awaitingSetup,
      bodySearch: config.bodySearch,
      workspaceBrowse: config.workspaceBrowse,
      scopedDocumentSync: config.scopedDocumentSync,
      nodeStates: config.nodeStates,
      filesOnOpen: config.filesOnOpen,
      archives: config.archives,
      trashDays: config.trashDays,
      bodyForm: config.bodyForm,
      nodeCheck: config.nodeCheck,
      chatEnabled: config.chatEnabled,
      desktopApp: serverDesktopAppSchema.safeParse(config.desktopApp).data,
      appearance: serverAppearanceSchema.safeParse(config.appearance).data,
      browserStorage: serverBrowserStorageSchema.safeParse(
        config.browserStorage
      ).data,
      notice: serverNoticeSchema.safeParse(config.notice).data,
      integrations: serverIntegrationsConfigSchema.safeParse(
        config.integrations
      ).data,
      pathPrefix: config.pathPrefix,
      insecure: url.protocol === 'http:',
      signInProvider: config.account?.provider,
      account: config.account?.google.enabled
        ? {
            google: {
              enabled: config.account.google.enabled,
              clientId: config.account.google.clientId,
            },
          }
        : undefined,
    };

    const createdServer = await this.database
      .insertInto('servers')
      .values({
        domain,
        attributes: JSON.stringify(attributes),
        avatar: config.avatar,
        name: config.name,
        version: config.version,
        created_at: new Date().toISOString(),
      })
      .returningAll()
      .executeTakeFirst();

    if (!createdServer) {
      return null;
    }

    const serverService = await this.initServer(createdServer);

    eventBus.publish({
      type: 'server.created',
      server: serverService.server,
    });

    return serverService;
  }

  public async deleteServer(domain: string): Promise<void> {
    const server = this.servers.get(domain);
    if (!server) {
      return;
    }

    for (const account of this.accounts.values()) {
      if (account.server.domain === domain) {
        await account.logout();
      }
    }

    const deletedServer = await this.database
      .deleteFrom('servers')
      .returningAll()
      .where('domain', '=', domain)
      .executeTakeFirst();

    this.servers.delete(domain);

    if (deletedServer) {
      eventBus.publish({
        type: 'server.deleted',
        server: server.server,
      });
    }
  }

  private async initJobSchedules(): Promise<void> {
    await this.initTempFilesCleanJobSchedule();
    await this.initAvatarsCleanJobSchedule();
  }

  private async initTempFilesCleanJobSchedule(): Promise<void> {
    const scheduleId = 'temp.files.clean';
    await this.jobs.upsertJobSchedule(
      scheduleId,
      {
        type: 'temp.files.clean',
      },
      ms('5 minutes'),
      {
        deduplication: {
          key: scheduleId,
          replace: true,
        },
      }
    );
  }

  private async initAvatarsCleanJobSchedule(): Promise<void> {
    const scheduleId = 'avatars.clean';
    await this.jobs.upsertJobSchedule(
      scheduleId,
      {
        type: 'avatars.clean',
      },
      ms('1 day'),
      {
        deduplication: {
          key: scheduleId,
          replace: true,
        },
      }
    );
  }
}
