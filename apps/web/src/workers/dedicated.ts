import * as Comlink from 'comlink';

import { eventBus } from '@colanode/client/lib';
import {
  enableSyncMetrics,
  syncMetrics,
  syncMetricsWorkerName,
} from '@colanode/client/lib/sync-metrics';
import {
  MutationInput,
  MutationResult,
  TempFileCreateMutationInput,
} from '@colanode/client/mutations';
import { QueryInput, QueryMap } from '@colanode/client/queries';
import { AppMeta, AppService } from '@colanode/client/services';
import { AppInitOutput } from '@colanode/client/types';
import {
  build,
  extractFileSubtype,
  generateId,
  IdType,
  isColanodeDomain,
} from '@colanode/core';
import {
  BroadcastInitMessage,
  BroadcastMessage,
  BroadcastMutationMessage,
  BroadcastQueryMessage,
  BroadcastQueryUnsubscribeMessage,
  ColanodeWorkerApi,
  PendingPromise,
  workerDeadline,
} from '@colanode/web/lib/types';
import { WebBootstrapService } from '@colanode/web/services/bootstrap';
import { WebFileSystem } from '@colanode/web/services/file-system';
import { WebKyselyService } from '@colanode/web/services/kysely-service';
import { WebPathService } from '@colanode/web/services/path-service';

const windowId = generateId(IdType.Window);
if (self.name === syncMetricsWorkerName) enableSyncMetrics();
const pendingPromises = new Map<string, PendingPromise>();
const deadlines = new Map<string, ReturnType<typeof setTimeout>>();
const subscriptions = new Map<string, QueryInput>();
const retiredLeaders = new Set<string>();

const fs = new WebFileSystem();
const path = new WebPathService();
let app: AppService | null = null;
let appInitOutput: AppInitOutput | null = null;
let leaderId: string | undefined;
let initialization: Promise<AppInitOutput> | undefined;
let owning = false;
let takingOver = false;
const queuedForOwnership = new AbortController();
const takeoverCooldown = 30_000;

const canReportStartup =
  typeof self !== 'undefined' &&
  typeof self.addEventListener === 'function' &&
  typeof self.postMessage === 'function' &&
  typeof performance !== 'undefined' &&
  Number.isFinite(performance.timeOrigin) &&
  typeof performance.now === 'function';

// Retain early ownership events until the parent can opt in.
const startupStages: Array<{ stage: string; at: number }> = [];
let startupDiagnosticsEnabled = false;

function recordStartupStage(stage: string) {
  if (!canReportStartup) return;
  const at = performance.timeOrigin + performance.now();
  if (startupDiagnosticsEnabled) {
    self.postMessage({ type: 'tsuzunowa:diagnostics', stage, at });
  } else {
    if (startupStages.length < 48) startupStages.push({ stage, at });
  }
}

function enableStartupDiagnostics(event: MessageEvent) {
  if (
    startupDiagnosticsEnabled ||
    event.data?.type !== 'tsuzunowa:diagnostics-enable'
  ) {
    return;
  }
  startupDiagnosticsEnabled = true;
  self.removeEventListener?.('message', enableStartupDiagnostics);
  for (const { stage, at } of startupStages) {
    self.postMessage({ type: 'tsuzunowa:diagnostics', stage, at });
  }
  startupStages.length = 0;
}

const broadcast = new BroadcastChannel('colanode');
broadcast.onmessage = (event) => {
  void handleMessage(event.data).catch(() => {
    console.warn('Could not process a local database message.');
  });
};

function takePending(id: string) {
  const pending = pendingPromises.get(id);
  pendingPromises.delete(id);
  clearTimeout(deadlines.get(id));
  deadlines.delete(id);
  return pending;
}

function setPending(id: string, pending: PendingPromise) {
  pendingPromises.set(id, pending);
  deadlines.set(
    id,
    setTimeout(() => {
      const error = new Error(
        pending.type === 'mutation'
          ? 'The result of this change is unknown. Check the data before trying again.'
          : 'The local database did not respond. Try the request again.'
      );
      error.name = workerDeadline;
      takePending(id)?.reject(error);
      takeOverFromSilentOwner();
    }, 25_000)
  );
}

