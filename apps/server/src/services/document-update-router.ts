import {
  getIdType,
  IdType,
  isOpenDocumentInput,
  type SynchronizerInput,
} from '@colanode/core';
import type { DocumentUpdateWindows } from '@colanode/server/synchronizers/document-updates';
import type { DocumentUpdateCreatedEvent } from '@colanode/server/types/events';

type Wake = (
  event: DocumentUpdateCreatedEvent,
  windows: DocumentUpdateWindows
) => Promise<void>;

export class DocumentUpdateRouter {
  private readonly routes = new Map<string, Set<Wake>>();

  public subscribe(
    workspaceId: string,
    input: SynchronizerInput,
    wake: Wake
  ): (() => void) | undefined {
    let key: string;
    if (isOpenDocumentInput(input)) {
      key = JSON.stringify([
        workspaceId,
        input.rootId,
        'document.scoped.updates',
        input.documentId,
      ]);
    } else if (
      input.type === 'document.updates' ||
      input.type === 'document.updates.text'
    ) {
      key = JSON.stringify([workspaceId, input.rootId, 'document.updates']);
    } else if (input.type === 'record.activity') {
      key = JSON.stringify([workspaceId, input.rootId, input.type]);
    } else {
      return undefined;
    }
    const listeners = this.routes.get(key) ?? new Set<Wake>();
    listeners.add(wake);
    this.routes.set(key, listeners);
    return () => {
      listeners.delete(wake);
      if (listeners.size === 0 && this.routes.get(key) === listeners)
        this.routes.delete(key);
    };
  }

  public async publish(event: DocumentUpdateCreatedEvent): Promise<void> {
    const { workspaceId, rootId, documentId } = event;
    const keys = [
      JSON.stringify([
        workspaceId,
        rootId,
        'document.scoped.updates',
        documentId,
      ]),
      JSON.stringify([workspaceId, rootId, 'document.updates']),
    ];
    if (getIdType(documentId) === IdType.Record)
      keys.push(JSON.stringify([workspaceId, rootId, 'record.activity']));
    const windows: DocumentUpdateWindows = new Map();
    const jobs: Promise<void>[] = [];
    for (const key of keys) {
      for (const wake of this.routes.get(key) ?? []) {
        jobs.push(wake(event, windows));
      }
    }
    await Promise.all(jobs);
  }
}
