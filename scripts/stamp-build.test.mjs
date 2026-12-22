import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { buildSource } from './stamp-build.mjs';

const sha = '1234567890abcdef1234567890abcdef12345678';

test('embeds the exact release version and source SHA', () => {
  assert.match(
    buildSource('v0.3.0-alpha.9', sha),
    /"version": "v0.3.0-alpha.9"/
  );
  assert.ok(buildSource('v0.3.0-alpha.9', sha).includes(sha));
});
test('allows explicit CI and unstamped development builds', () => {
  assert.ok(buildSource('ci-' + sha, sha).includes('ci-' + sha));
  assert.match(buildSource(), /"sha": "local"/);
  assert.ok(buildSource('local', sha).includes(sha));
});
test('rejects inconsistent and invalid metadata before writing', () => {
  assert.throws(() => buildSource('v0.3.0', 'local'));
  assert.throws(() => buildSource('ci-' + 'a'.repeat(40), sha));
  assert.throws(() => buildSource('v0.3.0";', sha));
  assert.throws(() => buildSource('local', '1234'));
});

test('forwards both build arguments to every Compose source build', () => {
  const compose = readFileSync(
    new URL('../hosting/docker/fork-preview.yaml', import.meta.url),
    'utf8'
  );
  const builds = compose.match(/^\s{4}build:$/gm) ?? [];
  assert.ok(builds.length > 0);
  for (const name of ['TSUZUNOWA_BUILD_VERSION', 'TSUZUNOWA_BUILD_SHA']) {
    const forwarded = compose.match(
      new RegExp(`^\\s{8}${name}: \\$\\{${name}:-local\\}$`, 'gm')
    );
    assert.equal(forwarded?.length, builds.length);
  }
});
