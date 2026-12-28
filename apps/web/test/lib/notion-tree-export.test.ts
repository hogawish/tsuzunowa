import { strFromU8, unzipSync } from 'fflate';
import { expect, it, vi } from 'vitest';

import type { PageExportSnapshot, RichTextContent } from '@colanode/core';
import { previewNotionZip } from '@colanode/ui/lib/notion-import';
import { buildNotionTreeZip } from '@colanode/ui/lib/notion-tree-export';

const item = (
  id: string,
  kind: PageExportSnapshot['kind'] = 'page'
): PageExportSnapshot => ({
  id,
  name: '同名',
  kind,
  content: null,
  children: [],
  files: [],
  nextOffset: null,
});
const body = (id: string, text: string): RichTextContent => ({
  type: 'rich_text' as const,
  blocks: {
    [`${id}-text`]: {
      id: `${id}-text`,
      parentId: id,
      type: 'paragraph',
      index: 'a0',
      content: [{ type: 'text', text }],
    },
  },
});
const url = (id: string) => `http://localhost/workspace/${id}`;

it('exports the real hierarchy, all paginated database records, body images and rewritten links without filename collisions', async () => {
  const root = item('root'),
    child = item('child'),
    grandchild = item('grandchild'),
    db = item('db', 'database');
  root.children = [child, db];
  child.children = [grandchild];
  root.content = body('root', 'Root text');
  root.content.blocks['root-text']!.content = [
    {
      type: 'text',
      text: 'To grandchild',
      marks: [
        { type: 'link', attrs: { href: url('grandchild') + '#block=target' } },
      ],
    },
  ];
  root.content.blocks.shared = {
    id: 'shared',
    type: 'paragraph',
    parentId: 'root',
    index: 'a1',
    content: [
      {
        type: 'text',
        text: 'Shared-reader link',
        marks: [
          {
            type: 'link',
            attrs: {
              href: 'http://localhost/workspace/shared/grandchild#block=target',
            },
          },
        ],
      },
    ],
  };
  grandchild.content = body('grandchild', 'Nested 日本語');
  const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 5, 255]);
  grandchild.files = [
    { id: 'photo', name: 'image.png', subtype: 'image', mimeType: 'image/png' },
  ];
  grandchild.content.blocks.photo = {
    id: 'photo',
    type: 'file',
    parentId: 'grandchild',
    index: 'a1',
    attrs: { imageAlign: 'right', imageWidth: '240px' },
  };
  db.fields = {
    status: {
      id: 'status',
      name: 'Status',
      type: 'select',
      index: 'a0',
      options: {
        done: { id: 'done', name: 'Done', color: 'green', index: 'a0' },
      },
    },
  };
  const records = Array.from({ length: 201 }, (_, i) => {
    const record = item(`r${String(i).padStart(3, '0')}`, 'record');
    record.values = { status: { type: 'string', value: 'done' } };
    record.content = body(record.id, 'Text, "quoted"\nline ' + i);
    return record;
  });
  db.children = records.slice(0, 200);
  db.nextOffset = 200;
  const items = new Map(
    [root, child, grandchild, db, ...records].map((entry) => [entry.id, entry])
  );
  const read = vi.fn(async (id: string, offset: number) =>
    offset === 200
      ? { ...db, children: records.slice(200), nextOffset: null }
      : items.get(id)!
  );
  const resolveImage = vi.fn().mockResolvedValue(new Blob([png]));
  const result = await buildNotionTreeZip('root', {
    read,
    resolveImage,
    sourceUrl: url,
  });
  const files = unzipSync(result.bytes),
    names = Object.keys(files);
  expect(result.count).toBe(205);
  expect(read).toHaveBeenCalledWith('db', 200, undefined);
  expect(names.filter((name) => name.endsWith('.html'))).toHaveLength(204);
  expect(names.filter((name) => name.endsWith('.csv'))).toHaveLength(1);
  const grandchildPath = result.paths.get('grandchild')!;
  expect(grandchildPath).toBe('notion-export/同名/同名/同名.html');
  const rootHtml = strFromU8(files[result.paths.get('root')!]!);
  const parsed = new DOMParser().parseFromString(rootHtml, 'text/html');
  const link = parsed.querySelector('a')!.getAttribute('href')!;
  expect(decodeURIComponent(link)).toBe('同名/同名/同名.html#block-target');
  const shared = Array.from(parsed.querySelectorAll('a')).find(
    (anchor) => anchor.textContent === 'Shared-reader link'
  );
  expect(shared?.getAttribute('href')).toBe(link);
  const csvPath = result.paths.get('db')!;
  const csv = strFromU8(files[csvPath]!);
  expect(csv).toContain('"Status","Body","Body page"');
  expect(csv).toContain('"Done"');
  expect(csv).toContain('Text, ""quoted""\nline 200');
  expect(csv).toContain(encodeURIComponent('同名 (201).html'));
  const imagePath = names.find((name) => name.endsWith('.png'))!;
  expect(files[imagePath]).toEqual(png);
  expect(resolveImage).toHaveBeenCalledExactlyOnceWith('photo', undefined);
  const grandchildHtml = new DOMParser().parseFromString(
    strFromU8(files[grandchildPath]!),
    'text/html'
  );
  expect(grandchildHtml.querySelector('img')?.getAttribute('src')).toBe(
    'assets/grandchild-file-001-image.png'
  );
  const image = grandchildHtml.querySelector('img');
  expect(image?.dataset.imageAlign).toBe('right');
  expect(image?.style.width).toBe('240px');
  expect(names.every((name) => !name.split('/').includes('..'))).toBe(true);
}, 20000);

