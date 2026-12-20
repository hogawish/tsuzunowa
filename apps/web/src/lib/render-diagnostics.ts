const STORAGE_KEY = 'tsuzunowa:render-diagnostics';
const EVENT_LIMIT = 200;
const MILESTONE_LIMIT = 60;
const SPAN_LIMIT = 40;
const SLOW_COMPLETION_MS = 1_000;
const DELAY_SAMPLE_MS = 1_000;
const MAIN_THREAD_DELAY_MS = 50;

type RenderDiagnostics = {
  readonly enabled: boolean;
  // Stage names are static labels supplied by the application.
  mark(stage: string, at?: number): void;
  // Counts and durations for work that happens more than once.
  span(name: string, data?: { durationMs?: number; rows?: number }): void;
  track<T>(stage: string, promise: Promise<T>): Promise<T>;
  dispose(): void;
};

type RootState = { rootPresent: boolean; rootNonempty: boolean };

type Signal =
  | { kind: 'mark'; stage: string }
  | { kind: 'visibility'; state: DocumentVisibilityState }
  | ({ kind: 'root' } & RootState)
  | { kind: 'paint'; name: 'first-paint' | 'first-contentful-paint' }
  | { kind: 'long-task' | 'main-thread-delay'; durationMs: number }
  | { kind: 'error'; source: 'error' | 'unhandledrejection' }
  | {
      kind: 'completion';
      stage: string;
      durationMs: number;
      rejected: boolean;
    };

type DiagnosticEvent = Signal & { atMs: number };
type Pending = { count: number; maxAgeMs: number };
type SpanTotals = {
  count: number;
  rows: number;
  totalMs: number;
  maxMs: number;
  firstAtMs: number;
  lastAtMs: number;
};

type DiagnosticsSnapshot = RootState & {
  elapsedMs: number;
  visibility: DocumentVisibilityState;
  paint: { firstPaintMs: number | null; firstContentfulPaintMs: number | null };
  longTasks: { supported: boolean; count: number; maxDurationMs: number };
  mainThreadDelay: { samples: number; count: number; maxDurationMs: number };
  errors: { error: number; unhandledrejection: number };
  pending: Pending & { stages: ({ stage: string } & Pending)[] };
  slowCompletions: { count: number; maxDurationMs: number };
  milestones: { stage: string; atMs: number }[];
  spans: ({ name: string } & SpanTotals)[];
  events: DiagnosticEvent[];
};

declare global {
  interface Window {
    __tsuzunowaDiagnostics?: { snapshot(): DiagnosticsSnapshot };
  }
}

const disabled: RenderDiagnostics = {
  enabled: false,
  mark() {},
  span() {},
  track: (_stage, promise) => promise,
  dispose() {},
};

let active: RenderDiagnostics | undefined;

