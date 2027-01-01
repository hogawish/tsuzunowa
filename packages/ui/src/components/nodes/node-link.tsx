import type { ReactNode } from 'react';

import { Link } from '@colanode/ui/components/ui/link';
import { useWorkspace } from '@colanode/ui/contexts/workspace';

/**
 * Opens a node without loading the app again. A plain address does not lead
 * there in the desktop app, which starts at the home of the workspace.
 */
export const NodeLink = ({
  nodeId,
  className,
  onOpen,
  children,
}: {
  nodeId: string;
  className: string;
  onOpen: () => void;
  children: ReactNode;
}) => {
  const { userId, workspaceId } = useWorkspace();
  return (
    <Link
      className={className}
      onClick={onOpen}
      to="/workspace/$userId/$nodeId"
      params={{ userId, nodeId }}
      mask={{
        to: '/$workspaceId/$nodeId',
        params: { workspaceId, nodeId },
      }}
    >
      {children}
    </Link>
  );
};
