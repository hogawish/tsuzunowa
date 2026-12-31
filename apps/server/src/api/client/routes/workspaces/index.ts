import { FastifyPluginCallback } from 'fastify';

import { accountAuthenticator } from '@colanode/server/api/client/plugins/account-auth';
import { workspaceAuthenticator } from '@colanode/server/api/client/plugins/workspace-auth';
import { browseRoutes } from '@colanode/server/api/client/routes/workspaces/browse';
import { canCreateSpace } from '@colanode/server/lib/creation-policy';

import { bodyRoutes } from './bodies';
import { cachedNodeAccessRoute } from './cached-node-access';
import { changeHistoryRoutes } from './change-history';
import { contentReviewsRoutes } from './content-reviews';
import { databaseAheadRoute } from './database-ahead';
import { deletedNodeRoutes } from './deleted-nodes';
import { fieldChangeRoutes } from './field-changes';
import { fileAheadRoutes } from './file-ahead';
import { fileRoutes } from './files';
import { groupRoutes } from './groups';
import { inviteeSearchRoute } from './invitee-search';
import { mutationsRoutes } from './mutations';
import { nodeAheadRoute } from './node-ahead';
import { nodeArchiveRoutes } from './node-archives';
import { nodeCatchUpRoute } from './node-catch-up';
import { nodeCheckRoute } from './node-check';
import { nodeStatesRoute } from './node-states';
import { notionEnrichmentRoutes } from './notion-enrichment';
import { notionMigrationRoutes } from './notion-migrations';
import { notionPageRoutes } from './notion-pages';
import { notionRepairRoutes } from './notion-repairs';
import { spaceMoveRoutes } from './space-moves';
import { pageInvitationAcceptRoute } from './page-invitation-accept';
import { pageSharesRoutes } from './page-shares';
import { partialSyncRoute } from './partial-sync';
import { recordRoutes } from './records';
import { workspaceRootHeadersRoute } from './root-headers';
import { spaceAdminRoutes } from './space-admins';
import { spaceCreationRoutes } from './space-creation';
import { spaceCreationPolicyRoutes } from './space-creation-policy';
import { spaceDownloadsRoutes } from './space-downloads';
import {
  spaceInvitationAcceptRoute,
  spaceInvitationRoutes,
} from './space-invitations';
import { userRoutes } from './users';
import { workspaceCreateRoute } from './workspace-create';
import { workspaceDeleteRoute } from './workspace-delete';
import { workspaceGetRoute } from './workspace-get';
import { workspaceUpdateRoute } from './workspace-update';
import { accessMonitorRoutes } from '../accounts/access-monitor';
import { workspaceAgentKeyRoutes } from '../accounts/agent-keys';
import { adminManagementRoutes } from '../accounts/agent-management';

export const workspaceRoutes: FastifyPluginCallback = (instance, _, done) => {
  instance.register(accountAuthenticator);

  instance.register(workspaceCreateRoute);
  instance.register(pageInvitationAcceptRoute);
  instance.register(spaceInvitationAcceptRoute);

  instance.register(
    (subInstance) => {
      subInstance.register(workspaceAuthenticator);

      subInstance.get('/creation-capabilities', async (request, reply) => {
        reply.header('Cache-Control', 'private, no-store');
        return { createSpace: await canCreateSpace(request.workspace) };
      });
      subInstance.register(adminManagementRoutes, {
        prefix: '/management-keys',
        workspace: true,
      });
      subInstance.register(accessMonitorRoutes, {
        prefix: '/access',
        workspace: true,
      });
      subInstance.register(workspaceAgentKeyRoutes, { prefix: '/agent-keys' });
      subInstance.register(spaceCreationPolicyRoutes);
      subInstance.register(spaceCreationRoutes, { prefix: '/space-creation' });
      subInstance.register(workspaceDeleteRoute);
      subInstance.register(workspaceGetRoute);
      subInstance.register(workspaceUpdateRoute);

      subInstance.register(bodyRoutes, { prefix: '/bodies' });
      subInstance.register(changeHistoryRoutes, {
        prefix: '/change-history',
      });
      subInstance.register(cachedNodeAccessRoute);
      subInstance.register(groupRoutes, { prefix: '/groups' });
      subInstance.register(contentReviewsRoutes, {
        prefix: '/content-reviews',
      });
      subInstance.register(fileRoutes, { prefix: '/files' });
      subInstance.register(pageSharesRoutes, { prefix: '/page-shares' });
      subInstance.register(spaceInvitationRoutes, {
        prefix: '/space-invitations',
      });
      subInstance.register(spaceAdminRoutes, { prefix: '/space-admins' });
      subInstance.register(spaceDownloadsRoutes, {
        prefix: '/space-downloads',
      });
      subInstance.register(inviteeSearchRoute);
      subInstance.register(recordRoutes, { prefix: '/records' });
      subInstance.register(notionEnrichmentRoutes, {
        prefix: '/notion-enrichment',
      });
      subInstance.register(notionMigrationRoutes, {
        prefix: '/notion-migrations',
      });
      subInstance.register(notionRepairRoutes, { prefix: '/notion-repairs' });
      subInstance.register(spaceMoveRoutes, { prefix: '/space-moves' });
      subInstance.register(nodeArchiveRoutes, { prefix: '/node-archives' });
      subInstance.register(deletedNodeRoutes, { prefix: '/deleted-nodes' });
      subInstance.register(fieldChangeRoutes, { prefix: '/field-changes' });
      subInstance.register(notionPageRoutes, { prefix: '/notion-pages' });
      subInstance.register(userRoutes, { prefix: '/users' });
      subInstance.register(mutationsRoutes, { prefix: '/mutations' });
      subInstance.register(browseRoutes, { prefix: '/browse' });
      subInstance.register(workspaceRootHeadersRoute);
      subInstance.register(nodeCatchUpRoute);
      subInstance.register(nodeCheckRoute);
      subInstance.register(databaseAheadRoute);
      subInstance.register(nodeAheadRoute);
      subInstance.register(nodeStatesRoute);
      subInstance.register(partialSyncRoute);
      subInstance.register(fileAheadRoutes);
    },
    {
      prefix: '/:workspaceId',
    }
  );

  done();
};
