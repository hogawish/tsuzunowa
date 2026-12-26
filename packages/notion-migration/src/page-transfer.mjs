// SPDX-License-Identifier: Apache-2.0
// Explicit page/slot correspondence only. External text never discovers IDs.
import { createHash } from 'node:crypto';
import { generateKeyBetween } from 'fractional-indexing';
import { diffArrays, diffChars } from 'diff';
import { calloutAppearance, safeCalloutLink } from './callout.mjs';

export const pageHash = (value) =>
  createHash('sha256')
    .update(
      JSON.stringify(value, (_key, item) =>
        item !== null && typeof item === 'object' && !Array.isArray(item)
          ? Object.fromEntries(
              Object.entries(item).sort(([a], [b]) =>
                a < b ? -1 : a > b ? 1 : 0
              )
            )
          : item
      )
    )
    .digest('hex');
const localText = new Set(['paragraph', 'heading1', 'heading2', 'heading3']);
const localContainers = new Set([
  'blockquote',
  'bulletList',
  'orderedList',
  'listItem',
  'taskList',
  'taskItem',
]);
const remoteText = new Set([
  'paragraph',
  'heading_1',
  'heading_2',
  'heading_3',
  'bulleted_list_item',
  'numbered_list_item',
  'to_do',
  'quote',
  'callout',
]);
const differences = (code, side, slotId) => ({
  code,
  side,
  slotId,
  message: code.replaceAll('-', ' '),
});
const copy = (value) => structuredClone(value);
const validId = (value) => typeof value === 'string' && value.length > 0;

export function normalizeRuns(input, side) {
  const result = [],
    loss = [];
  for (const part of input ?? []) {
    let run;
    if (side === 'local') {
      if (part.type !== 'text') {
        loss.push('unsupported-inline');
        // Unknown inline objects are visible, but cannot be overwritten.
        continue;
      }
      run = { text: part.text ?? '' };
      for (const mark of part.marks ?? []) {
        if (
          ['bold', 'italic', 'underline', 'strike', 'code'].includes(mark.type)
        )
          (run.marks ??= []).push(mark.type);
        else if (mark.type === 'link')
          run.href = safeCalloutLink(mark.attrs?.href);
        else if (mark.type === 'color') run.color = mark.attrs?.color;
        else if (mark.type === 'highlight')
          run.highlight = mark.attrs?.highlight;
        else loss.push('unsupported-mark');
        if (mark.type === 'link' && !run.href) loss.push('unsafe-link');
      }
    } else {
      run = { text: part.plain_text ?? part.text?.content ?? '' };
      if (part.type !== 'text') loss.push('unsupported-inline');
      const a = part.annotations ?? {};
      for (const [key, value] of Object.entries(a)) {
        const mark = key === 'strikethrough' ? 'strike' : key;
        if (
          value === true &&
          ['bold', 'italic', 'underline', 'strike', 'code'].includes(mark)
        )
          (run.marks ??= []).push(mark);
      }
      const href = part.text?.link?.url ?? part.href;
      if (href) {
        run.href = safeCalloutLink(href);
        if (!run.href) loss.push('unsafe-link');
      }
      if (a.color && a.color !== 'default') {
        const background = a.color.endsWith('_background');
        run[background ? 'highlight' : 'color'] = a.color.replace(
          '_background',
          ''
        );
      }
    }
    // CodeMark excludes other marks; preserve a safe reference over code style.
    if (run.marks?.includes('code')) {
      if (run.href) {
        run.marks = run.marks.filter((m) => m !== 'code');
        loss.push('linked-code-decoration');
      } else if (run.marks.length > 1 || run.color || run.highlight) {
        run.marks = ['code'];
        delete run.color;
        delete run.highlight;
        loss.push('code-decoration');
      }
    }
    for (const key of ['color', 'highlight']) {
      if (
        run[key] &&
        ![
          'gray',
          'brown',
          'orange',
          'yellow',
          'green',
          'blue',
          'purple',
          'pink',
          'red',
        ].includes(run[key])
      ) {
        delete run[key];
        loss.push('unsupported-color');
      }
    }
    if (run.marks) run.marks = [...new Set(run.marks)].sort();
    result.push(run);
  }
  return { runs: result, loss: [...new Set(loss)] };
}

