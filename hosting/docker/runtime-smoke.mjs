import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import sharp from 'sharp';

assert.notEqual(process.getuid(), 0, 'API must run as non-root');
const marker = '/app/data/container-release-smoke.txt';
await fs.writeFile(marker, 'Tsuzunowa storage write smoke\n');
assert.equal(
  await fs.readFile(marker, 'utf8'),
  'Tsuzunowa storage write smoke\n'
);
await fs.unlink(marker);
const image = await sharp({
  create: { width: 64, height: 64, channels: 3, background: '#0a4167' },
})
  .png()
  .toBuffer();
const resized = await sharp(image).resize(32).jpeg().toBuffer();
assert.equal((await sharp(resized).metadata()).width, 32);
const response = await fetch('http://127.0.0.1:3000/config');
assert.equal(response.status, 200);
const metadata = await response.json();
if (process.env.EXPECTED_BUILD_VERSION) {
  assert.equal(metadata.version, process.env.EXPECTED_BUILD_VERSION);
  assert.equal(metadata.sha, process.env.EXPECTED_BUILD_SHA);
}
console.log(
  JSON.stringify({
    nonRoot: true,
    storageWritable: true,
    sharpRuntime: true,
    config: 200,
  })
);
