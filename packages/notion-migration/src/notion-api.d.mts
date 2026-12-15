export type NotionApi = {
  // The API adapter intentionally leaves response validation to its callers.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  get<T = any>(
    path: string,
    options?: { query?: unknown; version?: string }
  ): Promise<T>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  paginate<T = any>(
    path: string,
    options?: {
      query?: boolean;
      params?: Record<string, unknown>;
      version?: string;
    }
  ): AsyncIterable<T>;
};
export function createNotionApi(
  token: string | undefined,
  options?: {
    request?: typeof fetch;
    delay?: (ms: number) => Promise<unknown>;
    beforeRequest?: () => Promise<void>;
  }
): NotionApi;
