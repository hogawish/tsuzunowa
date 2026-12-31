import { eq, useLiveQuery } from '@tanstack/react-db';
import { useQuery } from '@tanstack/react-query';
import { ChevronRight } from 'lucide-react';
import { useMemo, useState } from 'react';

import type { LocalNode } from '@colanode/client/types';
import { extractNodeRole, hasNodeRole } from '@colanode/core';
import { Avatar } from '@colanode/ui/components/avatars/avatar';
import { TsuzunowaNotes } from '@colanode/ui/components/pages/tsuzunowa-notes';
import { Button } from '@colanode/ui/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@colanode/ui/components/ui/dialog';
import { useArchives } from '@colanode/ui/contexts/archives';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { readAudience } from '@colanode/ui/lib/transfer/audience';
import { listNodes } from '@colanode/ui/lib/transfer/client';
import { formatMegabytes } from '@colanode/ui/lib/transfer/format';
import {
  countTransfer,
  describeCounts,
  libraryMessages,
  summarizeNotes,
} from '@colanode/ui/lib/transfer/messages';
import {
  beginMove,
  movedPeople,
  planMove,
} from '@colanode/ui/lib/transfer/move';
import {
  readMoveFile,
  type LibraryMove,
  type LibraryMoves,
  type MoveProgress,
} from '@colanode/ui/lib/transfer/moves';
import { previewBodies } from '@colanode/ui/lib/transfer/plan';
import { readTransfer } from '@colanode/ui/lib/transfer/read';
import { deviceWorkspace } from '@colanode/ui/lib/workspace-names';

const nameOf = (node: LocalNode) => ('name' in node && node.name) || 'Untitled';

const Names = ({ names }: { names: string[] }) => (
  <ul className="max-h-24 list-disc overflow-auto pl-5">
    {names.map((name, position) => (
      <li key={position}>{name}</li>
    ))}
  </ul>
);

