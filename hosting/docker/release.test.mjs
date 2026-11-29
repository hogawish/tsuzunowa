import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { validateReleaseTag, prepare } from './prepare-release.mjs';
import { blockingVulnerabilities } from './scan-gate.mjs';
import { existingImage, assertSameRelease } from './check-published.mjs';

test('release refs cannot inject shell, paths or mutable aliases', () => {
  for (const tag of [
    'main',
    'latest',
    '../main',
    'v1.2.3;echo x',
    'v1.2.3\nX=1',
    'v1.2.3+$(id)',
  ])
    assert.throws(() => validateReleaseTag(tag));
  assert.equal(validateReleaseTag('v0.2.0-alpha.3'), 'v0.2.0-alpha.3');
});
test('publication requires an exact release tag on main history', () => {
  assert.throws(() => prepare({ publish: true, repository: 'owner/repo' }));
  assert.throws(() =>
    prepare({
      tag: 'v0.2.0-alpha.3',
      repository: 'owner/repo',
      git: (args) => {
        if (args[0] === 'merge-base') throw Error('not on main');
        return 'a'.repeat(40);
      },
    })
  );
});
test('CI build can never silently enable publication', () => {
  const result = prepare({
    repository: 'Owner/Repo',
    git: (args) =>
      args[0] === 'show'
        ? '1234'
        : args[0] === 'merge-base'
          ? ''
          : 'a'.repeat(40),
  });
  assert.equal(result.publish, 'false');
  assert.equal(result.prefix, 'ghcr.io/owner/repo');
  assert.equal(result.version, `ci-${'a'.repeat(40)}`);
});
test('scan gates fixable high/critical findings and retains unresolved findings in the report', () => {
  const result = blockingVulnerabilities({
    Results: [
      {
        Target: 'runtime',
        Vulnerabilities: [
          {
            Severity: 'CRITICAL',
            FixedVersion: '2',
            VulnerabilityID: 'fixable',
          },
          { Severity: 'HIGH', VulnerabilityID: 'no-fix' },
          { Severity: 'MEDIUM', FixedVersion: '2', VulnerabilityID: 'medium' },
        ],
      },
    ],
  });
  assert.deepEqual(
    result.map((x) => x.id),
    ['fixable']
  );
});
test('published version tags cannot be reassigned to another source', () => {
  const expected = {
    commit: 'a'.repeat(40),
    version: 'v0.2.0-alpha.3',
    repository: 'owner/repo',
  };
  const labels = {
    'org.opencontainers.image.revision': expected.commit,
    'org.opencontainers.image.version': expected.version,
    'org.opencontainers.image.source': 'https://github.com/owner/repo',
  };
  assert.doesNotThrow(() => assertSameRelease(labels, expected));
  assert.throws(() =>
    assertSameRelease(
      { ...labels, 'org.opencontainers.image.revision': 'b'.repeat(40) },
      expected
    )
  );
});
test('only manifest 404 means unpublished; registry authentication errors fail closed', async () => {
  const args = {
    image: 'ghcr.io/owner/repo-server',
    version: 'v0.2.0-alpha.3',
    commit: 'a'.repeat(40),
    repository: 'owner/repo',
    actor: 'synthetic',
    token: 'synthetic',
  };
  let requests = 0;
  const absent = await existingImage({
    ...args,
    fetcher: async () =>
      ++requests === 1
        ? Response.json({ token: 'registry-test' })
        : new Response('', { status: 404 }),
  });
  assert.deepEqual(absent, { exists: false });
  await assert.rejects(
    existingImage({
      ...args,
      fetcher: async () => new Response('', { status: 401 }),
    }),
    /authorization/
  );
});
test('rerun validates existing source and blob digest without forwarding credentials to blob CDN', async () => {
  const commit = 'a'.repeat(40),
    version = 'v0.2.0-alpha.3',
    repository = 'owner/repo';
  const body = JSON.stringify({
    config: {
      Labels: {
        'org.opencontainers.image.revision': commit,
        'org.opencontainers.image.version': version,
        'org.opencontainers.image.source': 'https://github.com/owner/repo',
      },
    },
  });
  const configDigest =
    'sha256:' + createHash('sha256').update(body).digest('hex');
  const digest = 'sha256:' + 'd'.repeat(64);
  const calls = [];
  const result = await existingImage({
    image: 'ghcr.io/owner/repo-server',
    version,
    commit,
    repository,
    actor: 'synthetic',
    token: 'synthetic',
    fetcher: async (url, options) => {
      calls.push({ url: String(url), options });
      if (calls.length === 1) return Response.json({ token: 'registry-test' });
      if (calls.length === 2)
        return Response.json(
          { config: { digest: configDigest } },
          { headers: { 'docker-content-digest': digest } }
        );
      if (calls.length === 3)
        return new Response('', {
          status: 307,
          headers: {
            location:
              'https://pkg-containers.githubusercontent.com/synthetic-blob',
          },
        });
      return new Response(body);
    },
  });
  assert.deepEqual(result, { exists: true, digest });
  assert.equal(calls[3].options.headers, undefined);
  assert.equal(calls[3].options.redirect, 'error');
});
