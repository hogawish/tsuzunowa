import { setTimeout as delay } from 'node:timers/promises';

type ReadResponse = {
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
};

/** Retry transient failures while reading, including a broken response body. */
export async function readNotion(
  request: () => Promise<ReadResponse>,
  description: string,
  spacingMs: number,
  /**
   * Statuses that are an answer about the thing asked for, not a fault in
   * the asking. They come back for the caller to read instead of throwing.
   */
  tolerate: readonly number[] = [403, 404]
): Promise<{ status: number; body?: unknown }> {
  for (let attempt = 0; ; attempt++) {
    if (spacingMs) await delay(spacingMs);
    let response: ReadResponse;
    try {
      response = await request();
      if (response.status >= 200 && response.status < 300) {
        return { status: response.status, body: await response.json() };
      }
    } catch (cause) {
      if (attempt >= 5)
        throw new Error('Notion read failed for ' + description, { cause });
      await delay(2 ** attempt * 1000);
      continue;
    }
    if (tolerate.includes(response.status))
      return { status: response.status };
    if (attempt >= 5 || (response.status !== 429 && response.status < 500))
      throw new Error(
        'Notion returned ' + response.status + ' for ' + description
      );
    if (response.status === 429) {
      const after = Number(response.headers.get('retry-after') ?? '1');
      await delay(
        Math.max(0, Math.min(Number.isFinite(after) ? after : 1, 60)) * 1000
      );
    } else {
      await delay(2 ** attempt * 1000);
    }
  }
}
