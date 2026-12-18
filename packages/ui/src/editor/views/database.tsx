import { type NodeViewProps } from '@tiptap/core';
import { NodeViewWrapper } from '@tiptap/react';

import { Avatar } from '@colanode/ui/components/avatars/avatar';
import { Database } from '@colanode/ui/components/databases/database';
import { DatabaseViews } from '@colanode/ui/components/databases/database-views';
import { NodeProvider } from '@colanode/ui/components/nodes/node-provider';
import { Link } from '@colanode/ui/components/ui/link';
import { useNode } from '@colanode/ui/contexts/node';
import { isDatabaseRecordDrag } from '@colanode/ui/lib/database-drag';

const UnavailableDatabase = ({ id }: { id: string }) => (
  <NodeViewWrapper data-id={id} className="my-4 text-sm text-muted-foreground">
    Linked database unavailable
  </NodeViewWrapper>
);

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
  if (database.type !== 'database') return <UnavailableDatabase id={id} />;

  if (inline) {
    return (
      <NodeViewWrapper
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
      <NodeProvider
        nodeId={sourceDatabaseId}
        fallback={<UnavailableDatabase id={id} />}
      >
        <DatabaseNodeViewContent
          id={id}
          inline
          linked
          initialViewId={node.attrs.sourceViewId ?? undefined}
        />
      </NodeProvider>
    );
  }
  return (
    <NodeProvider nodeId={id} fallback={<UnavailableDatabase id={id} />}>
      <DatabaseNodeViewContent id={id} inline={node.attrs.inline} />
    </NodeProvider>
  );
};
