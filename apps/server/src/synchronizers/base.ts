import { SynchronizerInput, SynchronizerOutputMessage } from '@colanode/core';
import {
  readSyncPosition,
  type SyncTable,
} from '@colanode/server/lib/sync-position';
import { Event } from '@colanode/server/types/events';
import { ConnectedUser } from '@colanode/server/types/users';

export type SynchronizerStatus = 'pending' | 'fetching';

export abstract class BaseSynchronizer<T extends SynchronizerInput> {
  public readonly id: string;
  public readonly user: ConnectedUser;
  public readonly input: T;
  public readonly cursor: string;

  protected status: SynchronizerStatus = 'pending';

  /**
   * The last read stopped at a change that somebody was still writing. No event
   * may follow when that ends, as it can also fail, so it has to be read again.
   */
  public isHeld = false;

  constructor(id: string, user: ConnectedUser, input: T, cursor: string) {
    this.id = id;
    this.user = user;
    this.input = input;
    this.cursor = cursor;
  }

  /** The last revision that a read may return. To be asked before the rows. */
  protected async readPosition(table: SyncTable, scope: string) {
    const { revision, isHeld } = await readSyncPosition(table, scope);
    this.isHeld = isHeld;
    return revision;
  }

  // Sent once a stream has nothing left to read. Without it the client
  // cannot tell a finished stream from a slow one: both are silence.
  public caughtUp(): SynchronizerOutputMessage<T> {
    return {
      type: 'synchronizer.output',
      userId: this.user.userId,
      id: this.id,
      items: [],
    };
  }

  public abstract fetchData(): Promise<SynchronizerOutputMessage<T> | null>;
  public abstract acceptsEvent(event: Event): boolean;
  public abstract fetchDataFromEvent(
    event: Event
  ): Promise<SynchronizerOutputMessage<T> | null>;
}
