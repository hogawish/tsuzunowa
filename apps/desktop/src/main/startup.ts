import type { App } from 'electron';

import type { AppInitOutput } from '@colanode/client/types';

// Renderer reloads and newly opened windows share the same main-process
// services. A failed initialization stays failed until the process restarts.
export const createDesktopStartup = (
  initialize: () => Promise<AppInitOutput>,
  app: Pick<App, 'relaunch' | 'quit'>
) => {
  let initialization: Promise<AppInitOutput> | undefined;
  let restarting = false;
  return {
    init: () => (initialization ??= initialize()),
    restart: () => {
      if (restarting) return;
      restarting = true;
      app.relaunch();
      app.quit();
    },
  };
};
