import ky, { HTTPError, type Options } from 'ky';
import ms from 'ms';

import { SelectServer } from '@colanode/client/databases';
import { FeatureKey, isFeatureSupported } from '@colanode/client/lib';
import { eventBus } from '@colanode/client/lib/event-bus';
import { AddressRefusedError, refusalOptions } from '@colanode/client/lib/ky';
import { reconnectDelay } from '@colanode/client/lib/reconnect-delay';
import { readRetryAfter } from '@colanode/client/lib/retry-after';
import { keepRetryTime, readRetryTime } from '@colanode/client/lib/retry-times';
import { isServerOutdated } from '@colanode/client/lib/servers';
import { AppService } from '@colanode/client/services/app-service';
import {
  Server,
  ServerAttributes,
  ServerState,
} from '@colanode/client/types/servers';
import {
  BODY_FORM,
  createDebugger,
  ServerConfig,
  serverIntegrationsConfigSchema,
  serverAppearanceSchema,
  serverBrowserStorageSchema,
  serverNoticeSchema,
} from '@colanode/core';

const debug = createDebugger('desktop:service:server');

const readRequestedWait = (error: unknown): number | undefined =>
  error instanceof HTTPError && [429, 503].includes(error.response.status)
    ? readRetryAfter(error.response.headers)
    : undefined;

export class ServerService {
  private readonly app: AppService;

  private name: string;
  private avatar: string;
  private attributes: ServerAttributes;
  private createdAt: Date;
  private syncedAt: Date | null;
  private version: string;
  private state: ServerState;
  private isOutdated: boolean;
  private startupNodeStatesCheck?: Promise<boolean>;
  private retryTime = 0;

  public readonly domain: string;
  public readonly configUrl: string;
  public readonly socketBaseUrl: string;
  public readonly httpBaseUrl: string;

  constructor(app: AppService, server: SelectServer) {
    this.app = app;
    this.domain = server.domain;
    this.name = server.name;
    this.avatar = server.avatar;
    this.attributes = JSON.parse(server.attributes) ?? {};
    this.version = server.version;
    this.createdAt = new Date(server.created_at);
    this.syncedAt = server.synced_at ? new Date(server.synced_at) : null;
    this.configUrl = this.buildConfigUrl();
    this.socketBaseUrl = this.buildSocketBaseUrl();
    this.httpBaseUrl = this.buildHttpBaseUrl();
    this.isOutdated = isServerOutdated(server.version);

    this.state = {
      isAvailable: true,
      lastCheckedAt: new Date(),
      lastCheckedSuccessfullyAt: null,
      count: 0,
    };
  }

  public get server(): Server {
    return {
      domain: this.domain,
      name: this.name,
      avatar: this.avatar,
      attributes: this.attributes,
      version: this.version,
      createdAt: this.createdAt,
      syncedAt: this.syncedAt,
      state: this.state,
      configUrl: this.configUrl,
      isOutdated: this.isOutdated,
    };
  }

  public get isAvailable() {
    return this.state.isAvailable;
  }

  /** The server answers, but is not used from this address. */
  public get isRefused() {
    return !!this.state.refused;
  }

  /** The server asked for no new check before this time. */
  public get retryAt() {
    return this.retryTime;
  }

  /** Whether bodies can be sent there in the form that this app writes. */
  public get takesBodies() {
    return (this.attributes.bodyForm ?? 0) >= BODY_FORM;
  }

  public isFeatureSupported(feature: FeatureKey) {
    return isFeatureSupported(feature, this.version);
  }

  public async init(): Promise<void> {
    this.retryTime = await readRetryTime(this.app.database, this.waitNamespace);
    // It could not be used when it asked for that.
    if (this.isWaiting) this.state.isAvailable = false;

    const scheduleId = `server.sync.${this.domain}`;
    await this.app.jobs.upsertJobSchedule(
      scheduleId,
      {
        type: 'server.sync',
        server: this.domain,
      },
      ms('1 minute'),
      {
        deduplication: {
          key: scheduleId,
          replace: true,
        },
      }
    );

    await this.app.jobs.triggerJobSchedule(scheduleId);
  }

  private syncRequest = 0;
  private lastSyncResponse = 0;

