import * as Comlink from 'comlink';

import { eventBus } from '@colanode/client/lib';
import {
  announceChange,
  forgetFinishedChanges,
  noteFinishedChange,
  readFinishedChange,
} from '@colanode/client/lib/finished-changes';
import { getRepeat } from '@colanode/client/lib/repeat-change';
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
  BroadcastQueryMessage,
  BroadcastQueryUnsubscribeMessage,
  ColanodeWorkerApi,
  ChangeRequest,
  PendingPromise,
  unknownChange,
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
/** The tab that had the database is gone, and the next one has not answered. */
let isBetweenLeaders = false;

const fs = new WebFileSystem();
const path = new WebPathService();
let app: AppService | null = null;
let appInitOutput: AppInitOutput | null = null;
let leaderId: string | undefined;
let initialization: Promise<AppInitOutput> | undefined;
let yielding = false;
let activeRequests = 0;
let requestedHandoffFor: string | undefined;
let handoffDeadline = 0;
const takeoverCooldown = 30_000;
const lastAnswersWait = 1_000;
const answersKept = 100;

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
  const requestLeader = leaderId;
  pendingPromises.set(id, pending);
  deadlines.set(
    id,
    setTimeout(() => {
      const error = new Error(
        pending.type === 'mutation'
          ? unknownChange
          : 'The local database did not respond. Try again or close an unresponsive tab.'
      );
      error.name = workerDeadline;
      takePending(id)?.reject(error);
      if (pending.type === 'query' || pending.type === 'query_and_subscribe') {
        requestOwnerHandoff(requestLeader);
      }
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
  // Syncing starts with init, and lists on screen only learn of changes here.
  eventBus.subscribe((event) => {
    broadcastMessage({
      type: 'event',
      windowId,
      event,
    });
  });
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

  void forgetFinishedChanges(candidate).catch(() => {});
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
        pending.resolve(
          await withOwnerRequest(() =>
            owner.mediator.executeQuery(pending.input)
          )
        );
        break;
      case 'query_and_subscribe':
        if (subscriptions.get(pending.key) !== pending.input)
          throw new Error('The local subscription was cancelled.');
        pending.resolve(
          await withOwnerRequest(() =>
            owner.mediator.executeQueryAndSubscribe(
              pending.key,
              pending.windowId,
              pending.input
            )
          )
        );
        if (!subscriptions.has(pending.key))
          owner.mediator.unsubscribeQuery(pending.key, pending.windowId);
        break;
      case 'mutation':
        pending.resolve(
          await withOwnerRequest(() =>
            makeChange(owner, pending.input, {
              id: pending.mutationId,
              repeated: pending.repeated || !pending.unsent,
              askedAt: pending.askedAt,
            })
          )
        );
        break;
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

/** Changes asked for by id, which may be asked for again. */
const answers = new Map<string, Promise<MutationResult<MutationInput>>>();
const answered: string[] = [];

/**
 * What to do when a change is asked for again and nobody noted that it was made.
 * Somebody else can have changed the same thing since, and that stays.
 */
const besideOthers = (input: MutationInput, askedAt?: string): MutationInput =>
  input.type === 'node.update' && input.before
    ? { ...input, unlessChangedSince: input.unlessChangedSince ?? askedAt }
    : input;

/** Makes a change once, however often it is asked for. */
const makeChange = (
  owner: AppService,
  input: MutationInput,
  { id, repeated, askedAt }: ChangeRequest
): Promise<MutationResult<MutationInput>> => {
  const repeat = getRepeat(input);
  if (repeat === 'freely') return owner.mediator.executeMutation(input);
  const known = answers.get(id);
  if (known) return known;

  const make = async () => {
    if (repeated && repeat === 'never') throw new Error(unknownChange);
    const finished = repeated ? await readFinishedChange(owner, id) : null;
    const result =
      finished ??
      (await owner.mediator.executeMutation(
        repeated ? besideOthers(input, askedAt) : input
      ));
    if (repeated)
      await announceChange(owner, input, result).catch(() => {
        console.warn('Could not show a change that was made before.');
      });
    if (repeat === 'if-unfinished' && result.success && !finished) {
      // Nobody waits for this: it only matters when the answer gets lost.
      void noteFinishedChange(owner, id, result).catch(() => {
        console.warn('Could not note a change.');
      });
    }
    return result;
  };
  const answer = make();
  answers.set(id, answer);
  const settle = () => {
    answered.push(id);
    if (answered.length > answersKept) answers.delete(answered.shift()!);
  };
  answer.then(settle, settle);
  return answer;
};

const sendMutation = (
  input: MutationInput,
  request?: ChangeRequest
): Promise<MutationResult<MutationInput>> =>
  new Promise((resolve, reject) => {
    const mutationId = request?.id ?? generateId(IdType.Mutation);
    const repeated = request?.repeated;
    const askedAt = request?.askedAt ?? new Date().toISOString();
    setPending(mutationId, {
      type: 'mutation',
      mutationId,
      input,
      unsent: isBetweenLeaders,
      repeated,
      askedAt,
      resolve,
      reject,
    });
    if (!isBetweenLeaders)
      broadcastMessage({
        type: 'mutation',
        leaderId,
        mutationId,
        input,
        repeated,
        askedAt,
      });
  });

const sendWaitingMutations = () => {
  for (const pending of pendingPromises.values()) {
    if (pending.type !== 'mutation' || !pending.unsent) continue;
    pending.unsent = false;
    const { mutationId, input, repeated, askedAt } = pending;
    broadcastMessage({
      type: 'mutation',
      leaderId,
      mutationId,
      input,
      repeated,
      askedAt,
    });
  }
};

/** What was sent to it may have been done, and the next one finds out. */
const leaderLeft = (id: string) => {
  retiredLeaders.add(id);
  leaderId = undefined;
  isBetweenLeaders = true;
  const unanswered: string[] = [];
  for (const [requestId, pending] of pendingPromises) {
    if (pending.type !== 'mutation' || pending.unsent) continue;
    if (getRepeat(pending.input) === 'never') unanswered.push(requestId);
    else Object.assign(pending, { unsent: true, repeated: true });
  }
  if (unanswered.length === 0) return;
  // Its last answers can arrive after the word that it is gone.
  setTimeout(() => {
    for (const requestId of unanswered)
      takePending(requestId)?.reject(new Error(unknownChange));
  }, lastAnswersWait);
};

const handleMessage = async (message: BroadcastMessage) => {
  if (yielding) return;
  if (message.type === 'owner.handoff.request') {
    // A timeout does not prove the owner is dead: it may be importing or
    // applying an edit. The current owner alone can agree to stop, while
    // its ordinary lock is still held until the parent terminates it.
    if (
      message.leaderId === windowId &&
      message.requesterId !== windowId &&
      app &&
      appInitOutput === 'success' &&
      activeRequests === 0
    ) {
      yielding = true;
      recordStartupStage('handoff-requested');
      reportStartupFailure();
    }
    return;
  }
  // A change is only ever given to one owner, so its answer is always right.
  if (
    (message.type === 'query_result' ||
      message.type === 'query_and_subscribe_result' ||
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
      result: await makeChange(owner, message.input, {
        id: message.mutationId,
        repeated: message.repeated,
        askedAt: message.askedAt,
      }),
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
    if (!app && message.windowId === leaderId) leaderLeft(message.windowId);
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
      if (leaderId) leaderLeft(leaderId);
      leaderId = message.leaderId;
      isBetweenLeaders = false;
      sendWaitingMutations();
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
      new Error(
        message.isUnknown
          ? unknownChange
          : 'The local database could not complete the request.'
      )
    );
  }
};

async function withOwnerRequest<T>(execute: () => Promise<T>): Promise<T> {
  if (yielding) throw new Error('The local database connection changed.');
  activeRequests++;
  try {
    return await execute();
  } finally {
    activeRequests--;
  }
}

async function respond(id: string, execute: () => Promise<BroadcastMessage>) {
  try {
    broadcastMessage(await withOwnerRequest(execute));
  } catch (error) {
    broadcastMessage({
      type: 'request_error',
      requestId: id,
      leaderId: windowId,
      isUnknown: error instanceof Error && error.message === unknownChange,
    });
  }
}

const subscribeToQuery: ColanodeWorkerApi['executeQueryAndSubscribe'] = async (
  key,
  input
) => {
  if (app && appInitOutput === 'success') {
    const owner = app;
    return withOwnerRequest(() =>
      owner.mediator.executeQueryAndSubscribe(key, windowId, input)
    );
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
    if (yielding) throw new Error('The local database connection changed.');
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
    await withOwnerRequest(() => fs.reset());
  },
  async executeMutation(input, request) {
    if (yielding) throw new Error('The local database connection changed.');
    if (!appInitOutput) {
      return sendMutation(input, request);
    }

    if (!app || appInitOutput !== 'success') {
      return Promise.reject(new Error('App not initialized'));
    }

    const owner = app;
    return withOwnerRequest(() =>
      makeChange(owner, input, request ?? { id: generateId(IdType.Mutation) })
    );
  },
  async executeQuery(input) {
    if (yielding) throw new Error('The local database connection changed.');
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

    const owner = app;
    return withOwnerRequest(() => owner.mediator.executeQuery(input));
  },
  async executeQueryAndSubscribe(key, input) {
    if (yielding) throw new Error('The local database connection changed.');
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
  async saveTempFile(file, id = generateId(IdType.TempFile)) {
    return withOwnerRequest(async () => {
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
        await sendMutation(input);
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
    });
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

// Only a read aimed at the currently known owner may request a handoff.
// A different owner could already be opening the OPFS database. Never steal
// a lock: a frozen worker can retain file handles and resume executing.
function requestOwnerHandoff(expectedLeader: string | undefined) {
  if (
    yielding ||
    appInitOutput ||
    !expectedLeader ||
    leaderId !== expectedLeader
  )
    return;
  const now = Date.now();
  if (requestedHandoffFor === expectedLeader && now < handoffDeadline) return;
  requestedHandoffFor = expectedLeader;
  handoffDeadline = now + takeoverCooldown;
  broadcastMessage({
    type: 'owner.handoff.request',
    leaderId: expectedLeader,
    requesterId: windowId,
  });
}

recordStartupStage('lock-requested');
void navigator.locks
  .request('colanode', async () => {
    recordStartupStage('lock-acquired');
    try {
      if (!(await initializeOwner())) return;
    } catch {
      // Keep the lock until the parent terminates this worker and releases OPFS.
      reportStartupFailure();
    }
    await new Promise(() => {});
  })
  .catch(reportStartupFailure);
