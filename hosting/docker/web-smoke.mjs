import assert from 'node:assert/strict';
const base = process.env.WEB_SMOKE_URL || 'http://127.0.0.1:19400';
for (const route of ['/', '/workspace/page']) {
  const response = await fetch(base + route);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /<title>Tsuzunowa<\/title>/);
  assert.match(response.headers.get('cache-control'), /no-store/);
  assert.match(
    response.headers.get('content-security-policy'),
    /^script-src 'self' /
  );
}
const icon = await fetch(base + '/assets/tsuzunowa-logo-192.png');
assert.equal(icon.status, 200);
assert.match(icon.headers.get('content-type'), /image\/png/);
for (const [file, content] of [
  ['license.txt', /Apache License/],
  ['third-party-notices.txt', /Twemoji/],
  ['third-party-licenses.txt', /^react \d/m],
]) {
  const response = await fetch(`${base}/${file}`);
  assert.equal(response.status, 200);
  assert.match(
    response.headers.get('content-type'),
    /text\/plain; charset=utf-8/
  );
  assert.match(await response.text(), content);
}
const worker = await fetch(base + '/service.js');
assert.equal(worker.status, 200);
assert.match(worker.headers.get('content-type'), /javascript/);
assert.equal(worker.headers.get('cache-control'), 'no-cache');
const page = await fetch(base + '/index.html', { redirect: 'manual' });
assert.equal(page.status, 200);
const [bundle] = (await page.text()).match(/\/assets\/[^"]+\.js/);
const script = await fetch(base + bundle);
assert.equal(script.status, 200);
assert.match(script.headers.get('content-encoding'), /zstd|gzip/);
for (const file of ['/assets/not-a-real-bundle.js', '/not-a-real-file.txt']) {
  const missing = await fetch(base + file);
  assert.equal(missing.status, 404);
  assert.doesNotMatch(await missing.text(), /<title>/);
}
console.log(
  JSON.stringify({ root: 200, deepLink: 200, icon: 200, missingAsset: 404 })
);
