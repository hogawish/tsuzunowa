import { eq, useLiveInfiniteQuery } from '@tanstack/react-db';
import { useNavigate } from '@tanstack/react-router';
import { match } from 'ts-pattern';

import { FolderLayoutType, LocalFileNode } from '@colanode/client/types';
import { GalleryLayout } from '@colanode/ui/components/folders/galleries/gallery-layout';
import { GridLayout } from '@colanode/ui/components/folders/grids/grid-layout';
import { ListLayout } from '@colanode/ui/components/folders/lists/list-layout';
import { FolderContext } from '@colanode/ui/contexts/folder';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useFilesAhead } from '@colanode/ui/hooks/use-files-ahead';
import { overThisPage } from '@colanode/ui/lib/node-modal';

const FILES_PER_PAGE = 100;

interface FolderFilesProps {
  id: string;
  name: string;
  layout: FolderLayoutType;
}

export const FolderFiles = ({
  id,
  name,
  layout: folderLayout,
}: FolderFilesProps) => {
  const workspace = useWorkspace();
  const navigate = useNavigate({ from: '/workspace/$userId/$nodeId' });

  const fileListQuery = useLiveInfiniteQuery(
    (q) =>
      q
        .from({ nodes: workspace.collections.nodes })
        .where(({ nodes }) => eq(nodes.type, 'file'))
        .where(({ nodes }) => eq(nodes.parentId, id))
        .orderBy(({ nodes }) => nodes.id, 'asc'),
    {
      pageSize: FILES_PER_PAGE,
      getNextPageParam: (lastPage, allPages) =>
        lastPage.length === FILES_PER_PAGE ? allPages.length : undefined,
    },
    [workspace.userId, id]
  );

  const ahead = useFilesAhead(workspace.userId, 'parent', id);

  const files = fileListQuery.data.map((node) => node as LocalFileNode);

  return (
    <FolderContext.Provider
      value={{
        id,
        name,
        files,
        onClick: () => {
          console.log('onClick');
        },
        onDoubleClick: (_, id) => {
          navigate({
            to: 'modal/$modalNodeId',
            params: { modalNodeId: id },
            state: overThisPage,
          });
        },
        onMove: () => {},
      }}
    >
      {(ahead === 'offline' || (ahead === 'asking' && files.length === 0)) && (
        <p role="status" className="p-2 text-sm text-muted-foreground">
          {ahead === 'offline'
            ? 'Some files in this folder may not be on this device yet. They will show once you are connected.'
            : 'Loading files…'}
        </p>
      )}
      {match(folderLayout)
        .with('grid', () => <GridLayout />)
        .with('list', () => <ListLayout />)
        .with('gallery', () => <GalleryLayout />)
        .exhaustive()}
    </FolderContext.Provider>
  );
};
