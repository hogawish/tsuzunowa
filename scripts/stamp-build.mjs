import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const target = new URL('../packages/core/src/types/build.ts', import.meta.url);

// Stamp only the isolated build context. Both image labels and this value
// are supplied by the same immutable release checkout.
export function buildSource(version = 'local', sha = 'local') {
  const exactSha = /^[a-f0-9]{40}$/.test(sha);
  const release =
    /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/.test(version);
  if (
    version === 'local'
      ? sha !== 'local' && !exactSha
      : !exactSha || (!release && version !== 'ci-' + sha)
  ) {
    throw new Error(
      'Build metadata requires a valid version and exact source commit.'
    );
  }
  return (
    'export const build = ' + JSON.stringify({ version, sha }, null, 2) + ';\n'
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(
    target,
    buildSource(
      process.env.TSUZUNOWA_BUILD_VERSION,
      process.env.TSUZUNOWA_BUILD_SHA
    )
  );
}
