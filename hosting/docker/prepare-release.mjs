import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function validateReleaseTag(tag) {
  if (!/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/.test(tag))
    throw Error('Use an exact vX.Y.Z or vX.Y.Z-prerelease tag.');
  return tag;
}

export function prepare({
  tag = '',
  publish = false,
  repository,
  git = (args) => execFileSync('git', args, { encoding: 'utf8' }).trim(),
}) {
  if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repository))
    throw Error('Invalid repository.');
  if (publish && !tag) throw Error('Publishing requires a release tag.');
  if (tag) validateReleaseTag(tag);
  const commit = git(['rev-parse', tag ? `refs/tags/${tag}^{commit}` : 'HEAD']);
  if (!/^[a-f0-9]{40}$/.test(commit)) throw Error('Expected an exact commit.');
  git(['merge-base', '--is-ancestor', commit, 'origin/main']);
  return {
    commit,
    version: tag || `ci-${commit}`,
    prefix: `ghcr.io/${repository.toLowerCase()}`,
    epoch: git(['show', '-s', '--format=%ct', commit]),
    publish: String(publish),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = prepare({
    tag: process.env.RELEASE_TAG,
    publish: process.env.PUBLISH_IMAGES === 'true',
    repository: process.env.GITHUB_REPOSITORY,
  });
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    Object.entries(result)
      .map(([key, value]) => `${key}=${value}\n`)
      .join('')
  );
  console.log(JSON.stringify(result));
}
