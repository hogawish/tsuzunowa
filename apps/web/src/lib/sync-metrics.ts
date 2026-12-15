import type { SyncMetricsSnapshot } from '@colanode/client/lib/sync-metrics';
import type { DocumentReadOutcome, NodeVisit } from '@colanode/ui/window';

const STORAGE_KEY = 'tsuzunowa:sync-metrics';
const VISIT_LIMIT = 512;

class Visits {
  private readonly counts = new Map<string, number>();
  private total = 0;
  private untracked = 0;

  public record(userId: string, id: string) {
    this.total++;
    const key = JSON.stringify([userId, id]);
    const existing = this.counts.get(key);
    if (existing === undefined && this.counts.size >= VISIT_LIMIT) {
      this.untracked++;
      return;
    }
    this.counts.set(key, (existing ?? 0) + 1);
  }

  public snapshot() {
    let repeatVisits = 0;
    let visitedOnce = 0;
    let visitedTwoToFive = 0;
    let visitedSixOrMore = 0;
    for (const count of this.counts.values()) {
      repeatVisits += count - 1;
      if (count === 1) visitedOnce++;
      else if (count <= 5) visitedTwoToFive++;
      else visitedSixOrMore++;
    }
    return {
      visits: this.total,
      trackedDistinct: this.counts.size,
      visitsOutsideTrackingLimit: this.untracked,
      repeatVisits,
      visitedOnce,
      visitedTwoToFive,
      visitedSixOrMore,
    };
  }
}

export type WorkerSnapshot = {
  owner: boolean;
  activeSyncRoots: number | null;
  metrics: SyncMetricsSnapshot;
} | null;

type LocalSnapshot = {
  tab: ReturnType<SyncViewMetrics['snapshot']>;
  worker: WorkerSnapshot;
};

declare global {
  interface Window {
    __tsuzunowaSyncMetrics?: { snapshot(): Promise<LocalSnapshot> };
  }
}

export class SyncViewMetrics {
  private readonly fullPages = new Visits();
  private readonly fullRoots = new Visits();
  private readonly browsePages = new Visits();
  private readonly fullReads = {
    hit: 0,
    noLocalEvidence: 0,
    miss: 0,
    pending: 0,
    error: 0,
  };
  private readonly startedAt = performance.now();

  public visit = ({ userId, pageId, rootId }: NodeVisit) => {
    if (rootId) {
      this.fullRoots.record(userId, rootId);
      if (pageId) this.fullPages.record(userId, pageId);
    } else if (pageId) {
      this.browsePages.record(userId, pageId);
    }
  };

  public documentRead = (outcome: DocumentReadOutcome) => {
    this.fullReads[outcome]++;
  };

  public snapshot() {
    const { hit, miss, pending } = this.fullReads;
    const reads = hit + miss + pending;
    return {
      elapsedMs: Math.round(performance.now() - this.startedAt),
      fullSync: {
        pageVisits: this.fullPages.snapshot(),
        rootVisits: this.fullRoots.snapshot(),
        firstDocumentReads: {
          ...this.fullReads,
          immediateHitRate: reads ? hit / reads : null,
        },
      },
      onDemand: { pageVisits: this.browsePages.snapshot() },
    };
  }
}

export function installSyncMetrics(readWorker: () => Promise<WorkerSnapshot>) {
  try {
    if (window.localStorage.getItem(STORAGE_KEY) !== '1') return;
  } catch {
    return;
  }

  const view = new SyncViewMetrics();
  window.__tsuzunowaSyncMetrics = {
    async snapshot() {
      const worker = await readWorker().catch(() => null);
      return { tab: view.snapshot(), worker };
    },
  };
  return view;
}
