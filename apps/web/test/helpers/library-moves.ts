import { sha256 } from 'js-sha256';

import type {
  LibraryMove,
  LibraryMoves,
  WorkspaceMove,
  WorkspaceMoves,
} from '@colanode/ui/lib/transfer/moves';

/** Stands in for the app that opens a server, and for its folder of moves. */
export class FakeLibraryMoves implements LibraryMoves {
  public result: 'received' | 'cancelled' | null = null;
  public progress: string | null = null;
  public cleaned = false;
  public receiving: boolean | null = null;
  public receivingWorkspaces = false;
  public received: Parameters<LibraryMoves['finish']>[1] | null = null;
  public readonly move: LibraryMove;
  private readonly arrivals = new Set<() => void>();

  constructor(
    private readonly bytes: Uint8Array,
    name = 'Notes',
    id = 'move1'
  ) {
    this.move = { id, name, size: bytes.length, sha256: sha256(bytes) };
  }

  public list = async () =>
    this.result === 'received' || this.cleaned ? [] : [this.move];
  public onArrive = (call: () => void) => {
    this.arrivals.add(call);
    return () => void this.arrivals.delete(call);
  };
  public readFile = async (_id: string, offset: number, length: number) =>
    this.bytes.slice(offset, offset + length).buffer as ArrayBuffer;
  public readProgress = async () => this.progress;
  public writeProgress = async (_id: string, text: string) => {
    if (this.result) throw new Error('The move is over.');
    this.progress = text;
  };
  public isCancelled = async () => this.result === 'cancelled';
  public finish: LibraryMoves['finish'] = async (_id, received) => {
    this.result ??= 'received';
    if (this.result === 'received') this.received = received;
    return this.result;
  };
  public cancel = async () => (this.result ??= 'cancelled');
  public clean = async () => {
    if (this.result === 'cancelled') this.cleaned = true;
  };
  public setReceiving = async (receiving: boolean, workspaces = false) => {
    this.receiving = receiving;
    this.receivingWorkspaces = workspaces;
  };
}

/** The same with a whole library, which writes its file when it is told to. */
export class FakeWorkspaceMoves
  extends FakeLibraryMoves
  implements WorkspaceMoves
{
  public state: 'asking' | 'preparing' | 'ready' = 'asking';
  public isOpened = false;
  /** Whether the library writes its file at once. */
  public isQuick = true;

  constructor(
    file: Uint8Array,
    public readonly facts: Pick<
      WorkspaceMove,
      'nodes' | 'files' | 'fileBytes'
    > & { source: string }
  ) {
    super(file, 'My notes');
  }

  public override list = async () => [];
  public listWorkspaces = async (): Promise<WorkspaceMove[]> =>
    this.isOpened || this.cleaned
      ? []
      : [
          {
            id: this.move.id,
            name: this.move.name,
            ...this.facts,
            state: this.result ?? this.state,
            file:
              this.state === 'ready'
                ? { size: this.move.size, sha256: this.move.sha256 }
                : null,
          },
        ];
  public prepare = async () => {
    if (!this.progress || this.result) throw new Error('Nothing was begun.');
    if (this.state === 'asking')
      this.state = this.isQuick ? 'ready' : 'preparing';
  };
  public opened = async () => {
    if (this.result !== 'received') throw new Error('It has not arrived.');
    this.isOpened = true;
  };
}
