import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  localPageSide,
  notionPageSide,
  comparePageSides,
  planPageRegion,
  replaceLocalSlot,
  insertLocalRegion,
  regionToNotion,
  normalizeRuns,
  pageHash,
} from '../src/page-transfer.mjs';
import {
  createNotionPageWriter,
  NotionWriteError,
} from '../src/page-writer.mjs';
import { NotionRateError } from '../src/notion-api.mjs';

const page = 'a'.repeat(32),
  rid = 'b'.repeat(32);
test('intent hashes survive JSONB object-key ordering while preserving array order', () => {
  const live = [
    {
      text: 'Linked',
      marks: ['bold'],
      href: 'https://example.com/',
      highlight: 'yellow',
    },
  ];
  const jsonb = [
    {
      href: 'https://example.com/',
      text: 'Linked',
      highlight: 'yellow',
      marks: ['bold'],
    },
  ];
  assert.equal(pageHash(live), pageHash(jsonb));
  assert.equal(
    pageHash({ a: { x: 1, y: 2 }, b: 3 }),
    pageHash({ b: 3, a: { y: 2, x: 1 } })
  );
  assert.notEqual(pageHash(['a', 'b']), pageHash(['b', 'a']));
});
const block = (
  id,
  text,
  parentId = 'local',
  type = 'paragraph',
  index = 'a0'
) => ({ id, type, parentId, index, content: [{ type: 'text', text }] });
const remote = (id, text, type = 'paragraph', children = []) => ({
  id,
  type,
  [type]: { rich_text: [{ type: 'text', text: { content: text } }] },
  children,
});
function fixture(
  localBlocks = [block('l', 'Before')],
  remoteBlocks = [remote(rid, 'After')]
) {
  const body = {
    type: 'rich_text',
    blocks: Object.fromEntries(localBlocks.map((b) => [b.id, b])),
  };
  const local = localPageSide('local', 'Local', 'r1', body),
    notion = notionPageSide(
      { id: page, properties: {}, last_edited_time: 'r2' },
      remoteBlocks
    );
  return {
    body,
    comparison: {
      local,
      notion,
      pairs: [],
      page: comparePageSides(local, notion),
    },
  };
}
test('whole page difference aligns distinct source IDs without persistent pairs', () => {
  const f = fixture();
  assert.equal(f.comparison.page.rows[0].change, 'changed');
  assert.equal(f.comparison.page.rows[0].local.id, 'l');
  assert.equal(f.comparison.page.rows[0].notion.id, rid);
  assert.match(f.comparison.page.scope, /excluded/);
  assert.ok(f.comparison.page.similarity < 100);
});
test('unchanged rows preserve correct IDs on both sides after insertion', () => {
  const f = fixture(
    [block('l', 'A'), block('l2', 'C', 'local', 'paragraph', 'a1')],
    [remote(rid, 'A'), remote('c'.repeat(32), 'B'), remote('d'.repeat(32), 'C')]
  );
  assert.equal(f.comparison.page.rows[0].notion.id, rid);
  assert.equal(f.comparison.page.rows[1].change, 'added');
  assert.equal(f.comparison.page.rows[2].local.id, 'l2');
  assert.equal(f.comparison.page.rows[2].notion.id, 'd'.repeat(32));
});
test('NFC and line-end spaces normalize text without hiding structural differences', () => {
  const f = fixture([block('l', 'e\u0301  ')], [remote(rid, 'é', 'heading_1')]);
  assert.equal(f.comparison.page.similarity, 100);
  assert.equal(f.comparison.page.structureDifferent, true);
});
test('empty and oversized comparisons have honest scores', () => {
  const empty = fixture([], []);
  assert.equal(empty.comparison.page.similarity, 100);
  const large = fixture([block('l', 'x'.repeat(100001))]);
  assert.equal(large.comparison.page.similarity, null);
  assert.equal(large.comparison.page.truncated, true);
});
test('Unicode similarity uses code points consistently for emoji and Japanese', () => {
  for (const text of ['💡', 'A💡B', 'A💡日本語B', '日本語', '']) {
    const f = fixture([block('l', text)], [remote(rid, text)]);
    assert.equal(f.comparison.page.similarity, 100);
    assert.equal(f.comparison.page.commonCharacters, Array.from(text).length);
    assert.equal(f.comparison.page.localCharacters, Array.from(text).length);
    assert.equal(f.comparison.page.notionCharacters, Array.from(text).length);
  }
  const changed = fixture([block('l', '💡A')], [remote(rid, '💡B')]);
  assert.equal(changed.comparison.page.similarity, 50);
});
test('unknown objects remain visible and cannot be copied', () => {
  const f = fixture([block('image', '', 'local', 'file')]);
  assert.equal(f.comparison.page.rows[0].local.kind, 'file');
  assert.equal(f.comparison.page.rows[0].local.supported, false);
  assert.throws(
    () =>
      planPageRegion(f.comparison, {
        direction: 'push',
        sourceOutlineId: 'image',
        placement: 'end',
      }),
    /unsupported/
  );
});
test('same-type replacement keeps native IDs, attrs and unrelated children', () => {
  const original = block('l', 'Before');
  original.attrs = { custom: 'keep' };
  const f = fixture([
    original,
    block('untouched', 'Sibling', 'local', 'paragraph', 'a1'),
  ]);
  const plan = planPageRegion(f.comparison, {
    direction: 'pull',
    sourceOutlineId: rid,
    targetOutlineId: 'l',
    placement: 'replace',
  });
  const after = replaceLocalSlot(
    f.body,
    plan.changes[0].targetSlotId,
    plan.changes[0].runs
  );
  assert.equal(after.blocks.l.content[0].text, 'After');
  assert.deepEqual(after.blocks.l.attrs, { custom: 'keep' });
  assert.deepEqual(after.blocks.untouched, f.body.blocks.untouched);
  assert.equal(f.body.blocks.l.content[0].text, 'Before');
});
test('human merge is explicit, one-sided and leaf-only', () => {
  const f = fixture();
  const plan = planPageRegion(f.comparison, {
    direction: 'pull',
    sourceOutlineId: rid,
    targetOutlineId: 'l',
    placement: 'replace',
    editedText: 'Human merge',
  });
  assert.equal(plan.after, 'Human merge');
  assert.equal(f.comparison.notion.slots[0].text, 'After');
});
test('mismatched structures refuse replacement and allow an explicit insertion plan', () => {
  const f = fixture([block('l', 'Title', 'local', 'heading1')]);
  assert.throws(
    () =>
      planPageRegion(f.comparison, {
        direction: 'pull',
        sourceOutlineId: rid,
        targetOutlineId: 'l',
        placement: 'replace',
      }),
    /structure-differs/
  );
  assert.equal(
    planPageRegion(f.comparison, {
      direction: 'pull',
      sourceOutlineId: rid,
      targetOutlineId: 'l',
      placement: 'after',
    }).after,
    'After'
  );
});
test('Container with an image remains visible and is protected as a subtree', () => {
  const callout = {
    id: 'co',
    type: 'blockquote',
    parentId: 'local',
    index: 'a0',
    attrs: { container: true, icon: '💡', blockBackground: 'yellow' },
  };
  const f = fixture([
    callout,
    block('text', 'Note', 'co'),
    block('img', '', 'co', 'file', 'a1'),
  ]);
  assert.equal(f.comparison.local.outline[0].kind, 'callout');
  assert.equal(f.comparison.local.outline[0].icon, '💡');
  assert.equal(f.comparison.local.outline[0].children[0].kind, 'file');
  assert.throws(
    () =>
      planPageRegion(f.comparison, {
        direction: 'push',
        sourceOutlineId: 'co',
        placement: 'end',
      }),
    /unsupported/
  );
});
test('safe Container copy preserves decoration and child order', () => {
  const f = fixture(
    [],
    [remote(rid, 'Outer', 'callout', [remote('c'.repeat(32), 'Child')])]
  );
  f.comparison.notion.outline[0].icon = '💡';
  f.comparison.notion.outline[0].background = 'blue';
  const region = planPageRegion(f.comparison, {
    direction: 'pull',
    sourceOutlineId: rid,
    placement: 'end',
  }).source;
  let n = 0;
  const copied = insertLocalRegion(
    f.body,
    'local',
    region,
    null,
    'end',
    () => `new${++n}`
  );
  assert.equal(copied.body.blocks.new1.attrs.container, true);
  assert.equal(copied.body.blocks.new1.attrs.blockBackground, 'blue');
  assert.equal(copied.body.blocks.new2.content[0].text, 'Outer');
  assert.equal(copied.body.blocks.new3.content[0].text, 'Child');
  assert.equal(
    regionToNotion(region).callout.children[0].paragraph.rich_text[0].text
      .content,
    'Child'
  );
});
test('insertion before, after and end retains all existing blocks', () => {
  const f = fixture([
    block('l', 'A'),
    block('l2', 'B', 'local', 'paragraph', 'a1'),
  ]);
  const region = f.comparison.notion.outline[0];
  for (const placement of ['before', 'after', 'end']) {
    const inserted = insertLocalRegion(
      f.body,
      'local',
      region,
      'l',
      placement,
      () => placement
    );
    assert.deepEqual(inserted.body.blocks.l, f.body.blocks.l);
    assert.deepEqual(inserted.body.blocks.l2, f.body.blocks.l2);
    const sorted = Object.values(inserted.body.blocks)
      .sort((a, b) => (a.index < b.index ? -1 : 1))
      .map((b) => b.id);
    assert.equal(
      sorted[placement === 'before' ? 0 : placement === 'after' ? 1 : 2],
      placement
    );
  }
});
test('deep Notion subtree insertion fails rather than flattening', () => {
  const f = fixture(
    [],
    [
      remote(rid, 'A', 'callout', [
        remote('c'.repeat(32), 'B', 'callout', [remote('d'.repeat(32), 'C')]),
      ]),
    ]
  );
  assert.throws(
    () => regionToNotion(f.comparison.notion.outline[0]),
    /depth-limit/
  );
});
test('safe link wins over exclusive code; signed links are never copied', () => {
  const r = normalizeRuns(
    [
      {
        type: 'text',
        text: { content: 'link', link: { url: 'https://example.com/page' } },
        annotations: { code: true },
      },
    ],
    'notion'
  );
  assert.equal(r.runs[0].href, 'https://example.com/page');
  assert.ok(!r.runs[0].marks.includes('code'));
  const unsafe = normalizeRuns(
    [
      {
        type: 'text',
        text: {
          content: 'secret',
          link: { url: 'https://example.com/?X-Amz-Signature=private' },
        },
      },
    ],
    'notion'
  );
  assert.ok(unsafe.loss.includes('unsafe-link'));
  assert.ok(!JSON.stringify(unsafe).includes('private'));
});
test('writer only uses fixed official endpoint, no redirects and one attempt on ACK loss', async () => {
  let calls = 0;
  const writer = createNotionPageWriter('synthetic-only', {
    request: async (url, options) => {
      calls++;
      assert.equal(url, 'https://api.notion.com/v1/blocks/' + rid);
      assert.equal(options.redirect, 'error');
      throw Error('ACK lost');
    },
  });
  await assert.rejects(
    writer.write('/blocks/' + rid, { paragraph: { rich_text: [] } }),
    (e) => e instanceof NotionWriteError && e.uncertain
  );
  assert.equal(calls, 1);
  await assert.rejects(
    writer.write('https://evil.invalid', {}),
    /invalid-write-path/
  );
  assert.equal(calls, 1);
});
test('blocked and ordinary 429 never blindly retry a write', async () => {
  for (const blocked of [true, false]) {
    let calls = 0,
      advice;
    const writer = createNotionPageWriter('synthetic-only', {
      request: async () => {
        calls++;
        return new Response(
          JSON.stringify({
            additional_data: {
              rate_limit_reason: blocked
                ? 'public_api_request_blocked'
                : 'public_api_connection_rate_limit',
            },
          }),
          { status: 429, headers: { 'retry-after': '60' } }
        );
      },
      onRateLimit: async (value) => {
        advice = value;
      },
    });
    await assert.rejects(
      writer.write('/blocks/' + rid, {}),
      (e) => e instanceof NotionRateError && e.blocked === blocked
    );
    assert.equal(calls, 1);
    assert.equal(advice.blocked, blocked);
  }
});
