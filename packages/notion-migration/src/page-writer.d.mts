import type { RateAdvice } from './notion-api.mjs';
export class NotionWriteError extends Error {
  constructor(status: number, uncertain: boolean);
  status: number;
  uncertain: boolean;
}
export function createNotionPageWriter(
  token: string,
  options?: {
    request?: typeof fetch;
    beforeRequest?: (path: string) => Promise<void>;
    onRateLimit?: (advice: RateAdvice, path: string) => Promise<void>;
  }
): { write(path: string, body: unknown): Promise<any> };
