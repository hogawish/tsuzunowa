// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const ledgerName = 'Notion移行台帳';
const fields = [
  ['source-url', '元のNotion URL', 'url'],
  ['target-url', '移行先', 'url'],
  ['fidelity', '再現度', 'select'],
  ['reasons', '差分理由', 'multi_select'],
  ['source-basis', '元URLの出典', 'text'],
  ['source-path', 'ZIP内のパス', 'text'],
  ['skill', '移行スキル版', 'text'],
  ['server', 'Tsuzunowa版', 'text'],
  ['baseline', '移行時の本文SHA-256', 'text'],
];
const states = {
  checked: ['自動検査OK', 'green'],
  differences: ['差分あり', 'orange'],
  incomplete: ['検査未完了', 'red'],
};
const reasons = {
  columns: ['段組み要確認', 'orange'],
  callout: ['Callout未対応', 'violet'],
  embeds: ['外部埋め込み未対応', 'blue'],
  'database-view': ['DBビューの再設定が必要', 'blue'],
  'heading-link': ['見出しへの移動未再現', 'yellow'],
  'outside-zip': ['リンク先がZIP外', 'yellow'],
  'missing-link': ['移行先リンク未確認', 'red'],
  'incomplete-readback': ['件数の照合が不一致', 'red'],
};
const hash = (input) => createHash('sha256').update(input).digest('hex');
const stableId = (type, ...key) => '0' + hash(JSON.stringify(key)).slice(0, 25) + type;
const textValue = (value) => ({ type: 'text', value });
const stringValue = (value) => ({ type: 'string', value });

