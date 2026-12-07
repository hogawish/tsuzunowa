// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import path from 'node:path';
import { unzipSync } from 'fflate';

const SOURCE_ORIGIN = 'http://notion-export.invalid';
const imageTypes = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif' };

export async function comparePages(browser, destination, options) {
  const { archive, sourcePath, output, targetUrl, expectDestImage } = options;
  assert(/\.html?$/i.test(sourcePath) && !sourcePath.includes('\\') &&
    !sourcePath.split('/').some((part) => !part || part === '.' || part === '..'),
    'Select a safe HTML path within the ZIP');
  let selectedBytes = 0;
  const files = unzipSync(archive, { filter(entry) {
    const extension = path.posix.extname(entry.name).toLowerCase();
    if (entry.name !== sourcePath && !imageTypes[extension] && extension !== '.css') return false;
    selectedBytes += entry.originalSize;
    assert(selectedBytes <= 32 * 1024 * 1024, 'Visual sample exceeds 32 MiB of HTML, CSS and images');
    return true;
  } });
  assert(Object.hasOwn(files, sourcePath), 'Selected HTML is absent or inside a nested ZIP');

  const preview = await browser.newContext({ viewport: { width: 820, height: 650 }, javaScriptEnabled: false });
  try {
    await preview.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      const name = decodeURIComponent(url.pathname.slice(1));
      if (url.origin !== SOURCE_ORIGIN || !Object.hasOwn(files, name)) {
        await route.abort();
        return;
      }
      const extension = path.posix.extname(name).toLowerCase();
      const contentType = name === sourcePath ? 'text/html; charset=utf-8' :
        imageTypes[extension] ?? 'text/css';
      await route.fulfill({
        contentType, status: 200, body: Buffer.from(files[name]),
        headers: { 'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'none'" },
      });
    });
    const source = await preview.newPage();
    await source.goto(SOURCE_ORIGIN + '/' + sourcePath.split('/').map(encodeURIComponent).join('/'));
    const before = await source.screenshot({ animations: 'disabled' });
    const sourceImages = await source.locator('img').evaluateAll(loadedImages);

    await destination.goto(targetUrl);
    const editor = destination.locator('.tiptap').first();
    await editor.waitFor();
    if (expectDestImage) {
      await destination.waitForFunction(() =>
        [...document.querySelectorAll('.tiptap img')].some((image) => image.complete && image.naturalWidth > 0));
    }
    const destImages = await editor.locator('img').evaluateAll(loadedImages);
    const box = await editor.boundingBox();
    const viewport = destination.viewportSize();
    const x = Math.max(0, Math.floor(box.x));
    const y = Math.max(0, Math.floor(box.y) - 88);
    const after = await destination.screenshot({
      animations: 'disabled',
      clip: { x, y, width: Math.min(820, Math.floor(box.width), viewport.width - x),
        height: Math.min(650, viewport.height - y) },
    });
    const contact = await preview.newPage();
    await contact.setViewportSize({ width: 900, height: 390 });
    await contact.setContent('<style>body{font:15px system-ui;margin:12px;display:grid;grid-template-columns:1fr 1fr;gap:12px}figure{margin:0}figcaption{margin:0 0 6px}img{display:block;width:100%;height:340px;object-fit:contain;object-position:top left;background:#f6f7f8}</style>' +
      '<figure><figcaption>Notion HTML export</figcaption><img src="data:image/png;base64,' + before.toString('base64') +
      '"></figure><figure><figcaption>Tsuzunowa saved page</figcaption><img src="data:image/png;base64,' + after.toString('base64') + '"></figure>');
    await contact.screenshot({ path: path.join(output, 'comparison.png') });
    const imagesMatch = sourceImages.total === sourceImages.loaded &&
      sourceImages.loaded === destImages.loaded && destImages.total === destImages.loaded;
    return { file: 'comparison.png', sourceImages, destinationImages: destImages, imagesMatch };
  } finally {
    await preview.close();
  }
}

function loadedImages(images) {
  return { total: images.length, loaded: images.filter((image) => image.complete && image.naturalWidth > 0).length };
}
