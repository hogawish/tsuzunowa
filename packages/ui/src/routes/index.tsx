import { createRouter } from '@tanstack/react-router';

import { authRoute } from '@colanode/ui/routes/auth';
import { loginRoute } from '@colanode/ui/routes/auth/login';
import { operatorLinkRoute } from '@colanode/ui/routes/auth/operator';
import { registerRoute } from '@colanode/ui/routes/auth/register';
import { resetRoute } from '@colanode/ui/routes/auth/reset';
import { workspaceCreateRoute } from '@colanode/ui/routes/create';
import { homeRoute } from '@colanode/ui/routes/home';
import {
  pageInviteRoute,
  spaceInviteRoute,
} from '@colanode/ui/routes/page-invite';
import { rootRoute } from '@colanode/ui/routes/root';
import { setupRoute } from '@colanode/ui/routes/setup';
import {
  workspaceRoute,
  workspaceMaskRoute,
} from '@colanode/ui/routes/workspace';
import {
  accountSettingsMaskRoute,
  accountSettingsRoute,
} from '@colanode/ui/routes/workspace/account';
import {
  appAppearanceMaskRoute,
  appAppearanceRoute,
} from '@colanode/ui/routes/workspace/appearance';
import {
  workspaceDownloadsMaskRoute,
  workspaceDownloadsRoute,
} from '@colanode/ui/routes/workspace/downloads';
import {
  workspaceGroupsRoute,
  workspaceGroupsMaskRoute,
} from '@colanode/ui/routes/workspace/groups';
import {
  workspaceHomeMaskRoute,
  workspaceHomeRoute,
} from '@colanode/ui/routes/workspace/home';
import { infoMaskRoute, infoRoute } from '@colanode/ui/routes/workspace/info';
import {
  integrationsMaskRoute,
  integrationsRoute,
} from '@colanode/ui/routes/workspace/integrations';
import {
  logoutMaskRoute,
  logoutRoute,
} from '@colanode/ui/routes/workspace/logout';
import { modalNodeRoute } from '@colanode/ui/routes/workspace/modal';
import { nodeMaskRoute, nodeRoute } from '@colanode/ui/routes/workspace/node';
import {
  workspaceRedirectMaskRoute,
  workspaceRedirectRoute,
} from '@colanode/ui/routes/workspace/redirect';
import {
  serverAdministrationMaskRoute,
  serverAdministrationRoute,
  serverAdministrationSectionMaskRoute,
  serverAdministrationSectionRoute,
} from '@colanode/ui/routes/workspace/server-administration';
import {
  workspaceSettingsMaskRoute,
  workspaceSettingsRoute,
} from '@colanode/ui/routes/workspace/settings';
import {
  sharedDatabaseMaskRoute,
  sharedDatabaseRoute,
} from '@colanode/ui/routes/workspace/shared-database';
import {
  sharedPageMaskRoute,
  sharedPageRoute,
} from '@colanode/ui/routes/workspace/shared-page';
import {
  browserStorageMaskRoute,
  browserStorageRoute,
} from '@colanode/ui/routes/workspace/storage';
import {
  workspaceTrashMaskRoute,
  workspaceTrashRoute,
} from '@colanode/ui/routes/workspace/trash';
import {
  workspaceUploadsMaskRoute,
  workspaceUploadsRoute,
} from '@colanode/ui/routes/workspace/uploads';
import {
  workspaceUsersMaskRoute,
  workspaceUsersRoute,
} from '@colanode/ui/routes/workspace/users';

export const routeTree = rootRoute.addChildren([
  homeRoute,
  pageInviteRoute,
  spaceInviteRoute,
  setupRoute,
  operatorLinkRoute,
  authRoute.addChildren([loginRoute, registerRoute, resetRoute]),
  workspaceCreateRoute,
  workspaceRoute.addChildren([
    workspaceRedirectRoute,
    workspaceHomeRoute,
    nodeRoute.addChildren([modalNodeRoute]),
    sharedPageRoute,
    sharedDatabaseRoute,
    workspaceDownloadsRoute,
    workspaceTrashRoute,
    workspaceUploadsRoute,
    workspaceUsersRoute,
    workspaceGroupsRoute,
    workspaceSettingsRoute,
    accountSettingsRoute,
    serverAdministrationRoute,
    serverAdministrationSectionRoute,
    logoutRoute,
    infoRoute,
    integrationsRoute,
    appAppearanceRoute,
    browserStorageRoute,
  ]),
  workspaceMaskRoute.addChildren([
    workspaceRedirectMaskRoute,
    workspaceHomeMaskRoute,
    nodeMaskRoute,
    sharedPageMaskRoute,
    sharedDatabaseMaskRoute,
    workspaceSettingsMaskRoute,
    workspaceUsersMaskRoute,
    workspaceGroupsMaskRoute,
    workspaceUploadsMaskRoute,
    workspaceDownloadsMaskRoute,
    workspaceTrashMaskRoute,
    accountSettingsMaskRoute,
    serverAdministrationMaskRoute,
    serverAdministrationSectionMaskRoute,
    logoutMaskRoute,
    infoMaskRoute,
    integrationsMaskRoute,
    appAppearanceMaskRoute,
    browserStorageMaskRoute,
  ]),
]);

export const router = createRouter({ routeTree });

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