const initializeOwner = async () => {
  const appMeta: AppMeta = {
    type: 'web',
    platform: navigator.userAgent,
    workspaceReadMode:
      import.meta.env.VITE_WORKSPACE_READ_MODE === 'on-demand'
        ? 'on-demand'
        : undefined,
  };

  recordStartupStage('bootstrap-start');
  const bootstrap = await WebBootstrapService.create(path, fs);
  recordStartupStage('bootstrap-end');
  if (bootstrap.needsFreshInstall) {
    appInitOutput = 'reset';
    recordStartupStage('reset-required');
    const pending = takePending('init');
    if (pending?.type === 'init') pending.resolve(appInitOutput);

    broadcastMessage({
      type: 'init_result',
      leaderId: windowId,
      result: appInitOutput,
    });

    return false;
  }

  const candidate = new AppService(
    appMeta,
    fs,
    new WebKyselyService(recordStartupStage),
    path
  );

  recordStartupStage('migrate-start');
  await candidate.migrate();
  recordStartupStage('migrate-end');
  recordStartupStage('init-start');
  await candidate.init();
  recordStartupStage('init-end');
  await bootstrap.updateVersion(build.version);

  await candidate.metadata.set('app', 'version', build.version);
  await candidate.metadata.set('app', 'platform', appMeta.platform);

  const domain = self.location.hostname;
  if (isColanodeDomain(domain)) {
    await candidate.createServer(new URL('https://eu.colanode.com/config'));
    await candidate.createServer(new URL('https://us.colanode.com/config'));
  }

  app = candidate;
  appInitOutput = 'success';
  leaderId = windowId;
  recordStartupStage('ready');

  broadcastMessage({
    type: 'init_result',
    leaderId: windowId,
    result: appInitOutput,
  });

  eventBus.subscribe((event) => {
    broadcastMessage({
      type: 'event',
      windowId,
      event,
    });
  });
  restoreSubscriptions();

  for (const [id, pending] of pendingPromises)
    void settleTakeoverRequest(id, pending, candidate);
  return true;
};

async function settleTakeoverRequest(
  id: string,
  pending: PendingPromise,
  owner: AppService
) {
  try {
    switch (pending.type) {
      case 'init':
        pending.resolve('success');
        break;
      case 'query':
        pending.resolve(await owner.mediator.executeQuery(pending.input));
        break;
      case 'query_and_subscribe':
        if (subscriptions.get(pending.key) !== pending.input)
          throw new Error('The local subscription was cancelled.');
        pending.resolve(
          await owner.mediator.executeQueryAndSubscribe(
            pending.key,
            pending.windowId,
            pending.input
          )
        );
        if (!subscriptions.has(pending.key))
          owner.mediator.unsubscribeQuery(pending.key, pending.windowId);
        break;
      case 'mutation':
        throw new Error(
          'The result of this change is unknown. Check the data before trying again.'
        );
    }
  } catch (error) {
    pending.reject(
      error instanceof Error
        ? error
        : new Error('Local database request failed.')
    );
  } finally {
    takePending(id);
  }
}

const broadcastMessage = (message: BroadcastMessage) => {
  broadcast.postMessage(message);
};

const restoreSubscriptions = () => {
  const pendingKeys = new Set<string>();
  for (const promise of pendingPromises.values()) {
    if (
      promise.type === 'query_and_subscribe' &&
      subscriptions.get(promise.key) === promise.input
    ) {
      pendingKeys.add(promise.key);
    }
  }

  for (const [key, input] of subscriptions) {
    if (pendingKeys.has(key)) continue;

    void subscribeToQuery(key, input).then(
      (result) => {
        if (subscriptions.get(key) === input) {
          eventBus.publish({ type: 'query.result.updated', id: key, result });
        } else if (!subscriptions.has(key)) {
          void api.unsubscribeQuery(key);
        }
      },
      () => {
        console.warn('Could not restore a live query after changing tabs.');
      }
    );
  }
};

