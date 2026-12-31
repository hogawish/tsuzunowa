import { useSyncExternalStore } from 'react';

import type {
  LibraryHandoff,
  LibraryWorkspaceEnd,
  LibraryWorkspaceHandoff,
} from '@colanode/client/services';
import { createExportReader } from '@colanode/ui/lib/transfer/client';
import {
  collectTransfer,
  collectWorkspace,
  type TransferDraft,
  writeTransfer,
} from '@colanode/ui/lib/transfer/collect';
import {
  formatMegabytes,
  transferLimits,
} from '@colanode/ui/lib/transfer/format';
import { deviceWorkspace } from '@colanode/ui/lib/workspace-names';
import type { LibraryReceiver } from '@colanode/ui/window';

/** What cannot be changed: a page, or with an origin the whole library. */
export type Handoff = LibraryHandoff & { origin?: string | null };
type Waiting = ReadonlyMap<string, Handoff>;

/** Stands for every page of a library that is moved as a whole. */
export const WHOLE_WORKSPACE = 'workspace';

let waiting: Waiting = new Map();
/** Whether the library as a whole is to be moved, however far that has come. */
let isAsked = false;
const listeners = new Set<() => void>();

const publish = (handoffs: readonly Handoff[], asked = isAsked) => {
  const same =
    asked === isAsked &&
    handoffs.length === waiting.size &&
    handoffs.every(
      ({ nodeId, id, origin }) =>
        waiting.get(nodeId)?.id === id && waiting.get(nodeId)?.origin === origin
    );
  if (same) return;
  isAsked = asked;
  waiting = new Map(handoffs.map((handoff) => [handoff.nodeId, handoff]));
  listeners.forEach((listener) => listener());
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** The pages of a library that are on their way to a server, by their id. */
export const useHandoffs = (): Waiting =>
  useSyncExternalStore(subscribe, () => waiting);

/** Whether there is anything the other app may answer. */
export const useIsMoving = (): boolean =>
  useSyncExternalStore(subscribe, () => isAsked || waiting.size > 0);

const wholeOf = ({ id, origin }: LibraryWorkspaceHandoff): Handoff => ({
  id,
  origin,
  nodeId: WHOLE_WORKSPACE,
  name: '',
});

/** Finishes those that were answered, and says how they ended. */
export const checkHandoffs = async () => {
  const { waiting, ended, workspace, workspaceEnd } =
    await window.colanode.library!.checkHandoffs();
  const isHeld =
    workspace?.state === 'preparing' || workspace?.state === 'moving';
  publish(isHeld ? [...waiting, wholeOf(workspace)] : waiting, !!workspace);
  return { ended, workspace, workspaceEnd };
};

export const explainWorkspaceEnd = ({
  outcome,
  reason,
}: LibraryWorkspaceEnd): string => {
  if (outcome === 'cancelled')
    return `This workspace was not moved. You can change it again.${reason ? ` ${explainReceiver(reason)}` : ''}`;
  return 'This workspace is on the server, but something did not add up. It was kept here too. Compare the two before you delete one.';
};

export const explainReceiver = (
  receiver: Exclude<LibraryReceiver, 'ready'> | null
): string => {
  switch (receiver) {
    case 'unopened':
      return 'Open the server in this app and sign in first. After that, pages can be moved there.';
    case 'outdated':
      return `The server has to be updated before it can take pages from a ${deviceWorkspace.inText}. If that was done, open it once more.`;
    case 'on-demand':
      return `The server shows pages without keeping them on this device. It cannot take pages from a ${deviceWorkspace.inText} that way yet.`;
    case null:
      return 'The app that opens servers is not installed.';
  }
};

type Options = {
  userId: string;
  accountId: string;
  workspaceId: string;
  signal: AbortSignal;
  onProgress: (message: string) => void;
};

export const readForHandoff = (
  nodeId: string,
  { userId, accountId, workspaceId, signal, onProgress }: Options
): Promise<TransferDraft> =>
  collectTransfer(nodeId, {
    ...createExportReader(userId, accountId),
    source: { origin: window.location.origin, workspaceId },
    signal,
    onProgress: (count) =>
      onProgress(`Reading… ${count.toLocaleString('en')} pages and rows`),
  });

/** Has the other app ask the server for a place for the whole library. */
export const askToMoveWorkspace = async (): Promise<void> => {
  const library = window.colanode.library!;
  const { nodes, fileBytes } = await library.measure();
  if (nodes > transferLimits.nodes)
    throw new Error(
      `There are ${nodes.toLocaleString('en')} pages and rows here. Up to ${transferLimits.nodes.toLocaleString('en')} can be moved at once.`
    );
  if (fileBytes > transferLimits.fileBytes)
    throw new Error(
      `The attachments come to ${formatMegabytes(fileBytes)}. Up to ${formatMegabytes(transferLimits.fileBytes)} can be moved at once.`
    );
  const id = await library.askWorkspaceHandoff();
  await checkHandoffs();
  await library.openServerApp(id);
};

/** Writes the file, once the server has a place for it. */
export const handOverWorkspace = async (
  handoff: LibraryWorkspaceHandoff,
  {
    userId,
    accountId,
    workspaceId,
  }: Pick<Options, 'userId' | 'accountId' | 'workspaceId'>
): Promise<void> => {
  const library = window.colanode.library!;
  const { id } = handoff;
  const spaces = await library.beginWorkspaceHandoff(id);
  try {
    publish([...waiting.values(), wholeOf(handoff)]);
    const reader = createExportReader(userId, accountId);
    const draft = await collectWorkspace(spaces, {
      ...reader,
      source: { origin: window.location.origin, workspaceId },
    });
    const { blob } = await writeTransfer(draft, {
      ...reader,
      includeEmails: false,
    });
    const { nodes } = draft.manifest;
    await library.offerWorkspaceHandoff(id, {
      blob,
      nodeIds: [...spaces, ...nodes].map(({ id }) => id),
    });
  } catch (error) {
    await library.abandonWorkspaceHandoff(id);
    publish([...waiting.values()].filter((held) => held.id !== id));
    throw error;
  }
  // The page of the server hears that the file is there.
  await library.openServerApp(id);
};

/**
 * Hands a page over to the app that opens a server. It is read once more, now
 * that nothing can change it.
 */
export const handOver = async (
  nodeId: string,
  options: Options
): Promise<void> => {
  const library = window.colanode.library!;
  const { signal, onProgress } = options;
  // From here on the page can only be read, so this is the time to know.
  const receiver = await library.findReceiver();
  if (receiver !== 'ready') throw new Error(explainReceiver(receiver));
  const handoff = await library.beginHandoff(nodeId);
  try {
    publish([...waiting.values(), handoff]);
    const draft = await readForHandoff(nodeId, options);
    const { blob } = await writeTransfer(draft, {
      ...createExportReader(options.userId, options.accountId),
      includeEmails: false,
      signal,
      onProgress: (done, total) =>
        onProgress(`Reading attachments… ${done} / ${total}`),
    });
    signal.throwIfAborted();
    onProgress('Writing the file…');
    await library.offerHandoff(handoff, {
      blob,
      nodeIds: draft.manifest.nodes.map(({ id }) => id),
    });
  } catch (error) {
    await library.abandonHandoff(handoff.id);
    publish([...waiting.values()].filter(({ id }) => id !== handoff.id));
    throw error;
  }
  await library.openServerApp(handoff.id);
};
