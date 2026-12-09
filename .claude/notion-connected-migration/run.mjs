// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { isAbsolute } from 'node:path';
import { createNotionReader, createPluginReader, notionId } from './source.mjs';
import { checkDestination, createBridge, migrationStatus, planMigration, pluginCapture, readJson, targetOf,
  transfer, withLock } from './transfer.mjs';

async function main() {
  const [action, configPath, ...flags] = process.argv.slice(2);
  assert(['status', 'check-target', 'plan-api', 'plan-plugin', 'apply', 'verify'].includes(action) && configPath &&
    (!flags.length || (action === 'apply' && flags.length === 1 && flags[0] === '--allow-differences')),
  'Usage: node run.mjs status|check-target|plan-api|plan-plugin|apply|verify config.json [--allow-differences]');
  const config = await readJson(configPath);
  const root = notionId(config.source);
  assert(root && typeof config.output === 'string' && isAbsolute(config.output),
    'Set a Notion page URL or ID and an absolute local output directory');
  const target = targetOf(config);
  const rootKind = config.sourceType ?? 'page';
  assert(['page', 'database'].includes(rootKind) && (action !== 'plan-plugin' || rootKind === 'page'),
    'Set sourceType to page or database. Plugin capture starts from a page.');
  const common = { output: config.output, root, rootKind, target };
  let plugin;
  if (config.snapshot !== undefined || config.snapshotDirectory !== undefined) {
    const { snapshot, snapshotDirectory } = config;
    assert((snapshot === undefined) !== (snapshotDirectory === undefined) &&
      typeof (snapshotDirectory ?? snapshot) === 'string' && isAbsolute(snapshotDirectory ?? snapshot),
    'Set one absolute plugin input: snapshot or snapshotDirectory');
    plugin = { snapshot, snapshotDirectory };
  }
  if (action === 'status') {
    console.log(JSON.stringify(await migrationStatus({ ...common, plugin })));
    return;
  }
  if (action === 'check-target') {
    const bridge = createBridge(target, process.env.TSUZUNOWA_MIGRATION_BRIDGE_KEY);
    console.log(JSON.stringify(await checkDestination(target, bridge)));
    return;
  }
  const result = await withLock(config.output, async () => {
    if (action === 'plan-api') {
      return planMigration({ ...common, mode: 'api',
        readPage: createNotionReader(process.env.NOTION_MIGRATION_TOKEN) });
    }
    if (action === 'plan-plugin') {
      assert(plugin, 'Set snapshotDirectory or snapshot for this plugin run');
      const captured = await pluginCapture(root, plugin);
      assert(captured.progress.totalKnown, 'The plugin capture is incomplete. Run status for the next page to fetch.');
      return planMigration({ ...common, mode: 'plugin', pluginHash: captured.hash,
        readPage: createPluginReader(captured.snapshot) });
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
