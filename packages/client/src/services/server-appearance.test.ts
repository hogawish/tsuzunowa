import { expect, it, vi } from 'vitest';

import type { ServerConfig } from '@colanode/core';

import type { AppService } from './app-service';
import { ServerService } from './server-service';

vi.mock('@colanode/client/lib', () => ({ isFeatureSupported: () => true }));

it('keeps the last default offline, ignores late polls and resets on a legacy config', async () => {
  const write = {
    updateTable: vi.fn().mockReturnThis(),
    returningAll: vi.fn().mockReturnThis(),
    set: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    executeTakeFirst: vi.fn(),
  };
  const config: ServerConfig = {
    name: 'Test',
    avatar: '',
    version: 'local',
    sha: 'test',
  };
  const server = new ServerService(
    { database: write } as unknown as AppService,
    {
      domain: 'example.invalid',
      name: config.name,
      avatar: '',
      attributes: '{}',
      version: 'local',
      created_at: new Date().toISOString(),
      synced_at: null,
    }
  );
  const late = Promise.withResolvers<ServerConfig>();
  const appearance = { theme: 'tsuzunowa', version: 1 } as const;
  const notice = {
    message: 'Closed at 22:00',
    tone: 'info',
    version: 1,
  } as const;
  const fetch = vi
    .spyOn(ServerService, 'fetchServerConfig')
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce({ ...config, appearance, notice })
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(config);
  try {
    const poll = server.sync();
    await server.sync();
    late.resolve({
      ...config,
      appearance: { theme: 'classic', version: 0 },
      notice: { message: '', tone: 'info', version: 0 },
    });
    await poll;
    expect(server.server.attributes).toMatchObject({ appearance, notice });
    expect(await server.sync()).toBe(false);
    expect(server.server.attributes).toMatchObject({ appearance, notice });
    await server.sync();
    expect(server.server.attributes.appearance).toBeUndefined();
    expect(server.server.attributes.notice).toBeUndefined();
  } finally {
    fetch.mockRestore();
  }
});