export async function recordMigration({
  web, workspaceId, parentId, rootId, plan, result, read, create, find,
  appBuild, skillBuild,
}) {
  assert(!result.details.some((node) => node.id === parentId),
    'Place the ledger outside the imported tree');
  const parent = await read(parentId);
  assert(parent.kind === 'page', 'Select a separate page to contain the migration ledger');

  const id = stableId('db', 'notion-ledger-v1', workspaceId, parentId);
  const fieldId = (key) => stableId('fd', id, key);
  const optionId = (field, key) => stableId('so', id, field, key);
  function optionsFor(field, labels) {
    return Object.fromEntries(Object.entries(labels).map(([key, [name, color]], index) => {
      const id = optionId(field, key);
      return [id, { id, name, color, index: 'a' + index }];
    }));
  }
  const definitions = Object.fromEntries(fields.map(([key, name, type], index) => {
    const id = fieldId(key);
    const options = key === 'reasons' ? optionsFor(key, reasons) :
      key === 'fidelity' ? optionsFor(key, states) : undefined;
    return [id, { id, name, type, index: 'a' + index, ...(options ? { options } : {}) }];
  }));
  const ensureCreated = async (nodeId, attrs) => {
    const existing = await find(nodeId);
    if (!existing) {
      await create(nodeId, attrs);
      return true;
    }
    assert(existing.type === attrs.type && existing.parentId === attrs.parentId,
      'A ledger ID already exists in a different location or has a different type');
    return false;
  };
  await ensureCreated(id, {
    type: 'database', parentId, name: ledgerName, nameField: { name: 'ページ' }, fields: definitions,
  });
  const ledger = await waitForRead(read, id);
  assert(ledger.kind === 'database' && ledger.name === ledgerName, 'Unexpected migration ledger');
  for (const [field, definition] of Object.entries(definitions)) {
    const stored = ledger.fields?.[field];
    assert(stored?.type === definition.type &&
      Object.keys(definition.options ?? {}).every((option) => stored.options?.[option]),
    'The ledger schema has changed. Use the expected fields or a dedicated ledger page.');
  }

  const compactFields = Object.fromEntries(fields.slice(4).map(([key]) => {
    const id = fieldId(key);
    return [id, { id, display: false }];
  }));
  for (const [key, name, index] of [['history', '移行履歴', 'a0'], ['candidates', '再移行候補', 'a1']]) {
    const viewId = stableId('dv', id, key);
    const filterId = stableId('vf', viewId, 'reasons');
    await ensureCreated(viewId, {
      type: 'database_view', parentId: id, name, index, layout: 'table', fields: compactFields,
      ...(key === 'candidates' ? { filters: {
        [filterId]: { id: filterId, type: 'field', fieldId: fieldId('reasons'), operator: 'is_not_empty' },
      } } : {}),
    });
  }

  const verification = result.linkVerification;
  const pages = plan.pages.filter((entry) => entry.html || entry.differences.includes('database-view'));
  const savedPages = new Map(result.details.map((node) => [node.id, node]));
  const allCountsMatch = result.summary.countsMatch;
  let recorded = 0;
  let existing = 0;
  let unmapped = 0;
  const entries = [];
  for (const source of pages) {
    const destination = savedPages.get(verification.mapped.get(source.file));
    if (!destination) {
      unmapped++;
      continue;
    }
    if (!['page', 'database'].includes(destination.kind)) continue;
    const differenceCodes = new Set(source.differences);
    if (source.columnCounts && !source.customColumnWidths &&
        JSON.stringify(source.columnCounts) === JSON.stringify(destination.columnCounts))
      differenceCodes.delete('columns');
    if (destination.kind === 'database') differenceCodes.add('database-view');
    if (plan.unresolved.some((link) => link.from === source.file)) differenceCodes.add('outside-zip');
    if (verification.missing.some((link) => link.from === source.file)) differenceCodes.add('missing-link');
    if (!allCountsMatch) differenceCodes.add('incomplete-readback');
    const fidelity = !allCountsMatch || differenceCodes.has('missing-link') ? 'incomplete' :
      differenceCodes.size ? 'differences' : 'checked';
    const values = {
      ...(source.sourceUrl ? { [fieldId('source-url')]: stringValue(source.sourceUrl) } : {}),
      [fieldId('target-url')]: stringValue([web, workspaceId, destination.id].join('/')),
      [fieldId('fidelity')]: stringValue(optionId('fidelity', fidelity)),
      [fieldId('reasons')]: { type: 'string_array', value: [...differenceCodes].map((code) => optionId('reasons', code)) },
      [fieldId('source-basis')]: textValue(source.sourceUrlBasis),
      [fieldId('source-path')]: textValue(source.file),
      [fieldId('skill')]: textValue(skillBuild),
      [fieldId('server')]: textValue(appBuild),
      [fieldId('baseline')]: textValue(destination.bodySha256),
    };
    const rowId = stableId('rc', id, rootId, destination.id);
    const added = await ensureCreated(rowId, {
      type: 'record', name: destination.name, parentId: id, databaseId: id, fields: values,
    });
    if (added) recorded++;
    else existing++;
    entries.push({ rowId, added, sourceUrl: source.sourceUrl, destinationId: destination.id,
      fidelity, reasons: [...differenceCodes], fields: values });
  }
  for (const entry of entries) {
    const saved = await waitForRead(read, entry.rowId);
    assert(saved.kind === 'record', 'Expected a saved ledger record');
    assert.equal(saved.values?.[fieldId('target-url')]?.value, entry.fields[fieldId('target-url')].value);
    // Preserve the first snapshot and any later manual assessment on retries.
    if (entry.added) {
      for (const [field, value] of Object.entries(entry.fields)) {
        const stored = saved.values?.[field];
        if (value.type === 'string_array' && value.value.length === 0 && !stored) continue;
        assert.deepEqual(stored, value, 'Saved ledger field does not match');
      }
    }
  }
  return {
    summary: { url: [web, workspaceId, id].join('/'), recorded, existing, unmapped, serverVerified: true },
    entries: entries.map(({ fields, ...entry }) => entry),
  };
}

async function waitForRead(read, id) {
  const deadline = Date.now() + 30000;
  do {
    try {
      return await read(id);
    } catch (error) {
      if (!error.message.endsWith('Export content is unavailable.') || Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  } while (true);
}
