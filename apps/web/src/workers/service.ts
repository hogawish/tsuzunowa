/// <reference lib="webworker" />

// Service worker that intercepts requests with the path /asset
declare const self: ServiceWorkerGlobalScope & {
  __WB_DISABLE_DEV_LOGS: boolean;
};

import { precacheAndRoute } from 'workbox-precaching';
import { registerRoute } from 'workbox-routing';
import { NetworkFirst, StaleWhileRevalidate } from 'workbox-strategies';

import { WebFileSystem } from '@colanode/web/services/file-system';
import { WebPathService } from '@colanode/web/services/path-service';

const path = new WebPathService();
const fs = new WebFileSystem();

self.__WB_DISABLE_DEV_LOGS = true;
precacheAndRoute(self.__WB_MANIFEST);

registerRoute(
  ({ request, url }) =>
    url.origin === self.location.origin &&
    request.mode === 'navigate' &&
    !url.pathname.split('/').includes('shared') &&
    !/^\/(?:client|api)(?:\/|$)/.test(url.pathname),
  new NetworkFirst({
    cacheName: 'colanode-pages-v2',
    networkTimeoutSeconds: 3,
  })
);

registerRoute(
  ({ request, url }) =>
    url.origin === self.location.origin &&
    url.pathname.startsWith('/assets/') &&
    request.mode !== 'navigate' &&
    request.destination !== 'document',
  new StaleWhileRevalidate({
    cacheName: 'same-origin-assets-v2',
  })
);

export const downloadDbs = async () => {
  await Promise.all([downloadEmojis(), downloadIcons()]);
};

export const downloadEmojis = async () => {
  try {
    const emojiResponse = await fetch('/assets/emojis.db');
    if (!emojiResponse.ok) {
      throw new Error(
        `Failed to download emoji database: ${emojiResponse.status}`
      );
    }
    const emojiData = await emojiResponse.arrayBuffer();
    await fs.writeFile(path.emojisDatabase, new Uint8Array(emojiData));
  } catch (error) {
    console.error('Failed to download emojis:', error);
  }
};

export const downloadIcons = async () => {
  try {
    const iconResponse = await fetch('/assets/icons.db');
    if (!iconResponse.ok) {
      throw new Error(
        `Failed to download icon database: ${iconResponse.status}`
      );
    }
    const iconData = await iconResponse.arrayBuffer();
    await fs.writeFile(path.iconsDatabase, new Uint8Array(iconData));
  } catch (error) {
    console.error('Failed to download icons:', error);
  }
};

// Taking over on our own would reload every open tab without asking, and a
// reload throws away whatever has been typed but not sent yet. Wait here
// until a tab says its reader agreed, and keep serving the version they are
// already running until then.
self.addEventListener('message', (event: ExtendableMessageEvent) => {
  if (event.data?.type === 'SKIP_WAITING') void self.skipWaiting();
});

self.addEventListener('install', (event: ExtendableEvent) => {
  event.waitUntil(downloadDbs());
});

self.addEventListener('activate', (event: ExtendableEvent) => {
  event.waitUntil(self.clients.claim());
});
