import { createRoute, redirect } from '@tanstack/react-router';
import { z } from 'zod/v4';

import { SharedDatabasePage } from '@colanode/ui/components/pages/shared-database';
import { getWorkspaceUserId } from '@colanode/ui/routes/utils';
import {
  workspaceMaskRoute,
  workspaceRoute,
} from '@colanode/ui/routes/workspace';

const path = '/shared/$pageId/database/$databaseId';
const sharedDatabaseSearch = z.object({
  record: z
    .string()
    .regex(/^[a-z0-9]{28}$/)
    .optional()
    .catch(undefined),
});

export const sharedDatabaseRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path,
  validateSearch: sharedDatabaseSearch,
  component: () => {
    const { userId, pageId, databaseId } = sharedDatabaseRoute.useParams();
    const { record } = sharedDatabaseRoute.useSearch();
    const navigate = sharedDatabaseRoute.useNavigate();
    return (
      <SharedDatabasePage
        key={`${userId}/${pageId}/${databaseId}`}
        pageId={pageId}
        databaseId={databaseId}
        recordId={record}
        closeRecord={() => {
          void navigate({ search: {}, replace: true });
        }}
      />
    );
  },
});

export const sharedDatabaseMaskRoute = createRoute({
  getParentRoute: () => workspaceMaskRoute,
  path,
  validateSearch: sharedDatabaseSearch,
  beforeLoad: ({ params, search }) => {
    const { workspaceId, pageId, databaseId } = params;
    const userId = getWorkspaceUserId(workspaceId);
    if (userId) {
      throw redirect({
        to: '/workspace/$userId/shared/$pageId/database/$databaseId',
        params: { userId, pageId, databaseId },
        replace: true,
        search,
        mask: {
          to: '/$workspaceId/shared/$pageId/database/$databaseId',
          params,
          search,
        },
      });
    }
  },
});
