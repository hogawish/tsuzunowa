import ky from 'ky';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SyncMetrics, utf8ByteLength } from '@colanode/client/lib/sync-metrics';
import {
  installSyncMetrics,
  SyncViewMetrics,
} from '@colanode/web/lib/sync-metrics';

const storageKey = 'tsuzunowa:sync-metrics';

beforeEach(() => {
  const values = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete window.__tsuzunowaSyncMetrics;
});

describe('sync traffic', () => {
  it('counts serialized UTF-8 WebSocket payloads without retaining data', () => {
    const metrics = new SyncMetrics();
    const data = '{"id":"private","text":"文😀"}';
    metrics.socket('received', data, 'synchronizer.output');
    metrics.socket('sent', 'watch', 'workspace.watch');
    expect(utf8ByteLength('aé文😀\ud800')).toBe(13);
    expect(metrics.snapshot().websocketJsonUtf8).toEqual({
      sent: { bytes: 5, count: 1 },
      received: { bytes: new TextEncoder().encode(data).byteLength, count: 1 },
      syncSent: { bytes: 0, count: 0 },
      syncReceived: {
        bytes: new TextEncoder().encode(data).byteLength,
        count: 1,
      },
    });
    expect(JSON.stringify(metrics.snapshot())).not.toContain('private');
  });

  it('counts the actual request and consumed response JSON without reserializing', async () => {
    const metrics = new SyncMetrics();
    const json = '{ "text": "作品😀" }';
    const requestBody = '{"mutations":[{"text":"編集"}]}';
    const fetchMock = vi.fn(async (request: Request | URL | string) => {
      if (!(request instanceof Request)) throw new Error('Expected a request');
      expect(await request.text()).toEqual(requestBody);
      return new Response(json, {
        headers: { 'Content-Type': 'application/json' },
      });
    });
    await expect(
      ky
        .post('https://example.invalid/path', {
          json: JSON.parse(requestBody),
          fetch: fetchMock,
          ...metrics.httpOptions('mutations'),
        })
        .json()
    ).resolves.toEqual({ text: '作品😀' });
    expect(metrics.snapshot().httpJsonBodies.mutations).toEqual({
      request: { count: 1, bytes: utf8ByteLength(requestBody) },
      response: { count: 1, bytes: utf8ByteLength(json) },
    });
  });

  it('keeps offline node and body outcomes separate', () => {
    const metrics = new SyncMetrics();
    metrics.offlineRead('node', 'miss');
    metrics.offlineRead('body', 'hit');
    metrics.offlineRead('body', 'miss');
    metrics.offlineRead('body', 'error');
    expect(metrics.snapshot().onDemandOfflineReads).toEqual({
      node: { hit: 0, miss: 1, error: 0, hitRate: 0 },
      body: { hit: 1, miss: 1, error: 1, hitRate: 0.5 },
    });
  });
});

describe('local use metrics', () => {
  it('leaves the console hook off until opted in and returns a separate worker report', async () => {
    const workerMetrics = new SyncMetrics().snapshot();
    const readWorker = vi.fn().mockResolvedValue({
      owner: false,
      activeSyncRoots: null,
      metrics: workerMetrics,
    });
    expect(installSyncMetrics(readWorker)).toBeUndefined();
    expect(window.__tsuzunowaSyncMetrics).toBeUndefined();
    window.localStorage.setItem(storageKey, '1');
    expect(installSyncMetrics(readWorker)).toBeDefined();
    expect(readWorker).not.toHaveBeenCalled();
    const report = await window.__tsuzunowaSyncMetrics!.snapshot();
    expect(report.worker).toEqual({
      owner: false,
      activeSyncRoots: null,
      metrics: workerMetrics,
    });
  });

  it('reports anonymous revisit distributions and tracks at most 512 distinct targets', () => {
    const metrics = new SyncViewMetrics();
    for (let id = 0; id < 513; id++) {
      metrics.visit({
        userId: 'private-user',
        pageId: `private-page-${id}`,
        rootId: 'private-root',
      });
    }
    metrics.visit({
      userId: 'private-user',
      pageId: 'private-page-0',
      rootId: 'private-root',
    });
    metrics.visit({ userId: 'other-user', pageId: 'private-page-0' });
    const report = metrics.snapshot();
    expect(report.fullSync.pageVisits).toEqual({
      visits: 514,
      trackedDistinct: 512,
      visitsOutsideTrackingLimit: 1,
      repeatVisits: 1,
      visitedOnce: 511,
      visitedTwoToFive: 1,
      visitedSixOrMore: 0,
    });
    expect(report.fullSync.rootVisits).toMatchObject({
      visits: 514,
      repeatVisits: 513,
      visitedSixOrMore: 1,
    });
    expect(report.onDemand.pageVisits).toMatchObject({
      visits: 1,
      trackedDistinct: 1,
    });
    expect(JSON.stringify(report)).not.toContain('private');
  });

  it('computes an initial local hit rate from body reads, including pending arrivals', () => {
    const metrics = new SyncViewMetrics();
    expect(
      metrics.snapshot().fullSync.firstDocumentReads.immediateHitRate
    ).toBeNull();
    metrics.documentRead('hit');
    metrics.documentRead('miss');
    metrics.documentRead('pending');
    metrics.documentRead('noLocalEvidence');
    metrics.documentRead('error');
    expect(metrics.snapshot().fullSync.firstDocumentReads).toEqual({
      hit: 1,
      miss: 1,
      pending: 1,
      noLocalEvidence: 1,
      error: 1,
      immediateHitRate: 1 / 3,
    });
  });
});
