import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { expect, it } from 'vitest';

// These two files have to agree, and nothing else catches it when they stop:
// a service worker that lets itself in reloads every open tab without asking,
// and a reload throws away whatever has been typed but not sent yet.
const read = (path: string) =>
  readFileSync(resolve(__dirname, '../..', path), 'utf8');

it('leaves the moment of the update to the reader', () => {
  expect(read('vite.config.js')).toContain("registerType: 'prompt'");
});

it('lets a waiting version in only when a tab asks for it', () => {
  const worker = read('src/workers/service.ts');
  expect(worker).toContain("event.data?.type === 'SKIP_WAITING'");
  expect(worker).not.toMatch(/install'[\s\S]*?skipWaiting/);
});