export function localPageSide(id, title, revision, body) {
  const blocks = body?.blocks ?? {},
    slots = [],
    loss = [],
    seen = new Set();
  const children = new Map();
  for (const [key, block] of Object.entries(blocks)) {
    if (!validId(block.id) || block.id !== key)
      throw Error('invalid-local-block');
    const list = children.get(block.parentId) ?? [];
    list.push(block);
    children.set(block.parentId, list);
  }
  for (const list of children.values())
    list.sort((a, b) =>
      a.index < b.index ? -1 : a.index > b.index ? 1 : a.id.localeCompare(b.id)
    );
  function visit(parent, path, depth) {
    if (depth > 32) throw Error('page-depth-limit');
    return (children.get(parent) ?? []).map((block) => {
      if (seen.has(block.id) || seen.size >= 2000)
        throw Error('page-node-limit');
      seen.add(block.id);
      const known =
        localText.has(block.type) || localContainers.has(block.type);
      const entry = {
        id: block.id,
        kind: block.type,
        label: block.type,
        supported: known,
        children: [],
      };
      if (block.type === 'blockquote') {
        const a = calloutAppearance(
          block.attrs?.icon,
          block.attrs?.blockBackground
            ? block.attrs.blockBackground + '_background'
            : null
        );
        entry.kind = block.attrs?.container ? 'callout' : 'quote';
        entry.icon = a.attrs.icon;
        entry.background = a.attrs.blockBackground;
      }
      if (block.type === 'taskItem') entry.checked = !!block.attrs?.checked;
      if (localText.has(block.type)) {
        const value = normalizeRuns(block.content, 'local');
        const ds = value.loss.map((code) =>
          differences(code, 'local', block.id)
        );
        const slot = {
          id: block.id,
          kind: block.type,
          path,
          text: value.runs.map((r) => r.text).join(''),
          runs: value.runs,
          supported: !value.loss.length,
          differences: ds,
        };
        slots.push(slot);
        entry.slotId = slot.id;
        entry.label = slot.text || '(empty paragraph)';
        entry.runs = slot.runs;
        entry.supported = slot.supported;
      } else if (!known) {
        entry.label =
          block.type === 'codeBlock'
            ? (block.content ?? []).map((c) => c.text ?? '').join('')
            : `[${block.type}: preserved]`;
        loss.push(differences('unsupported-block', 'local', block.id));
      }
      // Even unknown owned blocks appear with their children; references never
      // traverse into another document or database.
      entry.children = visit(block.id, [...path, block.id], depth + 1);
      return entry;
    });
  }
  const raw = visit(id, [], 0);
  function semantic(entries) {
    return entries.flatMap((entry) => {
      entry.children = semantic(entry.children);
      if (['bulletList', 'orderedList', 'taskList'].includes(entry.kind)) {
        return entry.children.map((child) => ({
          ...child,
          kind:
            entry.kind === 'orderedList'
              ? 'numbered_list_item'
              : entry.kind === 'taskList'
                ? 'to_do'
                : 'bulleted_list_item',
        }));
      }
      if (
        ['callout', 'quote', 'listItem', 'taskItem'].includes(entry.kind) &&
        entry.children[0]?.kind === 'paragraph'
      ) {
        const [first, ...rest] = entry.children;
        entry = {
          ...entry,
          slotId: first.slotId,
          label: first.label,
          runs: first.runs,
          children: rest,
          supported: entry.supported && first.supported,
        };
      }
      if (/^heading[123]$/.test(entry.kind))
        entry.kind = entry.kind.replace('heading', 'heading_');
      return [entry];
    });
  }
  const outline = semantic(raw);
  if (seen.size !== Object.keys(blocks).length)
    loss.push(differences('unreachable-blocks', 'local'));
  return {
    id,
    title,
    url: null,
    revision: revision ?? 'empty',
    fingerprint: pageHash(body),
    complete: seen.size === Object.keys(blocks).length,
    outline,
    slots,
    differences: loss,
  };
}

