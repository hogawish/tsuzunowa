// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installRenderDiagnostics } from '../../src/lib/render-diagnostics';

const storageKey = 'tsuzunowa:render-diagnostics';
let diagnostics: ReturnType<typeof installRenderDiagnostics> | undefined;

const enable = () => {
  window.localStorage.setItem(storageKey, '1');
  diagnostics = installRenderDiagnostics();
  return diagnostics;
};

const snapshot = () => {
  const recorder = window.__tsuzunowaDiagnostics;
  if (!recorder) throw new Error('Diagnostics were not installed');
  return recorder.snapshot();
};

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
};

beforeEach(() => {
  const values = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  });
});

afterEach(() => {
  diagnostics?.dispose();
  diagnostics = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.getElementById('root')?.remove();
});

describe('render diagnostics', () => {
  it('leaves hooks, observers and timers off unless explicitly enabled', () => {
    const timer = vi.spyOn(window, 'setTimeout');
    const listeners = vi.spyOn(window, 'addEventListener');
    const observer = vi.fn();
    vi.stubGlobal('MutationObserver', observer);
    vi.stubGlobal('PerformanceObserver', observer);
    const promise = Promise.resolve('response');
    const disabled = installRenderDiagnostics();

    expect(disabled.enabled).toBe(false);
    expect(disabled.track('test', promise)).toBe(promise);
    expect(window.__tsuzunowaDiagnostics).toBeUndefined();
    expect(timer).not.toHaveBeenCalled();
    expect(listeners).not.toHaveBeenCalled();
    expect(observer).not.toHaveBeenCalled();
  });

  it('keeps diagnostics off when localStorage is unavailable', () => {
    vi.spyOn(window.localStorage, 'getItem').mockImplementation(() => {
      throw new DOMException('Storage unavailable', 'SecurityError');
    });

    expect(installRenderDiagnostics().enabled).toBe(false);
    expect(window.__tsuzunowaDiagnostics).toBeUndefined();
  });

  it('reports pending ages and slow outcomes without retaining responses or errors', async () => {
    const clock = vi.spyOn(window.performance, 'now').mockReturnValue(200);
    const recorder = enable();
    expect(recorder.enabled).toBe(true);
    expect(installRenderDiagnostics()).toBe(recorder);

    const payload = { workspaceId: 'private-workspace' };
    const error = new Error('private rejection');
    const first = deferred<typeof payload>();
    const second = deferred<never>();
    const read = recorder.track('query', first.promise);
    clock.mockReturnValue(400);
    const write = recorder.track('mutation', second.promise);
    clock.mockReturnValue(1_250);

    expect(snapshot().pending).toEqual({
      count: 2,
      maxAgeMs: 1_050,
      stages: [
        { stage: 'query', count: 1, maxAgeMs: 1_050 },
        { stage: 'mutation', count: 1, maxAgeMs: 850 },
      ],
    });

    first.resolve(payload);
    await expect(read).resolves.toBe(payload);
    second.reject(error);
    await expect(write).rejects.toBe(error);
    window.dispatchEvent(
      new ErrorEvent('error', { message: 'private message' })
    );
    window.dispatchEvent(
      new CustomEvent('unhandledrejection', { detail: 'private reason' })
    );

    const report = snapshot();
    expect(report.pending).toEqual({ count: 0, maxAgeMs: 0, stages: [] });
    expect(report.slowCompletions).toEqual({ count: 1, maxDurationMs: 1_050 });
    expect(report.errors).toEqual({ error: 1, unhandledrejection: 1 });
    expect(report.events).toContainEqual({
      kind: 'completion',
      stage: 'mutation',
      atMs: 1_250,
      durationMs: 850,
      rejected: true,
    });
    expect(JSON.stringify(report)).not.toContain('private');

    recorder.dispose();
    expect(window.__tsuzunowaDiagnostics).toBeUndefined();
    expect(recorder.track('query', first.promise)).toBe(first.promise);
  });

  it('uses page-relative times and retains early milestones after events wrap', () => {
    const clock = vi.spyOn(window.performance, 'now').mockReturnValue(100);
    const recorder = enable();
    const workerEpochTime = window.performance.timeOrigin + 75;
    recorder.mark('startup', workerEpochTime);
    for (let index = 0; index < 220; index++) {
      clock.mockReturnValue(200 + index);
      recorder.mark(`stage.${index}`);
    }

    const report = snapshot();
    expect(report.events).toHaveLength(200);
    expect(report.events[0]).toMatchObject({ stage: 'stage.20', atMs: 220 });
    expect(report.events.at(-1)).toMatchObject({
      stage: 'stage.219',
      atMs: 419,
    });
    expect(report.milestones).toHaveLength(60);
    expect(report.milestones[0]).toEqual({ stage: 'startup', atMs: 75 });
    report.events[0]!.atMs = -1;
    expect(snapshot().events[0]!.atMs).toBe(220);
  });

  it('totals repeated work by name instead of keeping only the first time', () => {
    const clock = vi.spyOn(window.performance, 'now').mockReturnValue(10);
    const recorder = enable();

    recorder.span('subset-parent', { durationMs: 4, rows: 12 });
    clock.mockReturnValue(30);
    recorder.span('subset-parent', { durationMs: 9, rows: 3 });
    clock.mockReturnValue(40);
    recorder.span('subset-id');

    const report = snapshot();
    expect(report.spans).toEqual([
      {
        name: 'subset-parent',
        count: 2,
        rows: 15,
        totalMs: 13,
        maxMs: 9,
        firstAtMs: 10,
        lastAtMs: 30,
      },
      {
        name: 'subset-id',
        count: 1,
        rows: 0,
        totalMs: 0,
        maxMs: 0,
        firstAtMs: 40,
        lastAtMs: 40,
      },
    ]);

    recorder.dispose();
    clock.mockRestore();
  });

  it('observes visible-page delays, root content changes, paint and long tasks', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const clock = vi.spyOn(window.performance, 'now').mockReturnValue(0);
    const visibility = vi.spyOn(document, 'visibilityState', 'get');
    visibility.mockReturnValue('visible');
    const root = document.createElement('div');
    root.id = 'root';
    document.body.append(root);

    type ReportEntry = Pick<
      PerformanceEntry,
      'name' | 'startTime' | 'duration'
    >;
    const observers = new Map<string, (entry: ReportEntry) => void>();
    class TestObserver {
      static supportedEntryTypes = ['paint', 'longtask'];
      constructor(
        private readonly callback: (entries: {
          getEntries: () => ReportEntry[];
        }) => void
      ) {}
      observe(options: PerformanceObserverInit) {
        if (options.type) {
          observers.set(options.type, (entry) =>
            this.callback({ getEntries: () => [entry] })
          );
        }
      }
      disconnect() {}
    }
    vi.stubGlobal('PerformanceObserver', TestObserver);
    enable();
    expect(snapshot()).toMatchObject({
      rootPresent: true,
      rootNonempty: false,
    });

    root.append('private text');
    await Promise.resolve();
    observers.get('paint')?.({
      name: 'first-paint',
      startTime: 25,
      duration: 0,
    });
    observers.get('paint')?.({
      name: 'first-contentful-paint',
      startTime: 30,
      duration: 0,
    });
    observers.get('longtask')?.({
      name: 'private attribution',
      startTime: 50,
      duration: 75,
    });
    clock.mockReturnValue(1_125);
    vi.advanceTimersByTime(1_000);
    visibility.mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(1_000);

    const report = snapshot();
    expect(report).toMatchObject({
      visibility: 'hidden',
      rootNonempty: true,
      paint: { firstPaintMs: 25, firstContentfulPaintMs: 30 },
      longTasks: { supported: true, count: 1, maxDurationMs: 75 },
      mainThreadDelay: { samples: 1, count: 1, maxDurationMs: 125 },
    });
    expect(report.events).toContainEqual({
      kind: 'root',
      rootPresent: true,
      rootNonempty: true,
      atMs: 0,
    });
    expect(JSON.stringify(report)).not.toContain('private');
  });
});
