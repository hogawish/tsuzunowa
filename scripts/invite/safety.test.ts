import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeApiOrigin, validateInvitedUserId } from './safety';

test('canonicalizes origins and allows HTTPS and loopback HTTP', () => {
  assert.equal(
    normalizeApiOrigin('https://EXAMPLE.test:443/'),
    'https://example.test'
  );
  for (const value of [
    'http://localhost:3000/',
    'http://127.0.0.1:3000/',
    'http://[::1]:3000/',
  ])
    assert.equal(normalizeApiOrigin(value), value.slice(0, -1));
});

test('nonloopback HTTP requires explicit opt-in and never relaxes other URL checks', () => {
  assert.throws(() => normalizeApiOrigin('http://intranet.example.test'));
  assert.throws(() => normalizeApiOrigin('http://127.example.test'));
  assert.equal(
    normalizeApiOrigin('http://127.example.test', true),
    'http://127.example.test'
  );
  assert.throws(() => normalizeApiOrigin('http://localhost.example.test'));
  assert.equal(
    normalizeApiOrigin('http://intranet.example.test/', true),
    'http://intranet.example.test'
  );
  for (const value of [
    'ftp://example.test',
    'https://u:p@example.test',
    'https://example.test/path',
    'https://example.test/path/..',
    'https://example.test/?q=x',
    'https://example.test/#x',
    'https://example.test?',
    'https://example.test#',
    ' https://example.test',
    'https://example.test\\path',
  ]) {
    for (const allow of [false, true])
      assert.throws(() => normalizeApiOrigin(value, allow));
  }
});

test('rejects empty, wrong-type, malformed and repeated user IDs across chunks', () => {
  const seen = new Set<string>();
  const first = '00000000000000000000000000us';
  validateInvitedUserId(first, seen);
  validateInvitedUserId('00000000000000000000000001us', seen);
  assert.throws(() => validateInvitedUserId(first, seen));
  for (const value of [
    '',
    null,
    1,
    'user',
    first + '/x',
    '00000000000000000000000000pg',
    'zzzzzzzzzzzzzzzzzzzzzzzzzzus',
  ])
    assert.throws(() => validateInvitedUserId(value, seen));
});