/** Tree is obtained only by enumerating owned block children of this page. */
export function notionPageSide(page, tree) {
  const slots = [],
    loss = [],
    seen = new Set();
  function visit(blocks, path, depth) {
    if (depth > 32) throw Error('page-depth-limit');
    return blocks.map((block) => {
      if (!validId(block.id) || seen.has(block.id) || seen.size >= 2000)
        throw Error('page-node-limit');
      seen.add(block.id);
      const known = remoteText.has(block.type),
        value = block[block.type] ?? {};
      const entry = {
        id: block.id,
        kind: block.type,
        label: `[${block.type}: preserved]`,
        supported: known,
        children: [],
      };
      if (known) {
        const normalized = normalizeRuns(value.rich_text, 'notion');
        normalized.loss.push(...(block.migrationDifferences ?? []));
        const ds = normalized.loss.map((code) =>
          differences(code, 'notion', block.id)
        );
        if (block.type === 'callout')
          ds.push(
            ...calloutAppearance(value.icon, value.color).differences.map(
              (code) => differences(code, 'notion', block.id)
            )
          );
        const slot = {
          id: block.id,
          kind: block.type,
          path,
          text: normalized.runs.map((r) => r.text).join(''),
          runs: normalized.runs,
          supported: !normalized.loss.length,
          differences: ds,
        };
        slots.push(slot);
        entry.slotId = slot.id;
        entry.label = slot.text || '(empty paragraph)';
        entry.supported = slot.supported;
        entry.runs = slot.runs;
        if (block.type === 'callout') {
          const appearance = calloutAppearance(value.icon, value.color);
          entry.icon = appearance.attrs.icon;
          entry.background = appearance.attrs.blockBackground;
          if (appearance.textColor)
            for (const run of slot.runs)
              if (!run.marks?.includes('code') && !run.color)
                run.color = appearance.textColor;
        } else if (value.color && value.color !== 'default') {
          const appearance = calloutAppearance(null, value.color);
          entry.background = appearance.attrs.blockBackground;
          if (appearance.textColor)
            for (const run of slot.runs)
              if (!run.marks?.includes('code') && !run.color)
                run.color = appearance.textColor;
          if (
            appearance.attrs.blockBackground ||
            appearance.differences.length
          ) {
            slot.supported = false;
            entry.supported = false;
            slot.differences.push(
              differences('block-color-unconverted', 'notion', block.id)
            );
          }
        }
        if (block.type === 'to_do') entry.checked = !!value.checked;
      } else {
        if (value.rich_text) {
          const n = normalizeRuns(value.rich_text, 'notion');
          entry.runs = n.runs;
          entry.label = n.runs.map((r) => r.text).join('');
        }
        if (block.type === 'table_row')
          entry.label = (value.cells ?? [])
            .map((cell) =>
              cell.map((t) => t.plain_text ?? t.text?.content ?? '').join('')
            )
            .join(' | ');
        loss.push(differences('unsupported-block', 'notion', block.id));
      }
      entry.children = visit(
        block.children ?? [],
        [...path, block.id],
        depth + 1
      );
      return entry;
    });
  }
  const outline = visit(tree, [], 0);
  const title =
    Object.values(page.properties ?? {})
      .find((p) => p.type === 'title')
      ?.title?.map((t) => t.plain_text ?? t.text?.content ?? '')
      .join('') ?? 'Notion page';
  return {
    id: page.id.replaceAll('-', '').toLowerCase(),
    title,
    url: `https://www.notion.so/${page.id.replaceAll('-', '')}`,
    revision: page.last_edited_time,
    fingerprint: pageHash({ page, tree }),
    complete: true,
    outline,
    slots,
    differences: loss,
  };
}

export const slotValue = (slot) => (slot ? pageHash(slot.runs) : null);
export function classifyPagePair(local, notion, baseline) {
  if (!local?.supported || !notion?.supported) return 'unavailable';
  const l = slotValue(local),
    n = slotValue(notion);
  if (l === n) return 'same';
  if (!baseline) return 'unbased';
  const lc = l !== baseline.local,
    nc = n !== baseline.notion;
  return lc && nc
    ? 'conflict'
    : lc
      ? 'local-change'
      : nc
        ? 'notion-change'
        : 'unchanged-difference';
}

