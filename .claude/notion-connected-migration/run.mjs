// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { createNotionReader, createPluginReader, notionId } from './source.mjs';
import { createBridge, hash, parseJson, planMigration, readJson, targetOf, transfer, withLock } from './transfer.mjs';

async function main() {
  const [action, configPath, ...flags] = process.argv.slice(2);
  assert(['plan-api', 'plan-plugin', 'apply', 'verify'].includes(action) && configPath &&
    (!flags.length || (action === 'apply' && flags.length === 1 && flags[0] === '--allow-differences')),
  'Usage: node run.mjs plan-api|plan-plugin|apply|verify config.json [--allow-differences]');
  const config = await readJson(configPath);
  const root = notionId(config.source);
  assert(root && typeof config.output === 'string' && isAbsolute(config.output),
    'Set a Notion page URL or ID and an absolute local output directory');
  const target = targetOf(config);
  const result = await withLock(config.output, async () => {
    const common = { output: config.output, root, target };
    if (action === 'plan-api') {
      return planMigration({ ...common, mode: 'api',
        readPage: createNotionReader(process.env.NOTION_MIGRATION_TOKEN) });
    }
    if (action === 'plan-plugin') {
      assert(typeof config.snapshot === 'string' && isAbsolute(config.snapshot),
        'Set the absolute path to a Notion plugin snapshot');
      const data = await readFile(config.snapshot, 'utf8');
      return planMigration({ ...common, mode: 'plugin', pluginHash: hash(data),
        readPage: createPluginReader(parseJson(data)) });
    }
    return transfer({ ...common, apply: action === 'apply', allowDifferences: flags.length === 1,
      bridge: createBridge(target, process.env.TSUZUNOWA_MIGRATION_BRIDGE_KEY) });
  });
  console.log(JSON.stringify(result));
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
