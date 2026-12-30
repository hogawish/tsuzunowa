import { sql } from 'kysely';

import {
  parseStorageChoice,
  resolveStorageLimits,
  STORAGE_CHOICE_NAMESPACE,
  StorageLimits,
} from '@colanode/client/lib/browser-storage';
import { AppService } from '@colanode/client/services/app-service';
import { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import {
  BrowserStorageClearResult,
  BrowserStorageUsage,
  WorkspaceStorageUsage,
} from '@colanode/client/types/storage';
import { createDebugger } from '@colanode/core';

const debug = createDebugger('desktop:service:storage');

/** Knows how much each workspace may keep on this device, and what it keeps. */
export class BrowserStorageService {
  private readonly app: AppService;
  private clearing = false;
  private lastClear: BrowserStorageClearResult | null = null;

  constructor(app: AppService) {
    this.app = app;
  }

  /** A library is no cache: what it holds is nowhere else. */
  private getCaches(): WorkspaceService[] {
    return this.app
      .getWorkspaces()
      .filter((workspace) => !workspace.holdsEverything);
  }

  public async getLimits(workspace: WorkspaceService): Promise<StorageLimits> {
    const { domain, server } = workspace.account.server;
    const choice = await this.app.metadata.get(
      STORAGE_CHOICE_NAMESPACE,
      domain
    );
    let chosen: unknown;
    try {
      chosen = choice ? JSON.parse(choice.value) : undefined;
    } catch {
      // An unreadable choice is no choice.
    }
    return resolveStorageLimits(
      server.attributes.browserStorage,
      parseStorageChoice(chosen)
    );
  }

  public async getUsage(): Promise<BrowserStorageUsage> {
    const workspaces: WorkspaceStorageUsage[] = [];
    for (const workspace of this.getCaches()) {
      try {
        workspaces.push(await this.measure(workspace));
      } catch (error) {
        // It may have been closed in the meantime.
        debug(`Could not measure workspace ${workspace.userId}: ${error}`);
      }
    }
    return { workspaces, clearing: this.clearing, lastClear: this.lastClear };
  }

  /**
   * Starts removing what can be fetched again. It goes on by itself, as it can
   * take longer than a tab waits for an answer; `getUsage` tells when it ended.
   */
  public startClear(): void {
    if (this.clearing) return;
    this.clearing = true;
    this.lastClear = null;
    void this.clear()
      .then((result) => {
        this.lastClear = result;
      })
      .finally(() => {
        this.clearing = false;
      });
  }

  private async clear(): Promise<BrowserStorageClearResult> {
    const total: BrowserStorageClearResult = {
      freedBytes: 0,
      unsentPages: 0,
      openPages: 0,
      unsentFiles: 0,
      openFiles: 0,
      failedWorkspaces: 0,
    };
    for (const workspace of this.getCaches()) {
      try {
        const before = sumUsage(await this.measure(workspace));
        if (workspace.readOnDemand) await workspace.browseCache.clear();
        const pages = await workspace.synchronizer.clearDocumentCache();
        const files = await workspace.files.clearFiles((fileId) =>
          this.app.mediator.isFileOpen(workspace.userId, fileId)
        );
        // Deleted rows leave their room inside the database file.
        await sql`vacuum`.execute(workspace.database);
        const after = sumUsage(await this.measure(workspace));
        total.freedBytes += Math.max(0, before - after);
        total.unsentPages += pages.unsent;
        total.openPages += pages.open;
        total.unsentFiles += files.unsent;
        total.openFiles += files.open;
      } catch (error) {
        debug(`Could not clear workspace ${workspace.userId}: ${error}`);
        total.failedWorkspaces++;
      }
    }
    return total;
  }

  private async measure(
    workspace: WorkspaceService
  ): Promise<WorkspaceStorageUsage> {
    const { database } = workspace;
    const text = await sql<{ bytes: number; pages: number }>`
      select
        (select coalesce(sum(octet_length(content)), 0) from documents)
        + (select coalesce(sum(length(state)), 0) from document_states)
        + (select coalesce(sum(length(data)), 0) from document_updates) as bytes,
        (select count(*) from documents) as pages
    `.execute(database);
    const pages = { ...text.rows[0]! };
    if (workspace.readOnDemand) {
      const cached = await workspace.browseCache.measure();
      pages.bytes += cached.bytes;
      pages.pages += cached.pages;
    }
    const file = await sql<{ used: number; free: number }>`
      select (page_count - freelist_count) * page_size as used,
        freelist_count * page_size as free
      from pragma_page_count, pragma_page_size, pragma_freelist_count
    `.execute(database);
    const { used, free } = file.rows[0]!;
    return {
      userId: workspace.userId,
      name: workspace.workspace.name,
      email: workspace.account.account.email,
      server: workspace.account.server.domain,
      text: pages,
      files: await workspace.files.measureFiles(),
      otherBytes: Math.max(0, used - pages.bytes),
      freeBytes: free,
    };
  }
}

const sumUsage = (usage: WorkspaceStorageUsage) =>
  usage.text.bytes + usage.files.bytes + usage.otherBytes + usage.freeBytes;
