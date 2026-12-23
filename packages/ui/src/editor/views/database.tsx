import { type NodeViewProps } from '@tiptap/core';
import { NodeViewWrapper } from '@tiptap/react';
import { type ReactNode, useMemo } from 'react';
import { useInView } from 'react-intersection-observer';

import { Avatar } from '@colanode/ui/components/avatars/avatar';
import { Database } from '@colanode/ui/components/databases/database';
import { DatabaseAhead } from '@colanode/ui/components/databases/database-ahead';
import { DatabaseFrame } from '@colanode/ui/components/databases/database-frame';
import { DatabaseViews } from '@colanode/ui/components/databases/database-views';
import { DeferredDatabase } from '@colanode/ui/components/databases/deferred-database';
import { NodeProvider } from '@colanode/ui/components/nodes/node-provider';
import { Link } from '@colanode/ui/components/ui/link';
import { useContainer } from '@colanode/ui/contexts/container';
import {
  DatabaseInViewContext,
  useDatabaseInView,
} from '@colanode/ui/contexts/database-in-view';
import { useNode } from '@colanode/ui/contexts/node';
import { isDatabaseRecordDrag } from '@colanode/ui/lib/database-drag';

const UnavailableDatabase = ({ id }: { id: string }) => (
  <NodeViewWrapper data-id={id} className="my-4 text-sm text-muted-foreground">
    Linked database unavailable
  </NodeViewWrapper>
);

const DatabaseReadError = ({ id }: { id: string }) => (
  <NodeViewWrapper data-id={id} data-export-database-error role="alert">
    Could not load the database.
  </NodeViewWrapper>
);

const LoadingDatabase = ({
  id,
  linked,
  children = <DatabaseFrame />,
}: {
  id: string;
  linked?: boolean;
  children?: ReactNode;
}) => {
  const { ref } = useDatabaseInView();
  return (
    <NodeViewWrapper
      ref={ref}
      data-id={id}
      className="my-4 w-full"
      contentEditable={false}
    >
      {/* The line the name of a linked database goes on. */}
      {linked && <p className="mb-1 text-sm">&nbsp;</p>}
      {children}
    </NodeViewWrapper>
  );
};

/**
 * Tells the database in it whether it has been on screen. One further down
 * is drawn too, once the page is quiet, but does not ask for its rows ahead
 * of the ones the reader is looking at.
 */
const EmbeddedDatabase = ({
  databaseId,
  viewId,
  children,
}: {
  databaseId: string;
  viewId?: string;
  children: ReactNode;
}) => {
  const { scrollViewportRef } = useContainer();
  const { ref, inView } = useInView({
    root: scrollViewportRef?.current ?? null,
    rootMargin: '200px 0px',
    triggerOnce: true,
  });
  const value = useMemo(() => ({ ref, inView }), [ref, inView]);
  return (
    <DatabaseInViewContext.Provider value={value}>
      <DatabaseAhead databaseId={databaseId} viewId={viewId} />
      {children}
    </DatabaseInViewContext.Provider>
  );
};

const DatabaseNodeViewContent = ({
  id,
  inline,
  linked,
  initialViewId,
}: {
  id: string;
  inline?: boolean;
  linked?: boolean;
  initialViewId?: string;
}) => {
  const { node: database, role } = useNode();
  const { ref } = useDatabaseInView();
  if (database.type !== 'database') return <UnavailableDatabase id={id} />;

  if (inline) {
    return (
      <NodeViewWrapper
        ref={ref}
        data-id={id}
        className="my-4 w-full"
        contentEditable={false}
        onDragStart={(e: React.DragEvent<HTMLDivElement>) => {
          if (isDatabaseRecordDrag(e)) return;
          e.stopPropagation();
          e.preventDefault();
        }}
        onDragOver={(e: React.DragEvent<HTMLDivElement>) => {
          if (isDatabaseRecordDrag(e)) return;
          e.preventDefault();
          e.stopPropagation();
        }}
      >
        {linked && <p className="mb-1 text-sm font-medium">{database.name}</p>}
        <Database database={database} role={role}>
          <DatabaseViews
            inline
            instanceId={linked ? id : undefined}
            initialViewId={initialViewId}
          />
        </Database>
      </NodeViewWrapper>
    );
  }

  const name = database.name ?? 'Unnamed';
  const avatar = database.avatar;

  return (
    <NodeViewWrapper data-id={id}>
      <Link from="/workspace/$userId" to="$nodeId" params={{ nodeId: id }}>
        <div className="my-0.5 flex h-10 w-full cursor-pointer flex-row items-center gap-1 rounded-md p-1 hover:bg-accent">
          <Avatar size="small" id={id} name={name} avatar={avatar} />
          <div role="presentation" className="grow">
            {name}
          </div>
        </div>
      </Link>
    </NodeViewWrapper>
  );
};

export const DatabaseNodeView = ({ node }: NodeViewProps) => {
  const id = node.attrs.id;
  const sourceDatabaseId = node.attrs.sourceDatabaseId;
  if (typeof sourceDatabaseId === 'string' && sourceDatabaseId) {
    return (
      <EmbeddedDatabase
        databaseId={sourceDatabaseId}
        viewId={node.attrs.sourceViewId ?? undefined}
      >
        <DeferredDatabase
          wrap={(frame) => (
            <LoadingDatabase id={id} linked>
              {frame}
            </LoadingDatabase>
          )}
        >
          <NodeProvider
            nodeId={sourceDatabaseId}
            fallback={<UnavailableDatabase id={id} />}
            readError={<DatabaseReadError id={id} />}
            loading={<LoadingDatabase id={id} linked />}
          >
            <DatabaseNodeViewContent
              id={id}
              inline
              linked
              initialViewId={node.attrs.sourceViewId ?? undefined}
            />
          </NodeProvider>
        </DeferredDatabase>
      </EmbeddedDatabase>
    );
  }
  if (node.attrs.inline) {
    return (
      <EmbeddedDatabase databaseId={id}>
        <DeferredDatabase
          wrap={(frame) => <LoadingDatabase id={id}>{frame}</LoadingDatabase>}
        >
          <NodeProvider
            nodeId={id}
            fallback={<UnavailableDatabase id={id} />}
            readError={<DatabaseReadError id={id} />}
            loading={<LoadingDatabase id={id} />}
          >
            <DatabaseNodeViewContent id={id} inline />
          </NodeProvider>
        </DeferredDatabase>
      </EmbeddedDatabase>
    );
  }
  return (
    <NodeProvider nodeId={id} fallback={<UnavailableDatabase id={id} />}>
      <DatabaseNodeViewContent id={id} />
    </NodeProvider>
  );
};