export function localInline(runs) {
  return runs
    .filter((r) => r.text)
    .map((run) => {
      const marks = (run.marks ?? []).map((type) => ({ type }));
      if (run.href) marks.push({ type: 'link', attrs: { href: run.href } });
      if (run.color) marks.push({ type: 'color', attrs: { color: run.color } });
      if (run.highlight)
        marks.push({ type: 'highlight', attrs: { highlight: run.highlight } });
      return { type: 'text', text: run.text, ...(marks.length && { marks }) };
    });
}
export function notionRichText(runs) {
  const result = [];
  for (const run of runs) {
    if (run.text.length > 20000) throw Error('text-limit');
    for (let i = 0; i < run.text.length; i += 2000) {
      const content = run.text.slice(i, i + 2000);
      result.push({
        type: 'text',
        text: { content, ...(run.href && { link: { url: run.href } }) },
        annotations: {
          bold: !!run.marks?.includes('bold'),
          italic: !!run.marks?.includes('italic'),
          underline: !!run.marks?.includes('underline'),
          strikethrough: !!run.marks?.includes('strike'),
          code: !!run.marks?.includes('code'),
          color: run.highlight
            ? `${run.highlight}_background`
            : (run.color ?? 'default'),
        },
      });
    }
  }
  if (result.length > 100) throw Error('text-limit');
  return result;
}
export function replaceLocalSlot(body, slotId, runs) {
  const next = copy(body),
    block = next.blocks[slotId];
  if (!block || !localText.has(block.type)) throw Error('unsupported-target');
  const value = normalizeRuns(block.content, 'local');
  if (value.loss.length) throw Error('unsupported-target');
  block.content = localInline(runs);
  return next;
}

export function planPageSelection(comparison, selection) {
  const from =
    selection.direction === 'pull' ? comparison.notion : comparison.local;
  const to =
    selection.direction === 'pull' ? comparison.local : comparison.notion;
  const pair = comparison.pairs.find((p) => p.id === selection.pairId);
  let source, target;
  if (selection.mode === 'update') {
    if (!pair) throw Error('explicit-pair-required');
    source = from.slots.find(
      (s) =>
        s.id ===
        (selection.direction === 'pull' ? pair.notionSlotId : pair.localSlotId)
    );
    target = to.slots.find(
      (s) =>
        s.id ===
        (selection.direction === 'pull' ? pair.localSlotId : pair.notionSlotId)
    );
    if (!target?.supported) throw Error('unsupported-target');
  } else {
    source = from.slots.find((s) => s.id === selection.sourceSlotId);
    // Subtree append is planned separately; a slot append is explicit and flat.
    if (selection.sourceOutlineId) throw Error('subtree-preview-required');
  }
  if (!source?.supported) throw Error('unsupported-source');
  const runs =
    selection.editedText === undefined
      ? copy(source.runs)
      : [{ text: selection.editedText }];
  if (runs.reduce((n, r) => n + r.text.length, 0) > 20000)
    throw Error('text-limit');
  const ds = [...source.differences];
  if (
    selection.direction === 'push' &&
    runs.some((r) => r.color && r.highlight)
  )
    ds.push(differences('foreground-and-highlight', 'local', source.id));
  return {
    runs,
    sourceSlotId: source.id,
    targetSlotId: target?.id ?? null,
    before: target?.text ?? '',
    after: runs.map((r) => r.text).join(''),
    differences: ds,
  };
}

export function appendLocalParagraph(body, pageId, blockId, runs) {
  const next = copy(body);
  const siblings = Object.values(next.blocks)
    .filter((b) => b.parentId === pageId)
    .sort((a, b) => a.index.localeCompare(b.index));
  if (next.blocks[blockId]) throw Error('append-id-conflict');
  next.blocks[blockId] = {
    id: blockId,
    type: 'paragraph',
    parentId: pageId,
    index: generateKeyBetween(siblings.at(-1)?.index ?? null, null),
    content: localInline(runs),
  };
  return next;
}