it('fails before producing a partial archive if a child becomes inaccessible, and never fetches its images', async () => {
  const root = item('root');
  root.children = [item('removed')];
  const resolveImage = vi.fn();
  await expect(
    buildNotionTreeZip('root', {
      read: async (id) => {
        if (id === 'removed') throw new Error('Access removed');
        return root;
      },
      resolveImage,
      sourceUrl: url,
    })
  ).rejects.toThrow('Access removed');
  expect(resolveImage).not.toHaveBeenCalled();
});

it('rejects stuck pagination instead of silently repeating or truncating records', async () => {
  const root = item('root');
  root.nextOffset = 200;
  await expect(
    buildNotionTreeZip('root', {
      read: async () => root,
      resolveImage: vi.fn(),
      sourceUrl: url,
    })
  ).rejects.toThrow('pagination');
});

it('does not follow outside linked databases or cycles, and preserves safe formatting and row text', async () => {
  const root = item('root');
  root.children = [root];
  root.content = {
    type: 'rich_text',
    blocks: {
      a: {
        id: 'a',
        type: 'paragraph',
        parentId: 'root',
        index: 'a0',
        attrs: { blockBackground: 'yellow' },
        content: [
          {
            type: 'text',
            text: '<safe>',
            marks: [
              { type: 'bold' },
              { type: 'link', attrs: { href: 'javascript:alert(1)' } },
            ],
          },
        ],
      },
      b: {
        id: 'b',
        type: 'database',
        parentId: 'root',
        index: 'a1',
        attrs: { sourceDatabaseId: 'private-db' },
      },
    },
  };
  const read = vi.fn(async () => root);
  const result = await buildNotionTreeZip('root', {
    read,
    resolveImage: vi.fn(),
    sourceUrl: url,
  });
  expect(read).toHaveBeenCalledOnce();
  const files = unzipSync(result.bytes);
  const html = strFromU8(files[Object.keys(files)[0]!]!);
  expect(html).not.toContain('javascript:');
  expect(html).toContain('&lt;safe&gt;');
  expect(html).toContain('<strong');
  expect(html).toContain('http://localhost/workspace/private-db');
  expect(html).toContain('background-color:');
});

