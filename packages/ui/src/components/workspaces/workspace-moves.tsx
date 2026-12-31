import { useLiveQuery } from '@tanstack/react-db';
import { useCallback, useEffect, useRef, useState } from 'react';

import type { WorkspaceMoveMutationInput } from '@colanode/client/mutations';
import { collections } from '@colanode/ui/collections';
import {
  describeMove,
  MoveDock,
  MoveProblems,
} from '@colanode/ui/components/pages/library-move-parts';
import { Button } from '@colanode/ui/components/ui/button';
import { WorkspaceRequestForm } from '@colanode/ui/components/workspaces/workspace-request';
import { useQuery } from '@colanode/ui/hooks/use-query';
import {
  formatMegabytes,
  transferLimits,
} from '@colanode/ui/lib/transfer/format';
import { describeContents } from '@colanode/ui/lib/transfer/messages';
import {
  carryOutWorkspaceMove,
  MoveProblemError,
  type MoveStatus,
} from '@colanode/ui/lib/transfer/move';
import {
  readMoveFile,
  readWorkspaceMoveProgress,
  type WorkspaceMove,
  type WorkspaceMoveProgress,
  type WorkspaceMoves as Moves,
} from '@colanode/ui/lib/transfer/moves';
import { readTransfer } from '@colanode/ui/lib/transfer/read';
import { useReceivingWorkspaces } from '@colanode/ui/lib/transfer/receiving';
import { inTurn } from '@colanode/ui/lib/transfer/turn';
import { deviceWorkspace } from '@colanode/ui/lib/workspace-names';

const RETRY_AFTER = 30_000;
const LOOK_AGAIN = 3_000;

type State =
  | { step: 'idle' | 'ask' | 'over' | 'other-account' | 'preparing' }
  | { step: 'running'; status: MoveStatus | null }
  | { step: 'problem'; problems: string[]; retries: boolean; removing: boolean }
  | { step: 'received'; href: string };

const contentsOf = (move: WorkspaceMove) => ({
  sourceId: move.source,
  items: move.nodes,
  files: move.files,
  bytes: move.fileBytes,
});

const messageOf = (cause: unknown) =>
  cause instanceof Error && cause.message ? cause.message : 'Unknown reason.';

const execute = async (input: WorkspaceMoveMutationInput) => {
  const answer = await window.colanode.executeMutation(input);
  if (!answer.success) throw new Error(answer.error.message);
  return answer.output;
};

/** Why the server has nothing of a move that was begun. */
const explainGone = async (accountId: string, source: string) => {
  const requests = await window.colanode
    .executeQuery({ type: 'workspace.requests.own', accountId })
    .catch(() => []);
  const latest = requests.find(
    (request) => request.contents?.sourceId === source
  );
  return latest?.state === 'revoked'
    ? `A server administrator stopped it: ${latest.reason}`
    : 'It was stopped on the server.';
};

/**
 * Does what can be done now for a move that was begun. It can be cut off
 * anywhere and called again.
 */
const goOn = async (
  moves: Moves,
  id: string,
  signal: AbortSignal,
  show: (state: State) => void
) => {
  const move = (await moves.listWorkspaces()).find((item) => item.id === id);
  if (!move) return show({ step: 'over' });
  const progress = await readWorkspaceMoveProgress(moves, id);
  if (!progress) {
    if (move.state === 'asking') return show({ step: 'ask' });
    if (move.state === 'cancelled') await moves.clean(id);
    return show({ step: 'over' });
  }
  const { accountId } = progress;
  if (!collections.accounts.get(accountId)?.token)
    return show({ step: 'other-account' });

  const remove = async () => {
    show({ step: 'running', status: { step: 'removing' } });
    const answer = await execute({
      type: 'workspace.move',
      action: 'cancel',
      accountId,
      moveId: id,
    });
    if (answer.state === 'refused')
      throw new MoveProblemError([answer.message]);
    await moves.clean(id);
    show({ step: 'over' });
  };
  const open = async () => {
    const answer = await execute({
      type: 'workspace.move',
      action: 'open',
      accountId,
      moveId: id,
    });
    if (answer.state !== 'ready')
      throw new MoveProblemError([
        answer.state === 'refused'
          ? answer.message
          : await explainGone(accountId, move.source),
      ]);
    await moves.opened(id);
    show({ step: 'received', href: `/workspace/${answer.userId}` });
  };
  if (move.state === 'cancelled') return remove();
  show({ step: 'running', status: null });
  if (move.state === 'received') return open();
  if (move.state === 'preparing' && progress.workspaceId !== null)
    return show({ step: 'preparing' });

  const start = (resume: boolean) =>
    execute({
      type: 'workspace.move',
      action: 'start',
      accountId,
      moveId: id,
      sourceId: move.source,
      name: move.name.trim() || 'Untitled',
      ...(progress.requestId && { requestId: progress.requestId }),
      items: move.nodes,
      bytes: move.fileBytes,
      resume,
    });
  const answer = await start(progress.workspaceId !== null);
  if (answer.state !== 'ready')
    throw new MoveProblemError([
      answer.state === 'refused'
        ? answer.message
        : await explainGone(accountId, move.source),
    ]);
  const { workspaceId, userId } = answer;
  const started = { ...progress, workspaceId, userId };
  if (progress.workspaceId === null)
    await moves.writeProgress(id, JSON.stringify(started));
  if (move.state === 'asking') await moves.prepare(id);
  if (move.state !== 'ready' || !move.file) return show({ step: 'preparing' });

  const file = { id, ...move.file };
  const archive = readTransfer(await readMoveFile(moves, file, signal), {
    isWorkspace: true,
  });
  const workspace = (
    await window.colanode.executeQuery({ type: 'workspace.list' })
  ).find((item) => item.userId === userId);
  const result = await carryOutWorkspaceMove(
    {
      moves,
      move: file,
      accountId,
      progress: started,
      signal,
      onStatus: (status) => show({ step: 'running', status }),
    },
    archive,
    workspace?.maxFileSize ? Number(workspace.maxFileSize) : null
  ).catch(async (cause: unknown) => {
    // Once it is stopped on the server, whatever is written next fails without
    // saying why.
    const now = signal.aborted ? null : await start(true).catch(() => null);
    if (now?.state !== 'gone') throw cause;
    throw new MoveProblemError([await explainGone(accountId, move.source)]);
  });
  return result === 'received' ? open() : remove();
};