export function flattenPageRows(side) {
  const rows = [];
  const visit = (entries, depth) => {
    for (const e of entries) {
      rows.push({
        id: e.id,
        kind: e.kind,
        depth,
        text: e.runs ? e.runs.map((r) => r.text).join('') : e.label,
        runs: e.runs ?? [],
        icon: e.icon,
        background: e.background,
        checked: e.checked,
        supported: e.supported,
      });
      visit(e.children, depth + 1);
    }
  };
  visit(side.outline, 0);
  return rows;
}
const textProjection = (rows) =>
  rows
    .filter((r) => r.runs.length || r.supported)
    .map((r) => r.runs.map((t) => t.text).join(''))
    .join('\n\n')
    .normalize('NFC')
    .replace(/[ \t]+$/gm, '');
const displayEqual = (a, b) =>
  pageHash({
    kind: a.kind,
    depth: a.depth,
    text: a.text,
    runs: a.runs,
    icon: a.icon,
    background: a.background,
    checked: a.checked,
    supported: a.supported,
  }) ===
  pageHash({
    kind: b.kind,
    depth: b.depth,
    text: b.text,
    runs: b.runs,
    icon: b.icon,
    background: b.background,
    checked: b.checked,
    supported: b.supported,
  });
export function pageBaseline(local, notion) {
  const hash = (side) =>
    pageHash(flattenPageRows(side).map(({ id, ...rest }) => rest));
  return { local: hash(local), notion: hash(notion) };
}
export function comparePageSides(local, notion, baseline) {
  const left = flattenPageRows(local),
    right = flattenPageRows(notion);
  const localText = textProjection(left),
    notionText = textProjection(right);
  const oversized = localText.length + notionText.length > 100000;
  const chars = oversized
    ? undefined
    : diffChars(localText, notionText, { timeout: 60, maxEditLength: 10000 });
  const segments =
    chars?.map((p) => ({
      kind: p.added ? 'added' : p.removed ? 'removed' : 'same',
      text: p.value,
    })) ?? [];
  const common = chars
    ? chars
        .filter((p) => !p.added && !p.removed)
        .reduce((sum, p) => sum + p.count, 0)
    : null;
  const differences = diffArrays(left, right, {
    comparator: displayEqual,
    timeout: 60,
    maxEditLength: 3000,
  });
  const rows = [];
  if (differences) {
    let li = 0,
      ri = 0;
    for (let i = 0; i < differences.length; i++) {
      const part = differences[i];
      if (part.removed && differences[i + 1]?.added) {
        const added = differences[++i].value;
        for (let k = 0; k < Math.max(part.value.length, added.length); k++)
          rows.push({
            local: part.value[k],
            notion: added[k],
            change:
              part.value[k] && added[k]
                ? 'changed'
                : part.value[k]
                  ? 'removed'
                  : 'added',
          });
        li += part.value.length;
        ri += added.length;
      } else if (part.added) {
        for (const row of part.value)
          rows.push({ notion: row, change: 'added' });
        ri += part.value.length;
      } else if (part.removed) {
        for (const row of part.value)
          rows.push({ local: row, change: 'removed' });
        li += part.value.length;
      } else {
        for (let k = 0; k < part.value.length; k++)
          rows.push({ local: left[li++], notion: right[ri++], change: 'same' });
      }
    }
  } else {
    for (let i = 0; i < Math.max(left.length, right.length); i++)
      rows.push({
        local: left[i],
        notion: right[i],
        change: displayEqual(left[i] ?? {}, right[i] ?? {})
          ? 'same'
          : 'changed',
      });
  }
  // IDs/labels never enter the similarity score or authorization decision.
  const { local: lh, notion: nh } = pageBaseline(local, notion);
  const status =
    localText === notionText
      ? 'same'
      : !baseline
        ? 'unbased'
        : lh !== baseline.local && nh !== baseline.notion
          ? 'conflict'
          : lh !== baseline.local
            ? 'local-change'
            : nh !== baseline.notion
              ? 'notion-change'
              : 'unchanged-difference';
  const presentation = (rows) =>
    rows.map((r) => [
      r.kind,
      r.depth,
      r.icon,
      r.background,
      r.checked,
      r.supported,
      r.runs.map(({ text, ...style }) => style),
    ]);
  const localCharacters = Array.from(localText).length,
    notionCharacters = Array.from(notionText).length;
  return {
    localText,
    notionText,
    status,
    similarity:
      common === null
        ? null
        : localCharacters + notionCharacters === 0
          ? 100
          : Math.round(
              (20000 * common) / (localCharacters + notionCharacters)
            ) / 100,
    commonCharacters: common,
    localCharacters,
    notionCharacters,
    diff: segments,
    truncated: !chars || !differences,
    scope:
      'Ordered readable text only; media, database values and unsupported content are excluded. Similarity is a visual aid, not page equivalence.',
    structureDifferent:
      pageHash(presentation(left)) !== pageHash(presentation(right)),
    rows,
  };
}

