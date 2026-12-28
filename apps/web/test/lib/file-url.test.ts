import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFileUrl, createSvgUrl } from '@colanode/client/lib/file-url';

const created = vi.fn((_file: Blob) => 'blob:file');
const native = URL.createObjectURL;
beforeEach(() => {
  URL.createObjectURL = created;
});
afterEach(() => {
  URL.createObjectURL = native;
  created.mockClear();
});

const svg = '<svg xmlns="http://www.w3.org/2000/svg"><text>図</text></svg>';
const read = async (url: string) => {
  const [head, body] = url.split(/,(.*)/s);
  return head!.endsWith(';base64')
    ? new TextDecoder().decode(
        Uint8Array.from(atob(body!), (c) => c.charCodeAt(0))
      )
    : decodeURIComponent(body!);
};

describe('the URL of a file', () => {
  it.each(['image/png', 'image/jpeg', 'video/mp4', 'audio/mpeg'])(
    'keeps the type of %s',
    async (type) => {
      expect(await createFileUrl(new Blob(['a'], { type }))).toBe('blob:file');
      expect(created.mock.calls[0]![0].type).toBe(type);
    }
  );

  it.each([
    'text/html',
    'text/html; charset=utf-8',
    'application/xhtml+xml',
    'image/x+xml',
    'text/xml',
    'application/pdf',
    '',
  ])('makes %j plain data to save', async (type) => {
    await createFileUrl(new Blob(['content'], { type }));
    const file = created.mock.calls[0]![0];
    expect(file.type).toBe('application/octet-stream');
    expect(file.size).toBe(7);
  });

  it.each(['image/svg+xml', 'image/svg+xml;charset=utf-8'])(
    'keeps a picture of type %s apart from the site',
    async (type) => {
      const url = await createFileUrl(new Blob([svg], { type }));
      expect(url).toMatch(/^data:image\/svg\+xml[;,]/);
      expect(await read(url)).toBe(svg);
      expect(created).not.toHaveBeenCalled();
    }
  );

  it('takes the type of the file over the type of the response', async () => {
    const response = () =>
      new Blob([svg], { type: 'application/octet-stream' });
    expect(await createFileUrl(response(), 'image/svg+xml')).toMatch(
      /^data:image\/svg\+xml[;,]/
    );
    expect(created).not.toHaveBeenCalled();

    await createFileUrl(response(), 'video/x-ms-wmv');
    expect(created.mock.calls[0]![0].type).toBe('video/x-ms-wmv');
    await createFileUrl(new Blob([svg], { type: 'image/png' }), 'text/html');
    expect(created.mock.calls[1]![0].type).toBe('application/octet-stream');
  });

  it.each([0, 1, 2, 3, 24_577, 786_431, 786_432, 786_433, 5_000_000])(
    'keeps every byte of a picture of %i bytes',
    async (size) => {
      const bytes = Uint8Array.from({ length: size }, (_, i) => (i * 7) % 256);
      const url = await createFileUrl(
        new Blob([bytes], { type: 'image/svg+xml' })
      );
      const body = url.slice('data:image/svg+xml;base64,'.length);
      expect(Buffer.from(body, 'base64').equals(bytes)).toBe(true);
      expect(body).toBe(Buffer.from(bytes).toString('base64'));
    }
  );

  it('does the same for a drawn diagram', async () => {
    expect(await read(createSvgUrl(svg))).toBe(svg);
    expect(await read(createSvgUrl('a\uD800b'))).toBe('a\uFFFDb');
  });
});
