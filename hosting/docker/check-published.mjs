import { appendFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { validateReleaseTag } from './prepare-release.mjs';

const accepts =
  'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json';

export function assertSameRelease(labels, { commit, version, repository }) {
  if (
    labels?.['org.opencontainers.image.revision'] !== commit ||
    labels?.['org.opencontainers.image.version'] !== version ||
    labels?.['org.opencontainers.image.source'] !==
      `https://github.com/${repository}`
  )
    throw Error(
      'An existing version tag belongs to different source; refusing to overwrite it.'
    );
}

export async function existingImage({
  image,
  version,
  commit,
  repository,
  actor,
  token,
  fetcher = fetch,
}) {
  const name = image.replace(/^ghcr\.io\//, '');
  const auth = await fetcher(
    `https://ghcr.io/token?service=ghcr.io&scope=${encodeURIComponent(`repository:${name}:pull`)}`,
    {
      headers: {
        Authorization: `Basic ${Buffer.from(`${actor}:${token}`).toString('base64')}`,
      },
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
    }
  );
  if (!auth.ok)
    throw Error(
      `Registry authorization failed (${auth.status}); no version tags changed.`
    );
  const credentials = await auth.json();
  const headers = {
    Authorization: `Bearer ${credentials.token || credentials.access_token}`,
    Accept: accepts,
  };
  const get = (suffix) =>
    fetcher(`https://ghcr.io/v2/${name}/${suffix}`, {
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
    });
  let manifest = await get(`manifests/${version}`);
  if (manifest.status === 404) return { exists: false };
  if (!manifest.ok)
    throw Error(
      `Registry manifest check failed (${manifest.status}); no version tags changed.`
    );
  const digest = manifest.headers.get('docker-content-digest');
  let data = await manifest.json();
  if (data.manifests) {
    const platform = data.manifests.find(
      (x) => x.platform?.os === 'linux' && x.platform?.architecture === 'amd64'
    );
    if (!platform)
      throw Error('Existing release has no expected linux/amd64 image.');
    manifest = await get(`manifests/${platform.digest}`);
    if (!manifest.ok)
      throw Error(`Platform manifest unavailable (${manifest.status}).`);
    data = await manifest.json();
  }
  if (!/^sha256:[a-f0-9]{64}$/.test(data.config?.digest || ''))
    throw Error('Invalid image config digest.');
  let config = await fetcher(
    `https://ghcr.io/v2/${name}/blobs/${data.config.digest}`,
    { headers, redirect: 'manual', signal: AbortSignal.timeout(30000) }
  );
  if ([301, 302, 307, 308].includes(config.status)) {
    const location = new URL(config.headers.get('location'));
    if (
      location.protocol !== 'https:' ||
      location.username ||
      location.password ||
      !location.hostname.endsWith('.githubusercontent.com')
    )
      throw Error('Untrusted registry blob redirect.');
    config = await fetcher(location, {
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
    });
  }
  if (!config.ok) throw Error(`Image config unavailable (${config.status}).`);
  const bytes = await config.text();
  if (
    `sha256:${createHash('sha256').update(bytes).digest('hex')}` !==
    data.config.digest
  )
    throw Error('Image config digest mismatch.');
  assertSameRelease(JSON.parse(bytes).config?.Labels, {
    commit,
    version,
    repository,
  });
  if (!/^sha256:[a-f0-9]{64}$/.test(digest || ''))
    throw Error('Registry digest missing.');
  return { exists: true, digest };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const version = validateReleaseTag(process.env.IMAGE_VERSION);
  if (
    process.env.IMAGE_PREFIX !==
    `ghcr.io/${process.env.GITHUB_REPOSITORY.toLowerCase()}`
  )
    throw Error('Registry namespace mismatch.');
  const output = [];
  for (const component of ['server', 'web']) {
    const result = await existingImage({
      image: `${process.env.IMAGE_PREFIX}-${component}`,
      version,
      commit: process.env.SOURCE_COMMIT,
      repository: process.env.GITHUB_REPOSITORY,
      actor: process.env.GITHUB_ACTOR,
      token: process.env.GH_TOKEN,
    });
    output.push(`${component}_exists=${result.exists}\n`);
    if (result.digest) output.push(`${component}_digest=${result.digest}\n`);
    console.log(JSON.stringify({ component, ...result }));
  }
  appendFileSync(process.env.GITHUB_OUTPUT, output.join(''));
}