export function findPageRegion(side, id) {
  const walk = (entries) => {
    for (const entry of entries) {
      if (entry.id === id) return entry;
      const found = walk(entry.children);
      if (found) return found;
    }
    return null;
  };
  return walk(side.outline);
}
export function regionText(region) {
  return [
    region.runs?.map((r) => r.text).join('') ?? region.label,
    ...region.children.map(regionText),
  ].join('\n\n');
}
export function planPageRegion(comparison, input) {
  const from =
      input.direction === 'pull' ? comparison.notion : comparison.local,
    to = input.direction === 'pull' ? comparison.local : comparison.notion;
  const source = copy(findPageRegion(from, input.sourceOutlineId));
  const target = input.targetOutlineId
    ? findPageRegion(to, input.targetOutlineId)
    : null;
  if (!source || (input.placement !== 'end' && !target))
    throw Error('region-unavailable');
  const all = [];
  const check = (entry, depth) => {
    if (!entry.supported) throw Error('unsupported-region');
    if (all.length >= 100 || depth > 16) throw Error('region-limit');
    all.push(entry);
    for (const child of entry.children) check(child, depth + 1);
  };
  check(source, 0);
  if (input.editedText !== undefined) {
    if (source.children.length || !source.slotId)
      throw Error('only-leaf-text-can-be-edited');
    if (input.editedText.length > 20000) throw Error('text-limit');
    source.runs = [{ text: input.editedText }];
    source.label = input.editedText;
  }
  const changes = [];
  if (input.placement === 'replace') {
    const match = (a, b) => {
      if (
        !b?.supported ||
        a.kind !== b.kind ||
        a.children.length !== b.children.length ||
        !!a.slotId !== !!b.slotId
      )
        throw Error('structure-differs-use-insert');
      if (a.slotId)
        changes.push({
          sourceSlotId: a.slotId,
          targetSlotId: b.slotId,
          runs: a.runs ?? [],
          before: b.runs?.map((r) => r.text).join('') ?? '',
          after: a.runs?.map((r) => r.text).join('') ?? '',
        });
      a.children.forEach((child, i) => match(child, b.children[i]));
    };
    match(source, target);
  }
  return {
    source,
    target,
    changes,
    before: input.placement === 'replace' ? regionText(target) : '',
    after: regionText(source),
  };
}

/** Safe append body: no external references, native IDs, files or DB objects. */
export function regionToNotion(region, depth = 0) {
  if (!region.supported || depth > 1) throw Error('notion-insert-depth-limit');
  const type = region.kind;
  if (!remoteText.has(type)) throw Error('unsupported-region');
  const value = { rich_text: notionRichText(region.runs ?? []) };
  if (type === 'callout') {
    const a = calloutAppearance(
      region.icon,
      region.background ? region.background + '_background' : null
    );
    value.icon = a.attrs.icon ? { type: 'emoji', emoji: a.attrs.icon } : null;
    value.color = a.attrs.blockBackground
      ? a.attrs.blockBackground + '_background'
      : 'default';
  }
  if (type === 'to_do') value.checked = !!region.checked;
  if (region.children.length)
    value.children = region.children.map((child) =>
      regionToNotion(child, depth + 1)
    );
  return { object: 'block', type, [type]: value };
}

