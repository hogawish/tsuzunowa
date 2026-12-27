import { describe, expect, it, vi } from 'vitest';

import { buildPageExport } from '@colanode/ui/lib/page-export';

describe('portable page export', () => {
  it('preserves formatting, tables, nested blocks and checked items, excluding scripts, controls and content outside the page', async () => {
    document.body.innerHTML = `<aside>Private sibling</aside><section id="page" style="background-color:#fff;color:#222"><input aria-label="Page title" value="Duplicate title"><p data-id="one" style="background-color:rgb(12, 34, 56)">日本語 <strong>strong</strong></p><details><summary>Toggle</summary><p>Nested</p></details><table><tr><th>Name</th></tr><tr><td>Visible row</td></tr></table><input type="checkbox" checked><a href="javascript:alert(1)" onclick="alert(2)">Unsafe</a><button>Delete</button><script>alert(3)</script><div data-export-exclude>Saving…</div></section>`;
    const html = await buildPageExport(
      document.getElementById('page')!,
      '<Project>'
    );
    const result = new DOMParser().parseFromString(html, 'text/html');
    expect(result.title).toBe('<Project>');
    expect(result.querySelector('h1')?.textContent).toBe('<Project>');
    expect(result.querySelector('#block-one')?.getAttribute('style')).toContain(
      'rgb(12, 34, 56)'
    );
    expect(result.querySelector('details')?.open).toBe(true);
    expect(result.querySelector('td')?.textContent).toBe('Visible row');
    expect(result.body.textContent).toContain('☑');
    expect(result.querySelector('a[href]')).toBeNull();
    expect(result.querySelector('script,button,[onclick],input')).toBeNull();
    expect(result.body.textContent).not.toMatch(
      /Private sibling|Duplicate title|Delete|Saving/
    );
    expect(
      result.querySelector('meta[http-equiv]')?.getAttribute('content')
    ).toContain("default-src 'none'");
  });

  it('embeds already loaded blob images without exposing temporary URLs or fetching other files', async () => {
    const source = document.createElement('div');
    source.innerHTML =
      '<img src="blob:http://localhost/loaded-image" alt="Design"><a href="/private-file">Attachment link</a>';
    const fetch = vi.fn().mockResolvedValue({
      ok: true,
      blob: async () => new Blob(['png'], { type: 'image/png' }),
    });
    vi.stubGlobal('fetch', fetch);
    const html = await buildPageExport(source, 'Images');
    const result = new DOMParser().parseFromString(html, 'text/html');
    expect(result.querySelector('img')?.src).toMatch(
      /^data:image\/png;base64,/
    );
    expect(html).not.toContain('blob:');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith('blob:http://localhost/loaded-image', {
      credentials: 'same-origin',
      signal: expect.any(AbortSignal),
    });
    expect(result.querySelector('a')?.href).toContain('/private-file');
  });

  it('keeps where text and files that are no images stand', async () => {
    const source = document.createElement('section');
    source.innerHTML =
      '<p style="text-align:center" data-text-align="center">Middle</p>' +
      '<a data-export-attachment-id="a" data-export-image-align="right"><div>a.pdf</div></a>' +
      '<a data-export-attachment-id="b"><div>b.pdf</div></a>';
    document.body.appendChild(source);
    const html = await buildPageExport(source, 'Page');
    source.remove();
    const page = new DOMParser().parseFromString(html, 'text/html');
    expect(page.querySelector('p')!.style.textAlign).toBe('center');
    const box = (name: string) =>
      Array.from(page.querySelectorAll('div')).find(
        (div) => div.textContent === name
      )!.parentElement!.style;
    expect(box('a.pdf')).toMatchObject({
      display: 'block',
      width: 'fit-content',
      marginLeft: 'auto',
    });
    expect(box('b.pdf').width).toBe('');
  });

  it('reports a failed image instead of silently producing a partial export', async () => {
    const source = document.createElement('div');
    source.innerHTML = '<img src="blob:http://localhost/missing">';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }));
    await expect(buildPageExport(source, 'Missing')).rejects.toThrow(
      'Load the page images'
    );
  });

  it('loads offscreen referenced images once, at their body position, without following unused attachments', async () => {
    document.body.innerHTML =
      '<div data-export-image-id="unused">Unused image</div>';
    const source = document.createElement('div');
    source.innerHTML =
      '<p>Before</p><div data-export-image-id="photo" data-export-image-name="Original.png">Loading preview…</div><p>After</p><div data-export-image-id="photo"></div>';
    const resolveImage = vi
      .fn()
      .mockResolvedValue(new Blob(['original bytes'], { type: 'image/png' }));
    const result = new DOMParser().parseFromString(
      await buildPageExport(source, 'Photos', { resolveImage }),
      'text/html'
    );
    expect(resolveImage).toHaveBeenCalledExactlyOnceWith('photo');
    expect(result.querySelectorAll('img')).toHaveLength(2);
    expect(result.querySelector('img')?.src).toMatch(
      /^data:image\/png;base64,/
    );
    expect(result.querySelector('img')?.alt).toBe('Original.png');
    expect(
      result.querySelector('figure')?.previousElementSibling?.textContent
    ).toBe('Before');
    expect(
      result.querySelector('figure')?.nextElementSibling?.textContent
    ).toBe('After');
    expect(result.body.textContent).not.toMatch(/Loading preview|Unused image/);
  });

  it('waits for file metadata instead of losing a loading image block', async () => {
    const source = document.createElement('div');
    source.innerHTML = '<span data-export-file-loading></span>';
    const resolveImage = vi
      .fn()
      .mockResolvedValue(new Blob(['image'], { type: 'image/png' }));
    const result = buildPageExport(source, 'Loading', { resolveImage });
    expect(resolveImage).not.toHaveBeenCalled();
    source.innerHTML = '<div data-export-image-id="ready"></div>';
    expect(await result).toContain('data:image/png;base64,');
    expect(resolveImage).toHaveBeenCalledExactlyOnceWith('ready');
  });

  it('fails when the referenced original is denied, without exporting a placeholder', async () => {
    const source = document.createElement('div');
    source.innerHTML =
      '<div data-export-image-id="denied">Preview unavailable</div>';
    await expect(
      buildPageExport(source, 'Denied', {
        resolveImage: async () => {
          throw new Error('Access denied');
        },
      })
    ).rejects.toThrow('Access denied');
  });

  it('embeds a real PNG signature when the original download has no Content-Type', async () => {
    const source = document.createElement('div');
    source.innerHTML = '<div data-export-image-id="png"></div>';
    const png = new Blob([
      new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]),
    ]);
    const html = await buildPageExport(source, 'PNG', {
      resolveImage: async () => png,
    });
    expect(
      new DOMParser().parseFromString(html, 'text/html').querySelector('img')
        ?.src
    ).toMatch(/^data:image\/png;base64,/);
  });

  it('rejects untyped non-image responses instead of embedding an error page', async () => {
    const source = document.createElement('div');
    source.innerHTML = '<div data-export-image-id="not-image"></div>';
    await expect(
      buildPageExport(source, 'Invalid', {
        resolveImage: async () => new Blob(['<html>Not authorized</html>']),
      })
    ).rejects.toThrow('An image could not be exported');
  });
});
