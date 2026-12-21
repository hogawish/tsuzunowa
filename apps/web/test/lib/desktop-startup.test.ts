import { expect, it, vi } from 'vitest';

import { createDesktopStartup } from '../../../desktop/src/main/startup';

it('shares one initialization between renderers, including reloads after startup', async () => {
  const initialize = vi.fn(async () => 'success' as const);
  const app = { relaunch: vi.fn(), quit: vi.fn() };
  const startup = createDesktopStartup(initialize, app);
  const first = startup.init();
  expect(startup.init()).toBe(first);
  await expect(first).resolves.toBe('success');
  expect(startup.init()).toBe(first);
  expect(initialize).toHaveBeenCalledTimes(1);
  expect(app.quit).not.toHaveBeenCalled();
});

it('does not build a second service after failure and restarts only once', async () => {
  const initialize = vi.fn(async () => {
    throw new Error('startup failed');
  });
  const app = { relaunch: vi.fn(), quit: vi.fn() };
  const startup = createDesktopStartup(initialize, app);
  const first = startup.init();
  await expect(first).rejects.toThrow('startup failed');
  expect(startup.init()).toBe(first);
  startup.restart();
  startup.restart();
  expect(initialize).toHaveBeenCalledTimes(1);
  expect(app.relaunch).toHaveBeenCalledTimes(1);
  expect(app.quit).toHaveBeenCalledTimes(1);
  expect(app.relaunch.mock.invocationCallOrder[0]).toBeLessThan(
    app.quit.mock.invocationCallOrder[0]!
  );
});
