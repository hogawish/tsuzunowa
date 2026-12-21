import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WebFileSystem } from '@colanode/web/services/file-system';
import { WebPathService } from '@colanode/web/services/path-service';

import { MockFileSystemDirectoryHandle } from '../helpers/mock-opfs';

vi.mock('workbox-precaching', () => ({
  precacheAndRoute: vi.fn(),
}));

vi.mock('workbox-routing', () => ({
  registerRoute: vi.fn(),
}));

vi.mock('workbox-strategies', () => ({
  NetworkFirst: class {},
  StaleWhileRevalidate: class {},
}));

describe('Service Worker', () => {
  let clients: { id: string; type: string; url: string }[];
  let mockRoot: MockFileSystemDirectoryHandle;
  let path: WebPathService;
  let fs: WebFileSystem;
  let mockFetch: ReturnType<typeof vi.fn>;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
  let installHandler: ((event: ExtendableEvent) => void) | null = null;
  let messageHandler: ((event: ExtendableMessageEvent) => void) | null = null;

  const importWorker = async () => {
    vi.resetModules();
    return import('@colanode/web/workers/service');
  };

  beforeEach(async () => {
    clients = [
      { id: 'a', type: 'window', url: 'https://example.com/a' },
      { id: 'b', type: 'window', url: 'https://example.com/b' },
    ];
    installHandler = null;
    messageHandler = null;
    mockRoot = new MockFileSystemDirectoryHandle('root');
    const mockGetDirectory = vi.fn().mockResolvedValue(mockRoot);
    vi.stubGlobal('navigator', {
      storage: {
        getDirectory: mockGetDirectory,
      },
    });

    path = new WebPathService();
    fs = new WebFileSystem();

    mockFetch = vi.fn();
    vi.stubGlobal('fetch', mockFetch);

    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    vi.stubGlobal('self', {
      __WB_DISABLE_DEV_LOGS: false,
      __WB_MANIFEST: [],
      location: { origin: 'https://example.com' },
      addEventListener: vi.fn((type, handler) => {
        if (type === 'install') {
          installHandler = handler as (event: ExtendableEvent) => void;
        }
        if (type === 'message') {
          messageHandler = handler as (event: ExtendableMessageEvent) => void;
        }
      }),
      skipWaiting: vi.fn().mockResolvedValue(undefined),
      registration: { scope: 'https://example.com/' },
      clients: { matchAll: vi.fn(async () => clients) },
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
    consoleErrorSpy.mockRestore();
  });

  it('downloads emojis database and writes to filesystem', async () => {
    const mockEmojiData = new Uint8Array([1, 2, 3, 4]);
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      arrayBuffer: vi.fn().mockResolvedValue(mockEmojiData.buffer),
    });

    const service = await importWorker();
    await service.downloadEmojis();

    expect(mockFetch).toHaveBeenCalledWith('/assets/emojis.db');
    const exists = await fs.exists(path.emojisDatabase);
    expect(exists).toBe(true);
    const content = await fs.readFile(path.emojisDatabase);
    expect(content).toEqual(mockEmojiData);
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it('logs an error when emoji download fails', async () => {
    mockFetch.mockRejectedValueOnce(new Error('Network error'));

    const service = await importWorker();
    await service.downloadEmojis();

    expect(consoleErrorSpy).toHaveBeenCalledWith(
      'Failed to download emojis:',
      expect.any(Error)
    );
    const exists = await fs.exists(path.emojisDatabase);
    expect(exists).toBe(false);
  });

  it('downloads both databases in parallel', async () => {
    const mockEmojiData = new Uint8Array([1, 2, 3]);
    const mockIconData = new Uint8Array([4, 5, 6]);

    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        arrayBuffer: vi.fn().mockResolvedValue(mockEmojiData.buffer),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        arrayBuffer: vi.fn().mockResolvedValue(mockIconData.buffer),
      });

    const service = await importWorker();
    await service.downloadDbs();

    expect(mockFetch).toHaveBeenCalledTimes(2);
    const emojisExist = await fs.exists(path.emojisDatabase);
    const iconsExist = await fs.exists(path.iconsDatabase);
    expect(emojisExist).toBe(true);
    expect(iconsExist).toBe(true);
  });

  it('downloads the databases on install without letting itself in', async () => {
    const mockEmojiData = new Uint8Array([1, 2, 3]);
    const mockIconData = new Uint8Array([4, 5, 6]);

    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        arrayBuffer: vi.fn().mockResolvedValue(mockEmojiData.buffer),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        arrayBuffer: vi.fn().mockResolvedValue(mockIconData.buffer),
      });

    await importWorker();

    expect(installHandler).toBeTruthy();

    const waitUntil = vi.fn((promise: Promise<unknown>) => promise);
    const event = {
      waitUntil,
    } as unknown as ExtendableEvent;

    installHandler?.(event);

    expect(waitUntil).toHaveBeenCalledTimes(1);
    const waitPromise = waitUntil.mock.calls[0]?.[0] as Promise<unknown>;
    await waitPromise;

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch).toHaveBeenCalledWith('/assets/emojis.db');
    expect(mockFetch).toHaveBeenCalledWith('/assets/icons.db');
    const worker = globalThis.self as unknown as {
      skipWaiting: ReturnType<typeof vi.fn>;
    };
    // Letting itself in here would reload every open tab without asking.
    expect(worker.skipWaiting).not.toHaveBeenCalled();
    const emojisExist = await fs.exists(path.emojisDatabase);
    const iconsExist = await fs.exists(path.iconsDatabase);
    expect(emojisExist).toBe(true);
    expect(iconsExist).toBe(true);
  });

  const message = async (type: string, clientId: string) => {
    const waitUntil = vi.fn();
    messageHandler?.({
      data: { type },
      source: { id: clientId, type: 'window' },
      waitUntil,
    } as unknown as ExtendableMessageEvent);
    await waitUntil.mock.calls[0]?.[0];
  };

  it('waits for every open tab to approve instead of activating on one approval', async () => {
    await importWorker();
    await message('SKIP_WAITING', 'a');
    expect(self.skipWaiting).not.toHaveBeenCalled();
    await message('CANCEL_UPDATE', 'a');
    await message('SKIP_WAITING', 'b');
    expect(self.skipWaiting).not.toHaveBeenCalled();
    await message('SKIP_WAITING', 'a');
    expect(self.skipWaiting).toHaveBeenCalledTimes(1);
    await message('SKIP_WAITING', 'b');
    expect(self.skipWaiting).toHaveBeenCalledTimes(1);
  });

  it('allows an approved tab to proceed once other tabs have closed', async () => {
    await importWorker();
    await message('SKIP_WAITING', 'a');
    expect(self.skipWaiting).not.toHaveBeenCalled();
    clients = clients.filter((client) => client.id === 'a');
    await message('SKIP_WAITING', 'a');
    expect(self.skipWaiting).toHaveBeenCalledTimes(1);
  });

  it('ignores a message that does not ask for the new version', async () => {
    await importWorker();
    messageHandler?.({
      data: { type: 'SOMETHING_ELSE' },
    } as unknown as ExtendableMessageEvent);
    messageHandler?.({} as unknown as ExtendableMessageEvent);
    const worker = globalThis.self as unknown as {
      skipWaiting: ReturnType<typeof vi.fn>;
    };
    expect(worker.skipWaiting).not.toHaveBeenCalled();
  });
});
