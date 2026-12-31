import { useEffect, useRef, useState } from 'react';

import { LibraryMoveDialog } from '@colanode/ui/components/pages/library-move-dialog';
import {
  describeMove,
  InMoveDock,
  MoveProblems,
} from '@colanode/ui/components/pages/library-move-parts';
import { Button } from '@colanode/ui/components/ui/button';
import {
  carryOutMove,
  MoveProblemError,
  removeMove,
  type MoveStatus,
} from '@colanode/ui/lib/transfer/move';
import {
  readMoveFile,
  readMoveProgress,
  type LibraryMove,
  type LibraryMoves as Moves,
  type MoveProgress,
} from '@colanode/ui/lib/transfer/moves';
import { readTransfer } from '@colanode/ui/lib/transfer/read';
import { useReceivingPages } from '@colanode/ui/lib/transfer/receiving';
import { inTurn } from '@colanode/ui/lib/transfer/turn';
import { deviceWorkspace } from '@colanode/ui/lib/workspace-names';

const RETRY_AFTER = 30_000;

type State =
  | { step: 'idle' | 'choose' | 'over' | 'other-account' }
  | { step: 'running'; status: MoveStatus | null }
  | { step: 'problem'; problems: string[]; retries: boolean; removing: boolean }
  | { step: 'received'; href: string };

const LibraryMoveCard = ({
  moves,
  move,
  isListed,
}: {
  moves: Moves;
  move: LibraryMove;
  isListed: boolean;
}) => {
  const [state, setState] = useState<State>({ step: 'idle' });
  const [reviewing, setReviewing] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const again = () => setAttempt((count) => count + 1);
  const running = useRef(false);

  // Goes on by itself with whatever was noted about this move.
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const show = (next: State) => {
      if (!signal.aborted) setState(next);
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const proceed = async () => {
      if (!(await moves.list()).some((item) => item.id === move.id))
        return show({ step: 'over' });
      const progress = await readMoveProgress(moves, move.id);
      const isCancelled = await moves.isCancelled(move.id);
      if (!progress) {
        if (!isCancelled) return show({ step: 'choose' });
        await moves.clean(move.id);
        return show({ step: 'over' });
      }
      const workspace = (
        await window.colanode.executeQuery({ type: 'workspace.list' })
      ).find((item) => item.userId === progress.userId);
      if (!workspace) return show({ step: 'other-account' });
      show({ step: 'running', status: null });
      const context = {
        moves,
        move,
        accountId: workspace.accountId,
        progress,
        signal,
        onStatus: (status: MoveStatus) => show({ step: 'running', status }),
      };
      if (isCancelled) {
        await removeMove(context);
        return show({ step: 'over' });
      }
      const archive = readTransfer(await readMoveFile(moves, move, signal));
      const result = await carryOutMove(context, archive);
      show(
        result === 'received'
          ? {
              step: 'received',
              href: `/${progress.workspaceId}/${progress.root.id}`,
            }
          : { step: 'over' }
      );
    };
    running.current = true;
    void inTurn(proceed, signal)
      .catch(async (cause: unknown) => {
        if (signal.aborted) return;
        const removing = await moves.isCancelled(move.id).catch(() => false);
        if (signal.aborted) return;
        const retries = !(cause instanceof MoveProblemError);
        show({
          step: 'problem',
          problems:
            cause instanceof MoveProblemError
              ? cause.problems
              : [cause instanceof Error ? cause.message : 'Unknown reason.'],
          retries,
          removing,
        });
        if (retries) timer = setTimeout(again, RETRY_AFTER);
      })
      .finally(() => {
        if (!signal.aborted) running.current = false;
      });
    return () => {
      controller.abort(new DOMException('Stopped.', 'AbortError'));
      clearTimeout(timer);
    };
  }, [attempt, move.id]);

  const start = async (progress: MoveProgress) => {
    setReviewing(false);
    setState({ step: 'running', status: null });
    try {
      await moves.writeProgress(move.id, JSON.stringify(progress));
    } catch {
      // Somebody cancelled it in the library. The next look says so.
    }
    again();
  };
  const cancel = async () => {
    setReviewing(false);
    try {
      await moves.cancel(move.id);
    } catch (cause) {
      setState({
        step: 'problem',
        problems: [cause instanceof Error ? cause.message : 'Unknown reason.'],
        retries: false,
        removing: false,
      });
      return;
    }
    // What is running looks for this by itself, page by page.
    if (!running.current) again();
  };

  if (state.step === 'idle' || state.step === 'over') return null;
  if (state.step === 'choose' && !isListed) return null;
  if (state.step === 'choose' && reviewing)
    return (
      <LibraryMoveDialog
        moves={moves}
        move={move}
        onStart={(progress) => void start(progress)}
        onCancel={() => void cancel()}
        onClose={() => setReviewing(false)}
      />
    );
  const isRemoving =
    state.step === 'problem'
      ? state.removing
      : state.step === 'running' && state.status?.step === 'removing';
  return (
    <section
      aria-label={`Move of ${move.name || 'Untitled'}`}
      className="space-y-2 rounded-md border bg-background p-3 text-sm shadow-md"
    >
      <p className="truncate font-medium">{move.name || 'Untitled'}</p>
      {state.step === 'choose' && (
        <p>Waits to be moved here from the library.</p>
      )}
      {state.step === 'running' && (
        <p role="status">{describeMove(state.status)}</p>
      )}
      {state.step === 'received' && <p role="status">Everything is here.</p>}
      {state.step === 'other-account' && (
        <p role="alert">
          Another account began this move. Sign in with it to go on.
        </p>
      )}
      {state.step === 'problem' && (
        <div role="alert" className="space-y-1">
          <p>
            {state.removing
              ? 'What was already here could not be removed.'
              : `Not everything is here yet. The pages are still in the ${deviceWorkspace.inText}.`}
            {state.retries && ' It tries again by itself.'}
          </p>
          <MoveProblems problems={state.problems} />
        </div>
      )}
      <div className="flex justify-end gap-2">
        {state.step === 'received' ? (
          <>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setState({ step: 'over' })}
            >
              Close
            </Button>
            <Button size="sm" asChild>
              <a href={state.href}>Open</a>
            </Button>
          </>
        ) : (
          <>
            {!isRemoving && (
              <Button size="sm" variant="ghost" onClick={() => void cancel()}>
                Cancel the move
              </Button>
            )}
            {state.step === 'choose' && (
              <Button size="sm" onClick={() => setReviewing(true)}>
                Choose where
              </Button>
            )}
            {state.step === 'problem' && (
              <Button size="sm" onClick={again}>
                Try again
              </Button>
            )}
          </>
        )}
      </div>
    </section>
  );
};