const replayPendingReads = () => {
  for (const promise of pendingPromises.values()) {
    if (promise.type === 'query') {
      broadcastMessage({
        type: 'query',
        leaderId,
        queryId: promise.queryId,
        input: promise.input,
      });
    } else if (
      promise.type === 'query_and_subscribe' &&
      subscriptions.get(promise.key) === promise.input
    ) {
      broadcastMessage({
        type: 'query_and_subscribe',
        leaderId,
        queryId: promise.queryId,
        key: promise.key,
        windowId,
        input: promise.input,
      });
    }
  }
};

const handleMessage = async (message: BroadcastMessage) => {
  if (
    (message.type === 'query_result' ||
      message.type === 'query_and_subscribe_result' ||
      message.type === 'mutation_result' ||
      message.type === 'request_error') &&
    message.leaderId &&
    leaderId &&
    message.leaderId !== leaderId
  ) {
    return;
  }

  if (message.type === 'init') {
    if (!appInitOutput) {
      return;
    }

    broadcastMessage({
      type: 'init_result',
      leaderId: windowId,
      result: appInitOutput,
    });
  } else if (message.type === 'event') {
    if (message.windowId === windowId) {
      return;
    }

    eventBus.publish(message.event);
  } else if (message.type === 'mutation') {
    const owner = app;
    if (
      !owner ||
      appInitOutput !== 'success' ||
      (message.leaderId && message.leaderId !== windowId)
    ) {
      return;
    }
    await respond(message.mutationId, async () => ({
      type: 'mutation_result',
      leaderId: windowId,
      mutationId: message.mutationId,
      result: await owner.mediator.executeMutation(message.input),
    }));
  } else if (message.type === 'query') {
    if (
      !app ||
      appInitOutput !== 'success' ||
      (message.leaderId && message.leaderId !== windowId)
    ) {
      return;
    }

    const owner = app;
    await respond(message.queryId, async () => ({
      type: 'query_result',
      leaderId: windowId,
      queryId: message.queryId,
      result: await owner.mediator.executeQuery(message.input),
    }));
  } else if (message.type === 'query_and_subscribe') {
    if (
      !app ||
      appInitOutput !== 'success' ||
      (message.leaderId && message.leaderId !== windowId)
    ) {
      return;
    }

    const owner = app;
    await respond(message.queryId, async () => ({
      type: 'query_and_subscribe_result',
      leaderId: windowId,
      queryId: message.queryId,
      key: message.key,
      windowId: message.windowId,
      result: await owner.mediator.executeQueryAndSubscribe(
        message.key,
        message.windowId,
        message.input
      ),
    }));
  } else if (message.type === 'window.closed') {
    app?.mediator.unsubscribeWindow(message.windowId);
  } else if (message.type === 'query_unsubscribe') {
    if (!app) {
      return;
    }

    app.mediator.unsubscribeQuery(message.key, message.windowId);
  } else if (message.type === 'init_result') {
    if (
      !appInitOutput &&
      message.result === 'success' &&
      message.leaderId &&
      message.leaderId !== leaderId &&
      !retiredLeaders.has(message.leaderId)
    ) {
      if (leaderId) retiredLeaders.add(leaderId);
      leaderId = message.leaderId;
      replayPendingReads();
      restoreSubscriptions();
    }

    const promise = takePending('init');
    if (!promise || promise.type !== 'init') {
      return;
    }

    promise.resolve(message.result);
  } else if (message.type === 'query_result') {
    const promise = takePending(message.queryId);
    if (!promise || promise.type !== 'query') {
      return;
    }

    promise.resolve(message.result);
  } else if (message.type === 'query_and_subscribe_result') {
    const promise = takePending(message.queryId);
    if (!promise || promise.type !== 'query_and_subscribe') {
      return;
    }

    promise.resolve(message.result);
  } else if (message.type === 'mutation_result') {
    const promise = takePending(message.mutationId);
    if (!promise || promise.type !== 'mutation') {
      return;
    }

    promise.resolve(message.result);
  } else if (message.type === 'request_error') {
    const pending = takePending(message.requestId);
    pending?.reject(
      new Error('The local database could not complete the request.')
    );
  }
};