it('bundles direct external image previews while keeping Drive embeds as source links', async () => {
  const root = item('root');
  root.content = {
    type: 'rich_text',
    blocks: {
      image: {
        id: 'image',
        type: 'paragraph',
        parentId: 'root',
        index: 'a0',
        attrs: {
          externalRef: {
            version: 1,
            provider: 'direct-image',
            sourceUrl: 'https://example.com/picture.png',
          },
        },
      },
      drive: {
        id: 'drive',
        type: 'paragraph',
        parentId: 'root',
        index: 'a1',
        attrs: {
          externalRef: {
            version: 1,
            provider: 'drive',
            sourceUrl: 'https://drive.google.com/file/d/example/view',
            fileId: 'example',
          },
        },
      },
    },
  };
  const fetch = vi.fn().mockResolvedValue({
    ok: true,
    blob: async () => new Blob(['png'], { type: 'image/png' }),
  });
  vi.stubGlobal('fetch', fetch);
  const result = await buildNotionTreeZip('root', {
    read: async () => root,
    resolveImage: vi.fn(),
    sourceUrl: url,
  });
  const files = unzipSync(result.bytes);
  expect(Object.keys(files).some((name) => name.endsWith('.png'))).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith(
    'https://example.com/picture.png',
    expect.anything()
  );
  expect(
    strFromU8(
      files[Object.keys(files).find((name) => name.endsWith('.html'))!]!
    )
  ).toContain('https://drive.google.com/file/d/example/view');
});

it('keeps where text and files are aligned, through an import as well', async () => {
  const page = { ...item('page'), name: 'Page' };
  const line = (
    id: string,
    parentId: string,
    index: string,
    textAlign?: string
  ) => ({
    id,
    type: 'paragraph',
    parentId,
    index,
    ...(textAlign && { attrs: { textAlign } }),
    content: [{ type: 'text', text: id }],
  });
  const block = (
    type: string,
    id: string,
    parentId: string,
    index: string
  ) => ({
    id,
    type,
    parentId,
    index,
  });
  page.content = {
    type: 'rich_text',
    blocks: {
      middle: line('middle', 'page', 'a0', 'center'),
      title: { ...line('title', 'page', 'a1', 'right'), type: 'heading2' },
      usual: line('usual', 'page', 'a2'),
      list: block('bulletList', 'list', 'page', 'a3'),
      entry: block('listItem', 'entry', 'list', 'a0'),
      bullet: line('bullet', 'entry', 'a0', 'center'),
      clip: {
        ...block('file', 'clip', 'page', 'a4'),
        attrs: { imageAlign: 'right' },
      },
    },
  };
  page.files = [
    { id: 'clip', name: 'clip.mp4', subtype: 'video', mimeType: 'video/mp4' },
  ];
  const { bytes, paths } = await buildNotionTreeZip('page', {
    read: async () => page,
    resolveImage: async () => new Blob(['clip']),
    sourceUrl: url,
  });
  const html = new DOMParser().parseFromString(
    strFromU8(unzipSync(bytes)[paths.get('page')!]!),
    'text/html'
  );
  const alignOf = (id: string) =>
    html.getElementById('block-' + id)!.style.textAlign;
  expect(['middle', 'title', 'clip'].map(alignOf)).toEqual([
    'center',
    'right',
    'right',
  ]);
  expect(['usual', 'bullet'].map(alignOf)).not.toContain('center');
  const [middle, title, usual, , clip] = previewNotionZip(bytes).items[0]!.body;
  expect(middle!.attrs).toMatchObject({ textAlign: 'center' });
  expect(title).toMatchObject({
    type: 'heading2',
    attrs: { textAlign: 'right' },
  });
  expect(usual!.attrs?.textAlign).toBeUndefined();
  expect(clip!.attrs).toMatchObject({ imageAlign: 'right' });
});