export const installRenderDiagnostics = (): RenderDiagnostics => {
  try {
    if (
      typeof window === 'undefined' ||
      window.localStorage.getItem(STORAGE_KEY) !== '1'
    ) {
      return disabled;
    }
  } catch {
    return disabled;
  }

  if (active) return active;

  const clock = window.performance;
  const now = () => clock.now();
  const signals: DiagnosticEvent[] = [];
  const milestones = new Map<string, number>();
  let nextSignal = 0;
  let disposed = false;
  const inFlight = new Set<{ stage: string; startedAt: number }>();
  const paint: DiagnosticsSnapshot['paint'] = {
    firstPaintMs: null,
    firstContentfulPaintMs: null,
  };
  const longTasks = { supported: false, count: 0, maxDurationMs: 0 };
  const mainThreadDelay = { samples: 0, count: 0, maxDurationMs: 0 };
  const errors = { error: 0, unhandledrejection: 0 };
  const slowCompletions = { count: 0, maxDurationMs: 0 };
  const spans = new Map<string, SpanTotals>();

  const record = (signal: Signal, atMs = now()) => {
    if (disposed) return;
    signals[nextSignal] = { ...signal, atMs };
    nextSignal = (nextSignal + 1) % EVENT_LIMIT;
  };

  const rootState = (): RootState => {
    const root = document.getElementById('root');
    return {
      rootPresent: root !== null,
      rootNonempty: root?.hasChildNodes() ?? false,
    };
  };
  let lastRootState = rootState();
  record({ kind: 'root', ...lastRootState });
  const rootObserver = new MutationObserver(() => {
    const state = rootState();
    if (
      state.rootPresent !== lastRootState.rootPresent ||
      state.rootNonempty !== lastRootState.rootNonempty
    ) {
      lastRootState = state;
      record({ kind: 'root', ...state });
    }
  });
  const root = document.getElementById('root');
  if (root) rootObserver.observe(root, { childList: true });

  const observe = (
    type: string,
    onEntry: (entry: PerformanceEntry) => void
  ) => {
    if (typeof PerformanceObserver !== 'function') return;
    if (PerformanceObserver.supportedEntryTypes?.includes(type) === false) {
      return;
    }
    const observer = new PerformanceObserver((list) => {
      if (!disposed) list.getEntries().forEach(onEntry);
    });
    try {
      observer.observe({ type, buffered: true });
      return observer;
    } catch {
      observer.disconnect();
    }
  };

  const paintObserver = observe('paint', ({ name, startTime }) => {
    if (name === 'first-paint') {
      paint.firstPaintMs ??= startTime;
    } else if (name === 'first-contentful-paint') {
      paint.firstContentfulPaintMs ??= startTime;
    } else {
      return;
    }
    record({ kind: 'paint', name }, startTime);
  });
  const longTaskObserver = observe('longtask', ({ duration, startTime }) => {
    longTasks.count++;
    longTasks.maxDurationMs = Math.max(longTasks.maxDurationMs, duration);
    record({ kind: 'long-task', durationMs: duration }, startTime);
  });
  longTasks.supported = longTaskObserver !== undefined;

  let delayTimer: number | undefined;
  const scheduleDelaySample = () => {
    window.clearTimeout(delayTimer);
    if (document.visibilityState !== 'visible') return;
    const expectedAt = now() + DELAY_SAMPLE_MS;
    delayTimer = window.setTimeout(() => {
      if (document.visibilityState !== 'visible') return;
      const at = now();
      const delay = Math.max(0, at - expectedAt);
      mainThreadDelay.samples++;
      mainThreadDelay.maxDurationMs = Math.max(
        mainThreadDelay.maxDurationMs,
        delay
      );
      if (delay >= MAIN_THREAD_DELAY_MS) {
        mainThreadDelay.count++;
        record({ kind: 'main-thread-delay', durationMs: delay }, at);
      }
      scheduleDelaySample();
    }, DELAY_SAMPLE_MS);
  };

  const onVisibilityChange = () => {
    record({ kind: 'visibility', state: document.visibilityState });
    scheduleDelaySample();
  };
  const onError = () => {
    errors.error++;
    record({ kind: 'error', source: 'error' });
  };
  const onUnhandledRejection = () => {
    errors.unhandledrejection++;
    record({ kind: 'error', source: 'unhandledrejection' });
  };
  const onPageHide = (event: PageTransitionEvent) => {
    if (!event.persisted) diagnostics.dispose();
  };
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('error', onError);
  window.addEventListener('unhandledrejection', onUnhandledRejection);
  window.addEventListener('pagehide', onPageHide);
  onVisibilityChange();

  const diagnostics: RenderDiagnostics = {
    enabled: true,
    mark(stage, at) {
      if (disposed) return;
      const sourceTime = at === undefined ? NaN : at - clock.timeOrigin;
      const atMs = Number.isFinite(sourceTime)
        ? Math.max(0, sourceTime)
        : now();
      if (!milestones.has(stage) && milestones.size < MILESTONE_LIMIT) {
        milestones.set(stage, atMs);
      }
      record({ kind: 'mark', stage }, atMs);
    },
    span(name, data) {
      if (disposed) return;
      const atMs = now();
      let totals = spans.get(name);
      if (!totals) {
        if (spans.size >= SPAN_LIMIT) return;
        totals = {
          count: 0,
          rows: 0,
          totalMs: 0,
          maxMs: 0,
          firstAtMs: atMs,
          lastAtMs: atMs,
        };
        spans.set(name, totals);
      }
      const durationMs = data?.durationMs ?? 0;
      totals.count++;
      totals.rows += data?.rows ?? 0;
      totals.totalMs += durationMs;
      totals.maxMs = Math.max(totals.maxMs, durationMs);
      totals.lastAtMs = atMs;
    },
    track(stage, promise) {
      if (disposed) return promise;
      const operation = { stage, startedAt: now() };
      inFlight.add(operation);
      const finish = (rejected: boolean) => {
        if (!inFlight.delete(operation)) return;
        const at = now();
        const durationMs = at - operation.startedAt;
        const slow = durationMs >= SLOW_COMPLETION_MS;
        if (slow) {
          slowCompletions.count++;
          slowCompletions.maxDurationMs = Math.max(
            slowCompletions.maxDurationMs,
            durationMs
          );
        }
        if (slow || rejected) {
          record({ kind: 'completion', stage, durationMs, rejected }, at);
        }
      };

      return promise.then(
        (value) => {
          finish(false);
          return value;
        },
        (reason: unknown) => {
          finish(true);
          throw reason;
        }
      );
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      window.clearTimeout(delayTimer);
      rootObserver.disconnect();
      paintObserver?.disconnect();
      longTaskObserver?.disconnect();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('error', onError);
      window.removeEventListener('unhandledrejection', onUnhandledRejection);
      window.removeEventListener('pagehide', onPageHide);
      inFlight.clear();
      spans.clear();
      delete window.__tsuzunowaDiagnostics;
      active = undefined;
    },
  };

  window.__tsuzunowaDiagnostics = {
    snapshot() {
      const elapsedMs = now();
      const stages = new Map<string, Pending>();
      let maxAgeMs = 0;
      for (const { stage, startedAt } of inFlight) {
        const pending = stages.get(stage) ?? { count: 0, maxAgeMs: 0 };
        const age = elapsedMs - startedAt;
        pending.count++;
        pending.maxAgeMs = Math.max(pending.maxAgeMs, age);
        stages.set(stage, pending);
        maxAgeMs = Math.max(maxAgeMs, age);
      }
      return {
        elapsedMs,
        ...rootState(),
        visibility: document.visibilityState,
        paint: { ...paint },
        longTasks: { ...longTasks },
        mainThreadDelay: { ...mainThreadDelay },
        errors: { ...errors },
        pending: {
          count: inFlight.size,
          maxAgeMs,
          stages: Array.from(stages, ([stage, pending]) => ({
            stage,
            ...pending,
          })),
        },
        slowCompletions: { ...slowCompletions },
        milestones: Array.from(milestones, ([stage, atMs]) => ({
          stage,
          atMs,
        })).sort((left, right) => left.atMs - right.atMs),
        spans: Array.from(spans, ([name, totals]) => ({
          name,
          ...totals,
        })).sort((left, right) => left.firstAtMs - right.firstAtMs),
        events: [...signals.slice(nextSignal), ...signals.slice(0, nextSignal)]
          .map((event) => ({ ...event }))
          .sort((left, right) => left.atMs - right.atMs),
      };
    },
  };
  active = diagnostics;
  return diagnostics;
};