async function respond(id: string, execute: () => Promise<BroadcastMessage>) {
  try {
    broadcastMessage(await execute());
  } catch {
    broadcastMessage({
      type: 'request_error',
      requestId: id,
      leaderId: windowId,
    });
  }
}

const subscribeToQuery: ColanodeWorkerApi['executeQueryAndSubscribe'] = async (
  key,
  input
) => {
  if (app && appInitOutput === 'success') {
    return app.mediator.executeQueryAndSubscribe(key, windowId, input);
  }

  const queryId = generateId(IdType.Query);
  const promise = new Promise<QueryMap[QueryInput['type']]['output']>(
    (resolve, reject) => {
      setPending(queryId, {
        type: 'query_and_subscribe',
        queryId,
        key,
        windowId,
        input,
        resolve,
        reject,
      });
    }
  );
  broadcastMessage({
    type: 'query_and_subscribe',
    leaderId,
    queryId,
    key,
    windowId,
    input,
  });
  return promise;
};

const api: ColanodeWorkerApi = {
  async readSyncMetrics() {
    return syncMetrics
      ? {
          owner: app !== null,
          metrics: syncMetrics.snapshot(),
          activeSyncRoots:
            app
              ?.getWorkspaces()
              .reduce(
                (total, ws) =>
                  total +
                  (ws.readOnDemand
                    ? 0
                    : ws.collaborations.getActiveCollaborations().length),
                0
              ) ?? null,
        }
      : null;
  },
  async getWindowId() {
    return windowId;
  },
  async init() {
    if (appInitOutput) return appInitOutput;
    if (!initialization) {
      initialization = new Promise<AppInitOutput>((resolve, reject) => {
        setPending('init', { type: 'init', resolve, reject });
      }).finally(() => {
        initialization = undefined;
      });
      const message: BroadcastInitMessage = { type: 'init' };
      broadcastMessage(message);
    }
    return initialization;
  },
  async reset() {
    await fs.reset();
  },
  async executeMutation(input) {
    if (!appInitOutput) {
      const mutationId = generateId(IdType.Mutation);
      const message: BroadcastMutationMessage = {
        type: 'mutation',
        leaderId,
        mutationId,
        input,
      };

      const promise = new Promise<MutationResult<MutationInput>>(
        (resolve, reject) => {
          setPending(mutationId, {
            type: 'mutation',
            mutationId,
            input,
            resolve,
            reject,
          });
        }
      );

      broadcastMessage(message);
      return promise;
    }

    if (!app || appInitOutput !== 'success') {
      return Promise.reject(new Error('App not initialized'));
    }

    return app.mediator.executeMutation(input);
  },
  async executeQuery(input) {
    if (!appInitOutput) {
      const queryId = generateId(IdType.Query);
      const message: BroadcastQueryMessage = {
        type: 'query',
        leaderId,
        queryId,
        input,
      };

      const promise = new Promise<QueryMap[QueryInput['type']]['output']>(
        (resolve, reject) => {
          setPending(queryId, {
            type: 'query',
            queryId,
            input,
            resolve,
            reject,
          });
        }
      );

      broadcastMessage(message);
      return promise;
    }

    if (!app || appInitOutput !== 'success') {
      return Promise.reject(new Error('App not initialized'));
    }

    return app.mediator.executeQuery(input);
  },
  async executeQueryAndSubscribe(key, input) {
    if (appInitOutput === 'reset') {
      return Promise.reject(new Error('App not initialized'));
    }

    subscriptions.set(key, input);
    return subscribeToQuery(key, input);
  },
  async unsubscribeQuery(key) {
    subscriptions.delete(key);

    if (!appInitOutput) {
      const message: BroadcastQueryUnsubscribeMessage = {
        type: 'query_unsubscribe',
        key,
        windowId,
      };

      broadcastMessage(message);
      return Promise.resolve();
    }

    if (!app || appInitOutput !== 'success') {
      return;
    }

    return app.mediator.unsubscribeQuery(key, windowId);
  },
  subscribe(callback) {
    const id = eventBus.subscribe(callback);
    return Promise.resolve(id);
  },
  unsubscribe(subscriptionId) {
    eventBus.unsubscribe(subscriptionId);
    return Promise.resolve();
  },
  publish(event) {
    eventBus.publish(event);
  },
  async saveTempFile(file) {
    const id = generateId(IdType.TempFile);
    const extension = path.extension(file.name);
    const mimeType = file.type;
    const subtype = extractFileSubtype(mimeType);
    const filePath = path.tempFile(id + extension);

    const arrayBuffer = await file.arrayBuffer();
    const fileData = new Uint8Array(arrayBuffer);

    await fs.writeFile(filePath, fileData);
    const input: TempFileCreateMutationInput = {
      type: 'temp.file.create',
      id,
      name: file.name,
      size: file.size,
      mimeType,
      subtype,
      extension,
      path: filePath,
    };

    if (app && appInitOutput === 'success') {
      await app.mediator.executeMutation(input);
    } else {
      const mutationId = generateId(IdType.Mutation);
      const message: BroadcastMutationMessage = {
        type: 'mutation',
        leaderId,
        mutationId,
        input,
      };

      const promise = new Promise<MutationResult<MutationInput>>(
        (resolve, reject) => {
          setPending(mutationId, {
            type: 'mutation',
            mutationId,
            input,
            resolve,
            reject,
          });
        }
      );

      broadcastMessage(message);
      await promise;
    }

    const url = await fs.url(filePath);
    if (!url) {
      await fs.delete(filePath);
      return Promise.reject(new Error('Failed to save temp file'));
    }

    return {
      id,
      name: file.name,
      size: file.size,
      mimeType,
      subtype,
      path: filePath,
      extension,
      url,
    };
  },
};