it('writes the original of a value its column could not convert', async () => {
  const db = item('prices', 'database');
  db.fields = {
    amount: {
      id: 'amount',
      name: 'Price',
      type: 'number',
      index: 'a0',
      previous: [{ id: 'price', type: 'text' }],
    },
  };
  const rows = ['about 5', '1,234'].map((value, index) => {
    const row = item(`price-${index}`, 'record');
    row.values = { price: { type: 'text', value } };
    if (index === 1) row.values.amount = { type: 'number', value: 1234 };
    return row;
  });
  db.children = rows;
  const items = new Map([db, ...rows].map((entry) => [entry.id, entry]));
  const { bytes } = await buildNotionTreeZip('prices', {
    read: async (id) => items.get(id)!,
    resolveImage: vi.fn(),
    sourceUrl: url,
  });
  const files = unzipSync(bytes);
  const csv = strFromU8(
    files[Object.keys(files).find((name) => name.endsWith('.csv'))!]!
  );
  expect(csv).toContain('about 5');
  expect(csv).toMatch(/1234/);
  expect(csv).not.toContain('1,234');
});

it('brings the image icon of a container back from its own ZIP', async () => {
  const icon = '01jhzbza2kpyfc2qerwxx8vm06av';
  const root = item('root');
  root.content = {
    type: 'rich_text',
    blocks: {
      box: {
        id: 'box',
        type: 'blockquote',
        parentId: 'root',
        index: 'a0',
        attrs: { container: true, icon },
      },
      inside: {
        id: 'inside',
        type: 'paragraph',
        parentId: 'box',
        index: 'a0',
        content: [{ type: 'text', text: 'Inside' }],
      },
    },
  };
  const resolveIcon = vi.fn(
    async () =>
      new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' })
  );
  const { bytes } = await buildNotionTreeZip('root', {
    read: async () => root,
    resolveImage: async () => new Blob(),
    resolveIcon,
    sourceUrl: url,
  });
  expect(resolveIcon).toHaveBeenCalledTimes(1);
  const plan = previewNotionZip(bytes);
  const box = plan.items
    .flatMap(({ body }) => body)
    .find((block) => block.type === 'blockquote')!;
  expect(box.attrs?.container).toBe(true);
  expect(plan.files[String(box.attrs?.importIconPath)]).toEqual(
    new Uint8Array([137, 80, 78, 71])
  );
  expect(box.content).toHaveLength(1);
  expect(plan.attachments).toEqual([]);
});

it('writes what a rollup shows to this reader, and leaves the cell empty without a result', async () => {
  const db = item('db', 'database');
  const seen = item('seen', 'record');
  const closed = item('closed', 'record');
  db.fields = {
    total: { id: 'total', type: 'rollup', name: 'Total', index: 'a0' },
  };
  db.children = [seen, closed];
  const settings = {
    aggregation: 'sum',
    relationFieldId: 'tasks',
    targetFieldId: 'hours',
  } as const;
  const late = { ...closed, id: 'late', name: 'Late' };
  db.children.push(late);
  late.rollups = { total: { status: 'calculating', ...settings } };
  seen.rollups = { total: { status: 'ready', value: 74.5, ...settings } };
  closed.rollups = {};
  const items = new Map(
    [db, seen, closed, late].map((node) => [node.id, node])
  );
  const { bytes } = await buildNotionTreeZip('db', {
    sourceUrl: url,
    read: async (id) => items.get(id)!,
    resolveImage: vi.fn(),
  });
  const files = unzipSync(bytes);
  const csv = Object.entries(files).find(([name]) => name.endsWith('.csv'))!;
  const [, first, second, third] = strFromU8(csv[1]).split('\n');
  expect(first).toContain('74.5');
  expect(second).toContain(`"同名","","",`);
  expect(third).toContain('Calculating');
});
