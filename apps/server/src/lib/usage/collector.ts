const minuteMs = 60_000;
const maxScopes = 4096;
export const usageEnabled = () =>
  process.env.TSUZUNOWA_USAGE_ENABLED === 'true';

export type TrafficRow = {
  minute: number;
  workspaceId: string;
  spaceId: string;
  rx: number;
  tx: number;
};

// One hot map per process. A scope limit suppresses new detail keys only;
// the server total still includes that traffic.
export class TrafficCollector {
  private rows = new Map<string, TrafficRow>();
  private overflow = false;
  constructor(private readonly limit = maxScopes) {}

  record(
    direction: 'rx' | 'tx',
    bytes: number,
    workspaceId = '',
    spaceId = '',
    now = Date.now()
  ) {
    if (!Number.isSafeInteger(bytes) || bytes <= 0) return;
    const minute = Math.floor(now / minuteMs);
    const add = (workspaceId: string, spaceId: string) => {
      const key = minute + ':' + workspaceId + ':' + spaceId;
      let row = this.rows.get(key);
      if (!row) {
        if (workspaceId && this.rows.size >= this.limit) {
          this.overflow = true;
          return false;
        }
        row = { minute, workspaceId, spaceId, rx: 0, tx: 0 };
        this.rows.set(key, row);
      }
      row[direction] += bytes;
      return true;
    };
    add('', '');
    if (workspaceId && add(workspaceId, '') && spaceId)
      add(workspaceId, spaceId);
  }

  drain() {
    const rows = Array.from(this.rows.values());
    this.rows.clear();
    const overflow = this.overflow;
    this.overflow = false;
    return { rows, overflow };
  }
}

export const traffic = new TrafficCollector();
export function recordTraffic(
  direction: 'rx' | 'tx',
  bytes: number,
  workspaceId?: string,
  spaceId?: string
) {
  if (usageEnabled()) traffic.record(direction, bytes, workspaceId, spaceId);
}