  /** Does not ask while the server wants to be left alone. */
  public async sync(options?: Pick<Options, 'retry'>): Promise<boolean> {
    if (this.isWaiting) return false;
    const request = ++this.syncRequest;
    let refused: ServerState['refused'] = null;
    const config = await ServerService.fetchServerConfig(
      this.configUrl,
      options,
      (wait) => this.waitFor(wait)
    ).catch((error: unknown) => {
      if (!(error instanceof AddressRefusedError)) throw error;
      refused = { address: error.address };
      return null;
    });
    if (config) {
      // A pre-save poll can finish after the operator's refresh.
      const late = request < this.lastSyncResponse;
      const attributes: ServerAttributes = {
        ...this.attributes,
        sha: config.sha,
        awaitingSetup: config.awaitingSetup,
        bodySearch: config.bodySearch,
        workspaceBrowse: config.workspaceBrowse,
        scopedDocumentSync: config.scopedDocumentSync,
        nodeStates: config.nodeStates,
        filesOnOpen: config.filesOnOpen,
        archives: config.archives,
        bodyForm: config.bodyForm,
        nodeCheck: config.nodeCheck,
        chatEnabled: config.chatEnabled,
        appearance: late
          ? this.attributes.appearance
          : serverAppearanceSchema.safeParse(config.appearance).data,
        notice: late
          ? this.attributes.notice
          : serverNoticeSchema.safeParse(config.notice).data,
        browserStorage: late
          ? this.attributes.browserStorage
          : serverBrowserStorageSchema.safeParse(config.browserStorage).data,
        integrations: serverIntegrationsConfigSchema.safeParse(
          config.integrations
        ).data,
        account: config.account?.google.enabled
          ? {
              google: {
                enabled: config.account.google.enabled,
                clientId: config.account.google.clientId,
              },
            }
          : undefined,
      };

      this.attributes = attributes;
      this.lastSyncResponse = Math.max(request, this.lastSyncResponse);
      this.avatar = config.avatar;
      this.name = config.name;
      this.version = config.version;
      this.syncedAt = new Date();
      this.isOutdated = isServerOutdated(config.version);

      await this.app.database
        .updateTable('servers')
        .returningAll()
        .set({
          synced_at: new Date().toISOString(),
          avatar: config.avatar,
          name: config.name,
          version: config.version,
          attributes: JSON.stringify(attributes),
        })
        .where('domain', '=', this.domain)
        .executeTakeFirst();
    }

    this.updateState(config !== null, refused);
    return config !== null;
  }

  private get isWaiting() {
    return Date.now() < this.retryTime;
  }

  private get waitNamespace() {
    return `server:${this.domain}`;
  }

  private waitFor(wait: number): void {
    // Not exactly then, or the clients that were sent away together would
    // come back together.
    const until = Date.now() + wait + reconnectDelay(0);
    if (until <= this.retryTime) return;
    this.retryTime = until;
    void keepRetryTime(this.app.database, this.waitNamespace, until).catch(
      (error) => debug('Could not keep when to ask the server again', error)
    );
  }

  /** Another request learned that the server is not used from here. */
  public markRefused(address: string | null): void {
    if (this.state.refused?.address === address) return;
    this.updateState(false, { address });
  }

  private updateState(
    isAvailable: boolean,
    refused: ServerState['refused']
  ): void {
    const wasAvailable = this.state.isAvailable;
    this.state = {
      isAvailable,
      lastCheckedAt: new Date(),
      lastCheckedSuccessfullyAt: isAvailable ? new Date() : null,
      count: this.state.count + 1,
      refused,
    };
    if (wasAvailable !== isAvailable) {
      eventBus.publish({
        type: 'server.availability.changed',
        domain: this.domain,
        isAvailable,
      });
    }
    eventBus.publish({
      type: 'server.updated',
      server: this.server,
    });
  }

  public confirmNodeStatesAtStartup(): Promise<boolean> {
    // Multiple workspaces can start on this server. Verify the live config
    // once before any of them relies on the cached flag to discard states.
    this.startupNodeStatesCheck ??= (
      this.isWaiting
        ? Promise.resolve(null)
        : ServerService.fetchServerConfig(
            this.configUrl,
            { cache: 'no-store', retry: 0, timeout: ms('2 seconds') },
            (wait) => this.waitFor(wait)
          )
    )
      .catch(() => null)
      .then((config) => {
        this.attributes.nodeStates = config?.nodeStates;
        if (config) this.attributes.filesOnOpen = config.filesOnOpen;
        if (config) this.attributes.archives = config.archives;
        if (config) this.attributes.bodyForm = config.bodyForm;
        if (config) this.attributes.nodeCheck = config.nodeCheck;
        return config?.nodeStates === true;
      });
    return this.startupNodeStatesCheck;
  }

  /**
   * Null when the server is unreachable. Throws when it refuses this address.
   * `onWait` gets how long the server asks to be left alone.
   */
  public static async fetchServerConfig(
    configUrl: URL | string,
    options?: Options & { cache?: 'no-store' },
    onWait?: (wait: number) => void
  ) {
    try {
      const response = await ky
        .create(refusalOptions())
        .extend({
          retry: {
            // The wait is for every request, and not for this one alone.
            shouldRetry: ({ error }) =>
              error instanceof AddressRefusedError ||
              readRequestedWait(error) !== undefined
                ? false
                : undefined,
          },
        })
        .get(configUrl, options)
        .json<ServerConfig>();
      return response;
    } catch (error) {
      if (error instanceof AddressRefusedError) throw error;
      const wait = readRequestedWait(error);
      if (wait !== undefined) onWait?.(wait);
      debug(
        `Server with config URL ${configUrl.toString()} is unavailable. ${error}`
      );
    }

    return null;
  }

  private buildConfigUrl() {
    const protocol = this.attributes.insecure ? 'http' : 'https';
    return this.buildBaseUrl(protocol) + '/config';
  }

  private buildHttpBaseUrl() {
    const protocol = this.attributes.insecure ? 'http' : 'https';
    return this.buildBaseUrl(protocol) + '/client';
  }

  private buildSocketBaseUrl() {
    const protocol = this.attributes.insecure ? 'ws' : 'wss';
    return this.buildBaseUrl(protocol) + '/client';
  }

  private buildBaseUrl(protocol: string) {
    const prefix = this.attributes.pathPrefix
      ? `/${this.attributes.pathPrefix}`
      : '';

    return `${protocol}://${this.domain}${prefix}`;
  }
}