const WorkspaceMoveCard = ({
  moves,
  move,
  isListed,
}: {
  moves: Moves;
  move: WorkspaceMove;
  isListed: boolean;
}) => {
  const [state, setState] = useState<State>({ step: 'idle' });
  const [attempt, setAttempt] = useState(0);
  const again = useCallback(() => setAttempt((count) => count + 1), []);
  const running = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const show = (next: State) => {
      if (signal.aborted) return;
      setState(next);
      // Nothing tells when the library has written its file.
      if (next.step === 'preparing') timer = setTimeout(again, LOOK_AGAIN);
    };
    running.current = true;
    void inTurn(() => goOn(moves, move.id, signal, show), signal)
      .catch(async (cause: unknown) => {
        if (signal.aborted) return;
        const removing = await moves.isCancelled(move.id).catch(() => false);
        const retries = !(cause instanceof MoveProblemError);
        if (signal.aborted) return;
        show({
          step: 'problem',
          problems:
            cause instanceof MoveProblemError
              ? cause.problems
              : [messageOf(cause)],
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
  }, [attempt, again, moves, move.id]);

  const start = async (accountId: string, requestId: string | null) => {
    const progress: WorkspaceMoveProgress = {
      version: 1,
      kind: 'workspace',
      accountId,
      requestId,
      workspaceId: null,
      userId: null,
      people: null,
      icons: {},
      begun: 0,
    };
    setState({ step: 'running', status: null });
    // Noted first, or a workspace could be left on the server that nobody
    // knows of.
    await moves.writeProgress(move.id, JSON.stringify(progress)).catch(() => {
      // Somebody cancelled it in the library. The next look says so.
    });
    again();
  };
  const cancel = async () => {
    try {
      await moves.cancel(move.id);
    } catch (cause) {
      return setState({
        step: 'problem',
        problems: [messageOf(cause)],
        retries: false,
        removing: false,
      });
    }
    // What is running looks for this by itself, page by page.
    if (!running.current) again();
  };

  if (state.step === 'idle' || state.step === 'over') return null;
  if (state.step === 'ask' && !isListed) return null;
  const isRemoving =
    state.step === 'problem'
      ? state.removing
      : state.step === 'running' && state.status?.step === 'removing';
  return (
    <section
      aria-label={`Move of ${move.name || 'Untitled'}`}
      className="max-h-[80dvh] space-y-3 overflow-auto rounded-md border bg-background p-3 text-sm shadow-md"
    >
      <p className="truncate font-medium">
        {deviceWorkspace.one} “{move.name || 'Untitled'}”
      </p>
      {state.step === 'ask' && (
        <Ask move={move} onStart={(...choice) => void start(...choice)} />
      )}
      {state.step === 'preparing' && (
        <p role="status">
          Waiting for the {deviceWorkspace.inText} to be ready. Keep it open.
        </p>
      )}
      {state.step === 'running' && (
        <p role="status">{describeMove(state.status)}</p>
      )}
      {state.step === 'received' && (
        <>
          <p role="status">
            Everything is here. Only you can open it until you invite others.
          </p>
          <p className="text-muted-foreground">
            Backups you made of the {deviceWorkspace.inText} stay where they
            are.
          </p>
        </>
      )}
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
              : `Not everything is here yet. All of it is still in the ${deviceWorkspace.inText}.`}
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

/** What comes before the move: the approval, and the last look at it. */
const Ask = ({
  move,
  onStart,
}: {
  move: WorkspaceMove;
  onStart: (accountId: string, requestId: string | null) => void;
}) => {
  const accounts = useSignedInAccounts();
  const [chosen, setChosen] = useState<string>();
  const account = accounts.find(({ id }) => id === chosen) ?? accounts[0]!;
  const { data, isPending, refetch } = useQuery(
    { type: 'creation.capability', accountId: account.id, detail: true },
    { retry: false, gcTime: 0 }
  );
  const permission = typeof data === 'object' ? data.moveWorkspace : undefined;
  const contents = contentsOf(move);

  const ready = (requestId: string | null) => (
    <div className="space-y-3">
      <p>{describeContents(contents)}</p>
      <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
        <li>It is stored on this server from then on.</li>
        <li>Only you can open it until you invite others.</li>
        <li>
          While it moves, nothing in the {deviceWorkspace.inText} can be
          changed.
        </li>
        <li>History and comments stay behind.</li>
      </ul>
      <Button size="sm" onClick={() => onStart(account.id, requestId)}>
        Move
      </Button>
    </div>
  );

  if (
    move.nodes > transferLimits.nodes ||
    move.files > transferLimits.files ||
    move.fileBytes > transferLimits.fileBytes
  )
    return (
      <p role="alert">
        {describeContents(contents)} is more than can be moved at once (
        {transferLimits.nodes.toLocaleString('en')} pages and rows,{' '}
        {formatMegabytes(transferLimits.fileBytes)}). Move its pages one by one
        instead.
      </p>
    );
  return (
    <div className="space-y-3">
      {accounts.length > 1 && (
        <label className="flex items-center gap-2">
          Account
          <select
            className="min-w-0 flex-1 rounded border bg-background px-2 py-1"
            value={account.id}
            onChange={({ target }) => setChosen(target.value)}
          >
            {accounts.map(({ id, email }) => (
              <option key={id} value={id}>
                {email}
              </option>
            ))}
          </select>
        </label>
      )}
      {isPending && <p role="status">Checking…</p>}
      {!isPending && !permission && (
        <div className="flex items-center gap-2">
          <p role="alert">Could not ask the server.</p>
          <Button size="sm" variant="outline" onClick={() => void refetch()}>
            Try again
          </Button>
        </div>
      )}
      {permission === 'no' && (
        <p>
          You cannot create a workspace on this server. Contact your server
          administrator.
        </p>
      )}
      {permission === 'free' && ready(null)}
      {permission === 'ask' && (
        <WorkspaceRequestForm
          key={account.id}
          accountId={account.id}
          device={{
            name: move.name,
            contents,
            onApproved: ({ id, allowed }, ask) =>
              allowed &&
              (contents.items > allowed.items ||
                contents.bytes > allowed.bytes) ? (
                <div className="space-y-3">
                  <p role="alert">
                    It has grown to {describeContents(contents)}, which is more
                    than what was approved.
                  </p>
                  <Button size="sm" onClick={ask}>
                    Ask again
                  </Button>
                </div>
              ) : (
                <>
                  <p role="status">It was approved.</p>
                  {ready(id)}
                </>
              ),
          }}
        />
      )}
    </div>
  );
};

const useSignedInAccounts = () =>
  (
    useLiveQuery((q) => q.from({ accounts: collections.accounts })).data ?? []
  ).filter((account) => account.localAvailable !== false && account.token);

const Waiting = ({ moves }: { moves: Moves }) => {
  useReceivingWorkspaces();
  const [listed, setListed] = useState<ReadonlySet<string>>(new Set());
  const [known, setKnown] = useState<WorkspaceMove[]>([]);
  useEffect(() => {
    let active = true;
    const look = async () => {
      const list = await moves.listWorkspaces().catch(() => null);
      if (!active || !list) return;
      setListed(new Set(list.map(({ id }) => id)));
      // A card stays for as long as it has something to say.
      setKnown((before) => [
        ...before.map((move) => list.find(({ id }) => id === move.id) ?? move),
        ...list.filter((move) => !before.some(({ id }) => id === move.id)),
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
  return known.map((move) => (
    // Cancelled in the library, or asked for with another size.
    <WorkspaceMoveCard
      key={`${move.id}:${move.state === 'cancelled'}`}
      moves={moves}
      move={move}
      isListed={listed.has(move.id)}
    />
  ));
};

/**
 * Whole workspaces on their way here from this computer. It is there on every
 * page, as somebody may not have a workspace on the server yet.
 */
export const WorkspaceMoves = () => {
  const moves = window.tsuzunowaMoves;
  const isSignedIn = useSignedInAccounts().length > 0;
  if (!moves) return null;
  const { listWorkspaces, prepare, opened } = moves;
  return (
    <MoveDock>
      {isSignedIn && listWorkspaces && prepare && opened && (
        <Waiting moves={moves as Moves} />
      )}
    </MoveDock>
  );
};
