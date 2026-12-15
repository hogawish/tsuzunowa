import type { Options } from 'ky';

export const syncMetricsWorkerName = 'tsuzunowa-sync-metrics';

type HttpRoute =
  | 'presence'
  | 'socketSetup'
  | 'accountSync'
  | 'mutations'
  | 'browseList'
  | 'browseNode'
  | 'browseBody';
type Payload = { count: number; bytes: number };
type Exchange = { request: Payload; response: Payload };

const payload = (): Payload => ({ count: 0, bytes: 0 });
const exchange = (): Exchange => ({ request: payload(), response: payload() });

// Count UTF-8 bytes without allocating a second copy of the payload.
export function utf8ByteLength(data: string): number {
  let bytes = 0;
  for (const character of data) {
    const codePoint = character.codePointAt(0)!;
    bytes +=
      codePoint < 0x80
        ? 1
        : codePoint < 0x800
          ? 2
          : codePoint < 0x10000
            ? 3
            : 4;
  }
  return bytes;
}

function record(value: Payload, bytes: number) {
  value.count++;
  value.bytes += bytes;
}

export class SyncMetrics {
  private readonly websocket = {
    sent: payload(),
    received: payload(),
    syncSent: payload(),
    syncReceived: payload(),
  };
  private readonly http = {
    presence: exchange(),
    socketSetup: exchange(),
    accountSync: exchange(),
    mutations: exchange(),
    browseList: exchange(),
    browseNode: exchange(),
    browseBody: exchange(),
  };
  private readonly browseCache = {
    node: { hit: 0, miss: 0, error: 0 },
    body: { hit: 0, miss: 0, error: 0 },
  };
  private readonly startedAt = performance.now();

  public socket(direction: 'sent' | 'received', data: string, type: string) {
    const bytes = utf8ByteLength(data);
    record(this.websocket[direction], bytes);
    if (
      type === 'synchronizer.input' ||
      type === 'synchronizer.cancel' ||
      type === 'synchronizer.output'
    ) {
      record(
        direction === 'sent'
          ? this.websocket.syncSent
          : this.websocket.syncReceived,
        bytes
      );
    }
  }

  public httpOptions(route: HttpRoute): Options {
    const { request, response } = this.http[route];
    let requestBytes = 0;
    return {
      stringifyJson: (value) => {
        const json = JSON.stringify(value);
        requestBytes = utf8ByteLength(json);
        return json;
      },
      hooks: {
        beforeRequest: [() => record(request, requestBytes)],
      },
      parseJson: (json) => {
        record(response, utf8ByteLength(json));
        return JSON.parse(json);
      },
    };
  }

  public offlineRead(
    operation: 'node' | 'body',
    outcome: 'hit' | 'miss' | 'error'
  ) {
    this.browseCache[operation][outcome]++;
  }

  public snapshot() {
    const offline = (operation: 'node' | 'body') => {
      const value = this.browseCache[operation];
      const completed = value.hit + value.miss;
      return { ...value, hitRate: completed ? value.hit / completed : null };
    };
    return {
      elapsedMs: Math.round(performance.now() - this.startedAt),
      websocketJsonUtf8: structuredClone(this.websocket),
      httpJsonBodies: structuredClone(this.http),
      onDemandOfflineReads: { node: offline('node'), body: offline('body') },
    };
  }
}

export type SyncMetricsSnapshot = ReturnType<SyncMetrics['snapshot']>;
export let syncMetrics: SyncMetrics | undefined;

export function enableSyncMetrics() {
  syncMetrics ??= new SyncMetrics();
}
