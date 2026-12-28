import '@testing-library/jest-dom/vitest';
import { cleanup, configure } from '@testing-library/react';
import { afterEach, vi } from 'vitest';

// How long `waitFor` and `findBy` keep trying. One second is too short for a
// debounced search and a redraw on a busy runner.
configure({ asyncUtilTimeout: 5_000 });

// Tests may leave fake timers on.
const setRealTimeout = globalThis.setTimeout;

// Clean up after each test
afterEach(async () => {
  cleanup();
  // An editor is destroyed by a 1 ms timer that starts when it is unmounted.
  // After the last test that timer could run when jsdom is already gone. Timers
  // of the same length run in order, so this one runs after it.
  await new Promise((done) => setRealTimeout(done, 1));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Mock window.matchMedia (commonly used by UI components)
Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: vi.fn().mockImplementation((query) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })),
});

// Mock IntersectionObserver
global.IntersectionObserver = class IntersectionObserver {
  constructor() {}
  disconnect() {}
  observe() {}
  takeRecords() {
    return [];
  }
  unobserve() {}
} as any;

// Mock ResizeObserver
global.ResizeObserver = class ResizeObserver {
  constructor() {}
  disconnect() {}
  observe() {}
  unobserve() {}
} as any;
