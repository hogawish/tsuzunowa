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
    // An export can be many gigabytes and must never end up in the cache.
    !url.pathname.split('/').includes('static-sites') &&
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

// A waiting worker changes the controller for every existing app tab.
// Collect explicit per-client approval before requesting that transition.
const approvals = new Set<string>();
let updateQueue = Promise.resolve();
let activating = false;

self.addEventListener('message', (event: ExtendableMessageEvent) => {
  if (
    event.data?.type !== 'SKIP_WAITING' &&
    event.data?.type !== 'CANCEL_UPDATE'
  )
    return;
  const client = event.source;
  if (!client || !('id' in client) || client.type !== 'window') return;

  const approve = event.data.type === 'SKIP_WAITING';
  if (approve) approvals.add(client.id);
  else approvals.delete(client.id);

  updateQueue = updateQueue
    .catch(() => {})
    .then(async () => {
      if (!approve || activating) return;
      const windows = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });
      const appTabs = windows.filter((window) =>
        window.url.startsWith(self.registration.scope)
      );
      if (
        !appTabs.length ||
        !appTabs.every((window) => approvals.has(window.id))
      )
        return;
      activating = true;
      try {
        await self.skipWaiting();
      } catch (error) {
        activating = false;
        throw error;
      }
    });
  event.waitUntil(updateQueue);
});

self.addEventListener('install', (event: ExtendableEvent) => {
  event.waitUntil(downloadDbs());
});

self.addEventListener('activate', (event: ExtendableEvent) => {
  event.waitUntil(self.clients.claim());
});