if (canReportStartup) {
  self.addEventListener('message', enableStartupDiagnostics);
}
Comlink.expose(api);

function reportStartupFailure() {
  recordStartupStage('failed');
  app = null;
  appInitOutput = null;
  for (const id of pendingPromises.keys())
    takePending(id)?.reject(new Error('Could not open the local database.'));
  self.postMessage({ type: 'local_database_worker_failed' });
}

const ownLocalDatabase = async () => {
  owning = true;
  recordStartupStage('lock-acquired');
  try {
    if (!(await initializeOwner())) return;
  } catch {
    // Keep the lock until the parent terminates this worker and releases OPFS.
    reportStartupFailure();
  }
  await new Promise(() => {});
};

/**
 * Take the local database away from a tab that holds it but has stopped
 * answering. A tab the browser froze keeps the lock while it sleeps, and
 * nothing it is waiting for can wake it, so every other tab would wait on
 * it for good. The tab that is in front, and whose reads have run out of
 * time, is the one that needs it.
 */
function takeOverFromSilentOwner() {
  // Only an owner we have heard from can have gone quiet. While the first
  // one is still opening the database it says nothing, and taking it from
  // there would only start that work over in another tab.
  if (owning || takingOver || !leaderId) return;
  takingOver = true;
  setTimeout(() => {
    takingOver = false;
  }, takeoverCooldown);
  recordStartupStage('takeover-requested');
  // Our place in the queue is behind the owner we are about to replace.
  queuedForOwnership.abort();
  void navigator.locks
    .request('colanode', { steal: true }, ownLocalDatabase)
    .catch(reportStartupFailure);
}

recordStartupStage('lock-requested');
void navigator.locks
  .request('colanode', { signal: queuedForOwnership.signal }, ownLocalDatabase)
  .catch(() => {
    // Leaving the queue to steal the lock is not a startup failure.
    if (!queuedForOwnership.signal.aborted) reportStartupFailure();
  });
