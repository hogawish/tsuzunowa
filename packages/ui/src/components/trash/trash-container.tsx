import { useLiveQuery } from '@tanstack/react-db';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useDeferredValue, useEffect, useMemo, useState } from 'react';
import { InView } from 'react-intersection-observer';

import { BreadcrumbItem } from '@colanode/ui/components/layouts/containers/breadcrumb-item';
import { Container } from '@colanode/ui/components/layouts/containers/container';
import { TrashGroup } from '@colanode/ui/components/trash/trash-item';
import { Button } from '@colanode/ui/components/ui/button';
import { Input } from '@colanode/ui/components/ui/input';
import { useServer } from '@colanode/ui/contexts/server';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { defaultIcons } from '@colanode/ui/lib/assets';
import { countDays, groupTrash, listTrash } from '@colanode/ui/lib/trash';

export const TrashContainer = () => {
  const { userId, collections } = useWorkspace();
  const days = useServer().attributes?.trashDays;
  const [text, setText] = useState('');
  const search = useDeferredValue(text.trim());
  const queryClient = useQueryClient();
  const query = useInfiniteQuery({
    queryKey: ['trash', userId, search],
    queryFn: ({ pageParam }) =>
      listTrash({ userId, search: search || undefined, cursor: pageParam }),
    initialPageParam: undefined as
      | { deletedAt: string; id: string }
      | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    placeholderData: (previous) => previous,
    enabled: !!days,
    retry: false,
    gcTime: 0,
  });
  const { hasNextPage, isFetching, fetchNextPage } = query;
  const groups = useMemo(
    () => groupTrash(query.data?.pages.flatMap((page) => page.items) ?? []),
    [query.data]
  );

  // The rest of what was deleted together can be on the next page. Restoring
  // the group has to restore all of it.
  const isLastOpen = hasNextPage && (groups.at(-1)?.length ?? 0) > 1;
  useEffect(() => {
    if (isLastOpen && !isFetching && !query.isError) void fetchNextPage();
  }, [isLastOpen, query.data, isFetching, query.isError, fetchNextPage]);

  const users = useLiveQuery(
    (q) => q.from({ users: collections.users }),
    [collections.users]
  ).data;
  const nameOf = useMemo(
    () =>
      new Map(users?.map((user) => [user.id, user.customName || user.name])),
    [users]
  );
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: ['trash', userId] });

  return (
    <Container
      type="full"
      breadcrumb={
        <BreadcrumbItem id="trash" avatar={defaultIcons.trash} name="Trash" />
      }
    >
      <div className="max-w-4xl space-y-4">
        <div className="space-y-1">
          <h2 className="text-2xl font-semibold tracking-tight">Trash</h2>
          <p className="text-sm text-muted-foreground">
            {days
              ? `Items are deleted forever after ${countDays(days)}.`
              : 'This server deletes items forever at once.'}
          </p>
        </div>
        {!!days && (
          <>
            <Input
              type="search"
              aria-label="Search by name"
              placeholder="Search by name"
              maxLength={200}
              value={text}
              onChange={(event) => setText(event.target.value)}
              className="max-w-sm"
            />
            {query.isError && (
              <div role="status" className="flex items-center gap-2 text-sm">
                {navigator.onLine
                  ? 'Could not read the trash.'
                  : 'Connect to see the trash.'}
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void query.refetch()}
                >
                  Try again
                </Button>
              </div>
            )}
            {query.isPending && (
              <p role="status" className="text-sm text-muted-foreground">
                Loading…
              </p>
            )}
            {query.isSuccess && groups.length === 0 && (
              <p role="status" className="text-sm text-muted-foreground">
                {search ? 'Nothing found.' : 'Trash is empty.'}
              </p>
            )}
            <ul className="divide-y">
              {groups.map((items) => (
                <TrashGroup
                  key={items[0]!.id}
                  items={items}
                  nameOf={nameOf}
                  isLoading={isLastOpen && items === groups.at(-1)}
                  onChange={refresh}
                />
              ))}
            </ul>
            {hasNextPage && !query.isError && (
              <InView
                key={groups.length}
                rootMargin="200px"
                onChange={(isInView) => {
                  if (isInView && !isFetching) void fetchNextPage();
                }}
              >
                <p role="status" className="text-sm text-muted-foreground">
                  Loading more…
                </p>
              </InView>
            )}
          </>
        )}
      </div>
    </Container>
  );
};
