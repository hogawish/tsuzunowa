import { Kysely } from 'kysely';

import type {
  NodeMoveMutationInput,
  NodeMoveMutationOutput,
} from '@colanode/client/mutations';
import type {
  BodySearchPage,
  BodySearchQueryInput,
} from '@colanode/client/queries';
import { AppService } from '@colanode/client/services/app-service';
import { createLibraryAccount } from '@colanode/client/services/libraries/library-account';
import {
  LibraryAuthority,
  readLibraryRevision,
} from '@colanode/client/services/libraries/library-authority';
import {
  LibraryDatabaseSchema,
  migrateLibrary,
} from '@colanode/client/services/libraries/library-database';
import { LibraryFileService } from '@colanode/client/services/libraries/library-file-service';
import { moveInLibrary } from '@colanode/client/services/libraries/library-move';
import { readLibraryExport } from '@colanode/client/services/libraries/library-read-export';
import { searchLibrary } from '@colanode/client/services/libraries/library-search';
import { LibraryTrash } from '@colanode/client/services/libraries/library-trash';
import { LibraryManifest } from '@colanode/client/services/libraries/library-types';
import { NodeService } from '@colanode/client/services/workspaces/node-service';
import {
  WorkspacePaths,
  WorkspaceService,
} from '@colanode/client/services/workspaces/workspace-service';
import { type PageExportSnapshot, WorkspaceStatus } from '@colanode/core';

class LibraryNodeService extends NodeService {
  public override moveHere(
    input: NodeMoveMutationInput
  ): Promise<NodeMoveMutationOutput> {
    return moveInLibrary(this.workspace, input);
  }

  /** A deletion takes everything below the node, and can be taken back. */
  public override async deleteNode(
    nodeId: string
  ): Promise<'not_found' | undefined> {
    const node = await this.readDeletable(nodeId);
    if (!node) return 'not_found';
    const deleted = await (this.workspace as LibraryWorkspace).trash.add(
      nodeId
    );
    return deleted ? undefined : 'not_found';
  }
}

/**
 * A workspace whose only copy is on this device. The pages, databases and
 * bodies are written by the same services as in a shared workspace. What a
 * server does for those is done here instead, and nothing connects to one.
 */
export class LibraryWorkspace extends WorkspaceService {
  public readonly trash: LibraryTrash;
  private readonly authority: LibraryAuthority;

  constructor(
    app: AppService,
    manifest: LibraryManifest,
    paths: WorkspacePaths
  ) {
    super(
      {
        userId: manifest.userId,
        workspaceId: manifest.id,
        accountId: manifest.accountId,
        name: manifest.name,
        role: 'owner',
        status: WorkspaceStatus.Active,
      },
      createLibraryAccount(app, manifest),
      {
        paths,
        nodes: (workspace) => new LibraryNodeService(workspace),
        files: (workspace) => new LibraryFileService(workspace),
        mutations: (workspace) => new LibraryAuthority(workspace),
      }
    );
    this.authority = this.mutations as LibraryAuthority;
    this.trash = new LibraryTrash(
      this,
      this.files as LibraryFileService,
      this.libraryDatabase
    );
  }

  /** The same database, with the tables that only a library has. */
  public get libraryDatabase(): Kysely<LibraryDatabaseSchema> {
    return this.database as unknown as Kysely<LibraryDatabaseSchema>;
  }

  public override get holdsEverything(): boolean {
    return true;
  }

  public override searchHere(
    input: BodySearchQueryInput
  ): Promise<BodySearchPage> {
    return searchLibrary(this, input);
  }

  public override readExportHere(nodeId: string): Promise<PageExportSnapshot> {
    return readLibraryExport(this, nodeId);
  }

  public override get fetchesNodeStates(): boolean {
    return false;
  }

  public override get chatEnabled(): boolean {
    return false;
  }

  public override get requiresVerifiedOfflineBody(): boolean {
    return false;
  }

  public override async init(): Promise<void> {
    await this.migrate();
    await this.collaborations.init();
    await this.radar.init();
    await this.files.init();
    // What was written just before the app stopped is still in the queue.
    await this.authority.sync();
  }

  protected override migrate(): Promise<void> {
    return migrateLibrary(this.libraryDatabase);
  }

  public getRevision(): Promise<string> {
    return readLibraryRevision(this.database);
  }

  public override async dispose(): Promise<void> {
    await this.authority.close();
    await super.dispose();
  }

  /** Signing out and clearing a cache end here. Neither may reach a library. */
  public override async delete(): Promise<void> {
    throw new Error('A library is not removed together with an account.');
  }
}