const Waiting = ({ moves }: { moves: Moves }) => {
  const [listed, setListed] = useState<LibraryMove[]>([]);
  const [known, setKnown] = useState<LibraryMove[]>([]);
  useEffect(() => {
    let active = true;
    const look = async () => {
      const list = await moves.list().catch(() => null);
      if (!active || !list) return;
      setListed(list);
      setKnown((before) => [
        ...before,
        ...list.filter((move) => !before.some((item) => item.id === move.id)),
      ]);
    };
    void look();
    const stop = moves.onArrive(() => void look());
    const refresh = () => void look();
    window.addEventListener('focus', refresh);
    return () => {
      active = false;
      stop();
      window.removeEventListener('focus', refresh);
    };
  }, [moves]);
  if (known.length === 0) return null;
  return (
    <InMoveDock>
      {known.map((move) => (
        <LibraryMoveCard
          key={move.id}
          moves={moves}
          move={move}
          isListed={listed.some((item) => item.id === move.id)}
        />
      ))}
    </InMoveDock>
  );
};

/** Pages on their way here from the library of this computer. */
export const LibraryMoves = () => {
  useReceivingPages(true);
  return window.tsuzunowaMoves ? (
    <Waiting moves={window.tsuzunowaMoves} />
  ) : null;
};

/** Moving needs the whole workspace on this device. */
export const NoLibraryMoves = () => {
  useReceivingPages(false);
  return null;
};