export function insertLocalRegion(
  body,
  pageId,
  region,
  targetId,
  placement,
  makeId
) {
  const next = copy(body),
    target = targetId ? next.blocks[targetId] : null;
  if (placement !== 'end' && !target) throw Error('target-unavailable');
  const parent = placement === 'end' ? pageId : target.parentId;
  if (
    ['bulletList', 'orderedList', 'taskList'].includes(
      next.blocks[parent]?.type
    )
  )
    throw Error('list-item-insertion-not-supported');
  const siblings = Object.values(next.blocks)
    .filter((b) => b.parentId === parent)
    .sort((a, b) => (a.index < b.index ? -1 : a.index > b.index ? 1 : 0));
  const position =
    placement === 'end'
      ? siblings.length
      : siblings.findIndex((b) => b.id === targetId) +
        (placement === 'after' ? 1 : 0);
  if (position < 0) throw Error('target-unavailable');
  if (parent !== pageId) {
    const holder = next.blocks[parent];
    if (
      !holder ||
      ![
        'blockquote',
        'listItem',
        'taskItem',
        'toggle',
        'column',
        'tableCell',
        'tableHeader',
      ].includes(holder.type)
    )
      throw Error('incompatible-insertion-parent');
    if (['listItem', 'taskItem', 'toggle'].includes(holder.type)) {
      if (siblings[0]?.type !== 'paragraph')
        throw Error('invalid-existing-parent-structure');
      if (position === 0 && region.kind !== 'paragraph')
        throw Error('first-child-must-remain-paragraph');
    }
  }
  const index = generateKeyBetween(
    siblings[position - 1]?.index ?? null,
    siblings[position]?.index ?? null
  );
  const add = (entry, parentId, index) => {
    let type = entry.kind,
      attrs;
    if (type === 'callout' || type === 'quote') {
      attrs =
        type === 'callout'
          ? {
              container: true,
              icon: entry.icon ?? null,
              blockBackground: entry.background ?? null,
            }
          : {};
      type = 'blockquote';
    }
    if (/^heading_[123]$/.test(type)) type = type.replace('_', '');
    const id = makeId();
    if (['bulleted_list_item', 'numbered_list_item', 'to_do'].includes(type)) {
      const listType =
        type === 'numbered_list_item'
          ? 'orderedList'
          : type === 'to_do'
            ? 'taskList'
            : 'bulletList';
      next.blocks[id] = { id, type: listType, parentId, index };
      const item = makeId();
      next.blocks[item] = {
        id: item,
        type: type === 'to_do' ? 'taskItem' : 'listItem',
        parentId: id,
        index: 'a0',
        ...(type === 'to_do' && { attrs: { checked: !!entry.checked } }),
      };
      add(
        {
          kind: 'paragraph',
          runs: entry.runs ?? [],
          children: [],
          supported: true,
        },
        item,
        'a0'
      );
      let last = 'a0';
      for (const child of entry.children) {
        const key = generateKeyBetween(last, null);
        add(child, item, key);
        last = key;
      }
      return id;
    }
    if (!localText.has(type) && type !== 'blockquote')
      throw Error('unsupported-region');
    if (localText.has(type) && entry.children.length)
      throw Error('paragraph-children-cannot-be-copied-safely');
    next.blocks[id] = {
      id,
      type,
      parentId,
      index,
      ...(attrs && { attrs }),
      ...(type !== 'blockquote' && { content: localInline(entry.runs ?? []) }),
    };
    let last = null;
    if (type === 'blockquote') {
      const p = makeId();
      next.blocks[p] = {
        id: p,
        type: 'paragraph',
        parentId: id,
        index: 'a0',
        content: localInline(entry.runs ?? []),
      };
      last = 'a0';
    }
    for (const child of entry.children) {
      const key = generateKeyBetween(last, null);
      add(child, id, key);
      last = key;
    }
    return id;
  };
  const id = add(region, parent, index);
  return { body: next, id };
}