/** Everything there is to know before pages leave the library, on one screen. */
export const LibraryMoveDialog = ({
  moves,
  move,
  onStart,
  onCancel,
  onClose,
}: {
  moves: LibraryMoves;
  move: LibraryMove;
  onStart: (progress: MoveProgress) => void;
  onCancel: () => void;
  onClose: () => void;
}) => {
  const { userId, workspaceId, groupRoles, collections } = useWorkspace();
  const archives = useArchives();
  const [chosen, setChosen] = useState<LocalNode[]>([]);

  const spaceQuery = useLiveQuery(
    (q) =>
      q
        .from({ nodes: collections.nodes })
        .where(({ nodes }) => eq(nodes.type, 'space')),
    [userId]
  );
  const spaces = spaceQuery.data
    .filter((space) => {
      const role = extractNodeRole(space, userId, groupRoles);
      return !!role && hasNodeRole(role, 'editor');
    })
    .sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
  // With a single place to go there is nothing to choose.
  const path =
    chosen.length > 0 ? chosen : spaces.length === 1 ? [spaces[0]!] : [];
  const destination = path.at(-1);

  const file = useQuery({
    queryKey: ['library-move', userId, move.id],
    retry: false,
    gcTime: 0,
    staleTime: Infinity,
    queryFn: async () => {
      const archive = readTransfer(await readMoveFile(moves, move));
      const [users, workspaces] = await Promise.all([
        window.colanode.executeQuery({ type: 'user.list', userId }),
        window.colanode.executeQuery({ type: 'workspace.list' }),
      ]);
      const limit = workspaces.find(
        (workspace) => workspace.userId === userId
      )?.maxFileSize;
      return {
        archive,
        people: movedPeople(archive.manifest.people, userId, users),
        limit: limit ? Number(limit) : null,
      };
    },
  });
  const inside = useQuery({
    queryKey: ['library-move-inside', userId, destination?.id],
    enabled: !!destination,
    gcTime: 0,
    queryFn: async () =>
      (await listNodes(userId, [destination!.id], 'parentId')).filter(
        (node) => node.type === 'page' || node.type === 'folder'
      ),
  });
  const audience = useQuery({
    queryKey: ['library-move-audience', userId, path.map((node) => node.id)],
    enabled: !!destination,
    retry: false,
    refetchInterval: ({ state }) => (state.status === 'error' ? 5_000 : false),
    gcTime: 0,
    queryFn: () => readAudience(userId, path, groupRoles),
  });

  // Where the pages go changes nothing about what they lose.
  const notes = useMemo(() => {
    if (!file.data) return [];
    const plan = planMove(file.data.archive.manifest, move.id, {
      parentId: '',
      workspaceId,
      people: file.data.people,
    });
    return summarizeNotes(
      [...plan.notes, ...previewBodies(plan)],
      libraryMessages
    );
  }, [file.data, workspaceId]);

  const counts = file.data && countTransfer(file.data.archive.manifest);
  const limit = file.data?.limit;
  const tooLarge = limit
    ? file.data!.archive.manifest.files.filter((item) => item.size > limit)
    : [];
  const pages = inside.data?.filter((node) => !archives.has(node.id)) ?? [];

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto text-sm">
        <DialogHeader>
          <DialogTitle>Move “{move.name || 'Untitled'}” here</DialogTitle>
          <DialogDescription>
            {counts ? describeCounts(counts) : 'Reading the pages…'}
            {counts &&
              counts.fileBytes > 0 &&
              ` (${formatMegabytes(counts.fileBytes)})`}
          </DialogDescription>
        </DialogHeader>
        {file.isError && <p role="alert">{file.error.message}</p>}
        {file.data && (
          <>
            <section className="space-y-1">
              <label className="flex items-center gap-2 font-medium">
                Move to
                <select
                  className="min-w-0 flex-1 rounded border bg-background px-2 py-1 font-normal"
                  value={path[0]?.id ?? ''}
                  onChange={(event) => {
                    const space = spaces.find(
                      (item) => item.id === event.target.value
                    );
                    setChosen(space ? [space] : []);
                  }}
                >
                  {!path[0] && <option value="">Choose a space</option>}
                  {spaces.map((space) => (
                    <option key={space.id} value={space.id}>
                      {nameOf(space)}
                    </option>
                  ))}
                </select>
              </label>
              {spaces.length === 0 && !spaceQuery.isLoading && (
                <p role="alert">There is no space here you can add pages to.</p>
              )}
              {path.length > 1 && (
                <nav
                  aria-label="Destination"
                  className="flex flex-wrap items-center gap-1"
                >
                  {path.map((node, position) => (
                    <div key={node.id} className="flex items-center gap-1">
                      {position > 0 && <ChevronRight className="size-3" />}
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={position === path.length - 1}
                        onClick={() => setChosen(path.slice(0, position + 1))}
                      >
                        {nameOf(node)}
                      </Button>
                    </div>
                  ))}
                </nav>
              )}
              {pages.length > 0 && (
                <p className="text-muted-foreground">
                  Or put it inside one of these:
                </p>
              )}
              {pages.length > 0 && (
                <ul
                  aria-label={`Pages in ${nameOf(destination!)}`}
                  className="max-h-32 overflow-auto rounded border"
                >
                  {pages.map((node) => (
                    <li key={node.id}>
                      <button
                        type="button"
                        className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-accent"
                        onClick={() => setChosen([...path, node])}
                      >
                        <Avatar
                          id={node.id}
                          name={nameOf(node)}
                          avatar={'avatar' in node ? node.avatar : null}
                          className="size-4 shrink-0"
                        />
                        <span className="flex-1 truncate">{nameOf(node)}</span>
                        <ChevronRight className="size-4" />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
            {destination && (
              <section aria-live="polite" className="space-y-1">
                <p className="font-medium">Who will be able to read it</p>
                {audience.isPending && <p>Checking…</p>}
                {audience.isError && (
                  <p role="alert">
                    This could not be checked. It tries again by itself.
                  </p>
                )}
                {audience.data && (
                  <>
                    {audience.data.people.length +
                      audience.data.groups.length ===
                      0 &&
                      !audience.data.isPartial && <p>Only you.</p>}
                    {audience.data.people.length > 0 && (
                      <Names names={audience.data.people} />
                    )}
                    {audience.data.groups.length > 0 && (
                      <>
                        <p>Everybody in these groups:</p>
                        <Names names={audience.data.groups} />
                      </>
                    )}
                    {audience.data.isPartial && (
                      <p className="text-muted-foreground">
                        Groups and people it is shared with may be able to read
                        it as well. Only those who manage the space can see who
                        they are.
                      </p>
                    )}
                  </>
                )}
              </section>
            )}
            {tooLarge.length > 0 && (
              <section role="alert" className="space-y-1">
                <p className="font-medium">
                  Attachments this server does not take (over{' '}
                  {formatMegabytes(limit!)})
                </p>
                <Names
                  names={tooLarge.map(
                    (item) => `${item.name} (${formatMegabytes(item.size)})`
                  )}
                />
                <p>
                  Cancel, and take them out of the pages in the{' '}
                  {deviceWorkspace.inText}.
                </p>
              </section>
            )}
            <TsuzunowaNotes title="Will be different here" notes={notes} />
            <p className="text-muted-foreground">
              History and comments stay behind. The pages leave the{' '}
              {deviceWorkspace.inText} once all of them are here.
            </p>
          </>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onCancel}>
            Cancel the move
          </Button>
          <Button
            disabled={!file.data || !destination || tooLarge.length > 0}
            onClick={() =>
              onStart(
                beginMove(file.data!.archive, move, {
                  userId,
                  workspaceId,
                  parentId: destination!.id,
                  people: file.data!.people,
                })
              )
            }
          >
            Move
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
};
