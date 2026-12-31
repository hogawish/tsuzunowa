import { sql } from 'kysely';

import {
  isOpenDocumentInput,
  readsBlockText,
  SynchronizerOutputMessage,
  SyncDocumentUpdatesInput,
  SyncOpenDocumentUpdatesInput,
  SyncDocumentUpdateData,
} from '@colanode/core';
import { encodeState, holdsBlockText, mergeUpdates } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import { SelectDocumentUpdate } from '@colanode/server/data/schema';
import { isInsideArchive } from '@colanode/server/lib/archive-filter';
import { chatPolicyAllowsNode } from '@colanode/server/lib/chat-policy';
import { createLogger } from '@colanode/server/lib/logger';
import { BaseSynchronizer } from '@colanode/server/synchronizers/base';
import { Event } from '@colanode/server/types/events';

const logger = createLogger('document-update-synchronizer');

// Share the read and encoding for subscribers at the same cursor. Remove
// the batch before reading so a request woken by a newer commit can't join
// an older snapshot. SocketConnection authorizes each recipient separately.
export type DocumentUpdateWindows = Map<
  string,
  Promise<SyncDocumentUpdateData[]>
>;
const pendingDocumentWindows: DocumentUpdateWindows = new Map();

export class DocumentUpdateSynchronizer<
  T extends SyncDocumentUpdatesInput | SyncOpenDocumentUpdatesInput,
> extends BaseSynchronizer<T> {
  private get documentId() {
    return isOpenDocumentInput(this.input) ? this.input.documentId : undefined;
  }

  public async fetchData(
    eventWindows?: DocumentUpdateWindows
  ): Promise<SynchronizerOutputMessage<T> | null> {
    const documentId = this.documentId;
    const items = documentId
      ? await this.fetchDocumentWindow(documentId, eventWindows)
      : await this.readItems();
    if (items.length === 0) return null;
    return {
      type: 'synchronizer.output',
      userId: this.user.userId,
      id: this.id,
      items: items.map((item) => ({
        cursor: item.revision,
        data: item,
      })),
    };
  }

  public async fetchDataFromEvent(
    event: Event
  ): Promise<SynchronizerOutputMessage<T> | null> {
    if (!this.acceptsEvent(event)) {
      return null;
    }

    return this.fetchData();
  }

  private fetchDocumentWindow(
    documentId: string,
    eventWindows?: DocumentUpdateWindows
  ): Promise<SyncDocumentUpdateData[]> {
    const key = JSON.stringify([
      this.user.workspaceId,
      this.input.rootId,
      documentId,
      this.cursor,
      readsBlockText(this.input),
    ]);
    const windows = eventWindows ?? pendingDocumentWindows;
    const pending = windows.get(key);
    if (pending) return pending;

    // Event-triggered requests share a window even if their authorization
    // queries finish at different times. A newer event uses its own map.
    if (eventWindows) {
      const window = this.readItems();
      eventWindows.set(key, window);
      return window;
    }

    const window = new Promise<SyncDocumentUpdateData[]>((resolve, reject) => {
      setImmediate(() => {
        pendingDocumentWindows.delete(key);
        void this.readItems().then(resolve, reject);
      });
    });
    pendingDocumentWindows.set(key, window);
    return window;
  }

  private async fetchDocumentUpdates() {
    if (this.status === 'fetching') {
      return [];
    }

    this.status = 'fetching';

    try {
      const documentId = this.documentId;
      // The updates of one document are committed in the order of their
      // revisions, as each checks that the document still has the one before.
      const position = documentId
        ? undefined
        : await this.readPosition('document_updates', this.input.rootId);
      let query = database
        .selectFrom('document_updates')
        .selectAll()
        .where('root_id', '=', this.input.rootId)
        .where('workspace_id', '=', this.user.workspaceId)
        .where('revision', '>', this.cursor)
        .$if(position !== undefined, (query) =>
          query.where('revision', '<=', position!)
        )
        .where(
          chatPolicyAllowsNode(
            sql.ref('document_updates.document_id'),
            sql.ref('document_updates.workspace_id')
          )
        )
        .orderBy('revision', 'asc');
      if (documentId) {
        query = query.where('document_id', '=', documentId);
      } else if ('archives' in this.input && this.input.archives) {
        query = query.where((eb) =>
          eb.not(isInsideArchive(sql.ref('document_updates.document_id')))
        );
      }
      if (!documentId || this.cursor !== '0')
        return this.untilUnreadable(await query.limit(100).execute());

      // The initial CRDT state and its delta cursor share the same SQL snapshot.
      const updates = this.untilUnreadable(await query.execute());
      const latest = updates.at(-1);
      if (!latest || updates.length === 1) return updates;
      return [
        {
          ...latest,
          data: Buffer.from(mergeUpdates(updates.map((update) => update.data))),
          merged_updates: updates.flatMap((update) => [
            {
              id: update.id,
              createdAt: update.created_at.toISOString(),
              createdBy: update.created_by,
            },
            ...(update.merged_updates ?? []),
          ]),
        },
      ];
    } catch (error) {
      logger.error(
        {
          err: error,
          userId: this.user.userId,
          workspaceId: this.user.workspaceId,
          inputType: this.input.type,
          ...('rootId' in this.input ? { rootId: this.input.rootId } : {}),
        },
        'Error fetching document updates for sync'
      );
    } finally {
      this.status = 'pending';
    }

    return [];
  }

  /**
   * An app that cannot read what comes next is not told that it has it: once it
   * is a newer one it goes on from there.
   */
  private untilUnreadable(updates: SelectDocumentUpdate[]) {
    if (readsBlockText(this.input)) return updates;
    const end = updates.findIndex(({ data }) => holdsBlockText(data));
    return end === -1 ? updates : updates.slice(0, end);
  }

  private async readItems(): Promise<SyncDocumentUpdateData[]> {
    const updates: SelectDocumentUpdate[] = await this.fetchDocumentUpdates();
    return updates.map((documentUpdate) => ({
      id: documentUpdate.id,
      documentId: documentUpdate.document_id,
      rootId: documentUpdate.root_id,
      workspaceId: documentUpdate.workspace_id,
      revision: documentUpdate.revision.toString(),
      data: encodeState(documentUpdate.data),
      createdAt: documentUpdate.created_at.toISOString(),
      createdBy: documentUpdate.created_by,
      mergedUpdates: documentUpdate.merged_updates,
    }));
  }

  public acceptsEvent(event: Event) {
    if (
      event.type === 'document.update.created' &&
      event.rootId === this.input.rootId &&
      (!this.documentId ||
        (event.documentId === this.documentId &&
          event.workspaceId === this.user.workspaceId))
    ) {
      return true;
    }

    return false;
  }
}
