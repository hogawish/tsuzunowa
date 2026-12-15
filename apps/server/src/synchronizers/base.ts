import { SynchronizerInput, SynchronizerOutputMessage } from '@colanode/core';
import { Event } from '@colanode/server/types/events';
import { ConnectedUser } from '@colanode/server/types/users';

export type SynchronizerStatus = 'pending' | 'fetching';

export abstract class BaseSynchronizer<T extends SynchronizerInput> {
  public readonly id: string;
  public readonly user: ConnectedUser;
  public readonly input: T;
  public readonly cursor: string;

  protected status: SynchronizerStatus = 'pending';

  constructor(id: string, user: ConnectedUser, input: T, cursor: string) {
    this.id = id;
    this.user = user;
    this.input = input;
    this.cursor = cursor;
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
