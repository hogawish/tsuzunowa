import { strToU8, zipSync } from 'fflate';
import { marked } from 'marked';
import { afterEach, expect, it, vi } from 'vitest';

import { buildEditorContent } from '@colanode/client/lib';
import { generateFractionalIndex, richTextContentSchema } from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import {
  importNotionPlan,
  notionZipPreviewReport,
  parseNotionCsv,
  previewNotionZip,
} from '@colanode/ui/lib/notion-import';

const archive = (files: Record<string, string | Uint8Array>) =>
  zipSync(
    Object.fromEntries(
      Object.entries(files).map(([key, value]) => [
        key,
        typeof value === 'string' ? strToU8(value) : value,
      ])
    )
  );

it('keeps databases in their confirmed row home ahead of distant ancestors', () => {
  const home = '1'.repeat(32),
    tasks = '2'.repeat(32),
    row = '3'.repeat(32),
    sub = '4'.repeat(32);
  const rowStem = 'Home ' + home + '/Tasks ' + tasks + '/First ' + row;
  for (const folder of [rowStem, 'Home ' + home + '/Unknown row folder']) {
    const plan = previewNotionZip(
      archive({
        ['Home ' + home + '.html']: '<div class="page-body"><p>Home</p></div>',
        ['Home ' + home + '/Tasks ' + tasks + '.csv']: 'Name\nFirst\n',
        [rowStem + '.html']:
          '<table class="properties"><tr class="property-row-text"><th>Owner</th><td>A</td></tr></table><div class="page-body"><div id="' +
          sub +
          '" class="collection-content"><h4>Sub</h4><a href="Sub ' +
          sub +
          '.csv"><code>Sub</code></a><br/></div></div>',
        [folder + '/Sub ' + sub + '.csv']: 'Name\nNote\n',
      })
    );
    const owner = plan.items.find((item) => item.path === rowStem + '.html')!;
    expect(owner.kind).toBe('record');
    expect(
      plan.items.find((item) => item.name === 'Sub' && item.kind === 'database')
        ?.parent
    ).toBe(owner.path);
    expect(
      plan.databaseEmbedDifferences.filter(
        (d) => d.code === 'linked-db-parent-conflict'
      )
    ).toEqual([]);
  }
});

it('preserves a confirmed folder parent and holds duplicate HTML database IDs', () => {
  const owner = '1'.repeat(32),
    other = '2'.repeat(32),
    db = '3'.repeat(32);
  const embed = `<div class="collection-content" id="${db}"><h4>Tasks</h4><a href="Tasks ${db}.html"><code>Tasks</code></a><br/></div>`;
  const files = {
    [`Owner ${owner}.html`]: '<div class="page-body"><p>Owner</p></div>',
    [`Other ${other}.html`]: `<div class="page-body">${embed}</div>`,
    [`Owner ${owner}/Tasks ${db}_all.csv`]: 'Name\nTask\n',
  };
  const plan = previewNotionZip(archive(files));
  expect(plan.items.find((item) => item.kind === 'database')?.parent).toBe(
    `Owner ${owner}.html`
  );
  expect(
    plan.databaseEmbedDifferences.some(
      (d) => d.code === 'linked-db-parent-conflict'
    )
  ).toBe(true);
  const table =
    '<div class="page-body"><table class="collection-content"><tr><th>Name</th></tr><tr><td>Row</td></tr></table></div>';
  const ambiguous = previewNotionZip(
    archive({
      [`A ${db}.html`]: table,
      [`B ${db}.html`]: table,
      [`Other ${other}.html`]: files[`Other ${other}.html`],
    })
  );
  expect(
    ambiguous.databaseEmbedDifferences.some(
      (d) => d.code === 'linked-db-source-ambiguous'
    )
  ).toBe(true);
  expect(
    JSON.stringify(
      ambiguous.items.find((item) => item.path === `Other ${other}.html`)?.body
    )
  ).not.toContain('importTarget');
});

it('preserves nonempty embed filters and unknown descendants instead of consuming them', () => {
  const db = 'a'.repeat(32),
    page = 'b'.repeat(32);
  const base = `<div class="collection-content"><h4>Tasks</h4><a href="Tasks ${db}.html"><code>Tasks</code></a><br/><div><b>Metadata: Filters &amp; Sorts</b><br/>The following filters and sorts are applied to the database<table><tr><th>Property name</th><th>Type</th><th>Condition</th></tr><tr><td>Name</td><td>Filter</td><td></td></tr></table></div></div>`;
  for (const [html, marker] of [
    [
      base.replace('<td></td>', '<td>SECRET-FILTER-CONDITION</td>'),
      'SECRET-FILTER-CONDITION',
    ],
    [
      base.replace(
        'The following filters',
        'Unknown sentinel The following filters'
      ),
      'Unknown sentinel',
    ],
    [
      base.replace('</h4>', '<span>Title sentinel</span></h4>'),
      'Title sentinel',
    ],
    [
      base.replace('</code>', '<span>Link sentinel</span></code>'),
      'Link sentinel',
    ],
  ]) {
    const plan = previewNotionZip(
      archive({
        [`Page ${page}.html`]: `<div class="page-body">${html}</div>`,
        [`Tasks ${db}.csv`]: 'Name\nTask\n',
      })
    );
    const item = plan.items.find((item) => item.kind === 'page')!;
    expect(JSON.stringify(item.body)).toContain(marker);
    expect(JSON.stringify(item.body)).not.toContain('importTarget');
    expect(plan.databaseEmbedDifferences[0]?.code).toBe(
      'linked-db-embed-unread'
    );
  }
});

it('stores canonical origins for real C# filenames but never synthetic rows/inline databases', async () => {
  const a = 'a'.repeat(32),
    b = 'b'.repeat(32),
    c = 'c'.repeat(32);
  const plan = previewNotionZip(
    archive({
      [`C# home ${a}.html`]:
        '<p>Before</p><table class="collection-content"><tr><th>Name</th></tr><tr><td>Inline row</td></tr></table><p>After</p>',
      [`C# home ${a}/C# tasks ${b}_all.csv`]:
        'Name,Status\nC# first,Ready\nSecond,Ready\n',
      [`C# home ${a}/C# tasks ${b}_all/C# first ${c}.md`]: '# C# first\n\nBody',
    })
  );
  const inputs: Record<string, unknown>[] = [];
  vi.stubGlobal('colanode', {
    executeMutation: vi.fn(async (input: Record<string, unknown>) => {
      inputs.push(input);
      return { success: true, output: {} };
    }),
  });
  const onMappings = vi.fn();
  await importNotionPlan(plan, {
    parentId: 'parent',
    workspaceId: 'ws',
    userId: 'user',
    onMappings,
  });
  const attrs = inputs
    .filter((i) => i.type === 'node.create')
    .map(
      (i) => i.attributes as { name: string; metadata?: Record<string, string> }
    );
  expect(attrs.find((a) => a.name === 'C# home')?.metadata).toEqual({
    'notion.id': a,
    'notion.url': 'https://www.notion.so/' + a,
  });
  expect(attrs.find((a) => a.metadata?.['notion.id'] === b)?.metadata).toEqual({
    'notion.id': b,
    'notion.url': 'https://www.notion.so/' + b,
  });
  expect(attrs.find((a) => a.name === 'C# first')?.metadata).toEqual({
    'notion.id': c,
    'notion.url': 'https://www.notion.so/' + c,
  });
  expect(attrs.find((a) => a.name === 'Second')?.metadata).toBeUndefined();
  expect(
    attrs
      .filter((x) => x.metadata)
      .map((x) => x.metadata!['notion.id'])
      .sort()
  ).toEqual([a, b, c]);
  const mappings = onMappings.mock.calls[0]![0] as {
    sourcePath: string;
    sourceId: string | null;
  }[];
  expect(
    mappings.find((m) => m.sourcePath.endsWith('_all.csv'))?.sourceId
  ).toBe(b);
  expect(mappings.find((m) => m.sourcePath.endsWith(`${c}.md`))?.sourceId).toBe(
    c
  );
  expect(
    mappings
      .filter((m) => /#(?:row|inline-db)-\d+$/.test(m.sourcePath))
      .every((m) => m.sourceId === null)
  ).toBe(true);
  expect(
    attrs.find((a) => a.name === 'Notion import')?.metadata
  ).toBeUndefined();
});

it('imports directly into the selected parent while preserving nested records and links', async () => {
  const plan = previewNotionZip(
    archive({
      'Home.html': '<p>Home body</p><a href="Home/Tasks.csv">Tasks</a>',
      'Home/Tasks.csv': 'Name,State\nFirst,Open\n',
      'Home/Tasks/First.html': '<p>Record body</p>',
    })
  );
  const inputs: Record<string, unknown>[] = [];
  vi.stubGlobal('colanode', {
    executeMutation: vi.fn(async (input: Record<string, unknown>) => {
      inputs.push(input);
      return { success: true, output: {} };
    }),
  });
  const onRoot = vi.fn();
  const root = await importNotionPlan(plan, {
    parentId: 'existing',
    workspaceId: 'ws',
    userId: 'user',
    createWrapper: false,
    onRoot,
  });
  const creates = inputs.filter((input) => input.type === 'node.create');
  const find = (name: string) =>
    creates.find(
      (input) => (input.attributes as { name: string }).name === name
    )!;
  const page = find('Home');
  const db = find('Tasks');
  const row = find('First');
  expect(root).toBe('existing');
  expect(onRoot).toHaveBeenCalledWith('existing');
  expect(
    creates.some(
      (input) => (input.attributes as { name: string }).name === 'Notion import'
    )
  ).toBe(false);
  expect(page.attributes).toMatchObject({ parentId: 'existing' });
  expect(db.attributes).toMatchObject({ parentId: page.nodeId });
  expect(row.attributes).toMatchObject({
    parentId: db.nodeId,
    databaseId: db.nodeId,
  });
  expect(
    inputs.every(
      (input) => input.nodeId !== 'existing' && input.documentId !== 'existing'
    )
  ).toBe(true);
  const body = inputs.find(
    (input) =>
      input.type === 'document.update' && input.documentId === row.nodeId
  );
  expect(body).toBeDefined();
  const preview = notionZipPreviewReport(plan, {
    workspaceId: 'ws',
    parentId: 'existing',
    createWrapper: false,
  });
  expect(preview.destination.createWrapper).toBe(false);
});

it('unwraps Notion export envelopes and merges distinct ZIP parts without unpacking body ZIP attachments', () => {
  const bytes = archive({
    'Export-Part-1.zip': archive({
      'Page.html':
        '<p>Parent</p><a href="Page/Child.html">Child</a><a download href="assets/archive.zip">Archive</a>',
      'assets/archive.zip': archive({ 'not-a-page.html': 'Attached ZIP' }),
    }),
    'Export-Part-2.zip': archive({ 'Page/Child.html': '<p>Child</p>' }),
  });
  const plan = previewNotionZip(bytes);
  expect(plan.items.map((item) => item.name)).toEqual(['Page', 'Child']);
  expect(plan.attachments.map((file) => file.name)).toEqual(['archive.zip']);
  expect(plan.items[1]?.parent).toBe('Page.html');
  expect(() =>
    previewNotionZip(
      archive({
        'Part-1.zip': archive({ 'Page.html': 'one' }),
        'Part-2.zip': archive({ 'Page.html': 'two' }),
      })
    )
  ).toThrow('duplicate');
  let nested = archive({ 'Page.html': '<p>Body</p>' });
  for (let i = 0; i < 4; i++) nested = archive({ 'Part.zip': nested });
  expect(() => previewNotionZip(nested)).toThrow('wrapper nesting');
});

it('imports files wrapped in inline spans without repeatedly rewrapping the paragraph', () => {
  const plan = previewNotionZip(
    archive({
      'Page.html':
        '<p>Before <span><a href="assets/movie.mp4">Movie</a></span> After</p><p><span><img src="assets/image.png"></span></p>',
      'assets/movie.mp4': 'video',
      'assets/image.png': 'image',
    })
  );
  expect(plan.attachments.map((file) => file.subtype)).toEqual([
    'video',
    'image',
  ]);
  expect(JSON.stringify(plan.items[0]?.body)).toContain('Before');
  expect(JSON.stringify(plan.items[0]?.body)).toContain('After');
});

it('keeps self/backlinks and repeated page references as links, placing only owned children once', () => {
  const plan = previewNotionZip(
    archive({
      'Page.html':
        '<a href="Page.html#block">Self</a><p>Before <span><a href="Page.html">Inline</a></span> After</p><a href="Page/Child.html">Child</a><a href="Page/Child.html">Again</a>',
      'Page/Child.html': '<a href="../Page.html">Parent</a><p>Child body</p>',
    })
  );
  expect(plan.items[0]!.body.map((node) => node.type)).toEqual([
    'paragraph',
    'paragraph',
    'page',
    'paragraph',
  ]);
  expect(plan.items[1]!.body.map((node) => node.type)).toEqual([
    'paragraph',
    'paragraph',
  ]);
  expect(JSON.stringify(plan.items[0]!.body[1])).toContain('Before');
  expect(JSON.stringify(plan.items[0]!.body[1])).toContain('import:Page.html');
});

it('isolates migration Markdown from editor plugins installed on the global marked parser', () => {
  const previous = { ...marked.defaults };
  marked.use({
    extensions: [
      {
        name: 'taskList',
        level: 'block',
        start: (source) => source.indexOf('QA_TASK'),
        tokenizer: (source) =>
          source.startsWith('QA_TASK')
            ? {
                type: 'taskList',
                raw: 'QA_TASK',
                text: 'Editor-specific token',
              }
            : undefined,
      },
    ],
  });
  try {
    expect(() => marked.parse('QA_TASK')).toThrow('taskList');
    const plan = previewNotionZip(
      archive({ 'Page.md': 'QA_TASK\n\n- [x] Imported task' })
    );
    expect(JSON.stringify(plan.items[0]?.body)).toContain('QA_TASK');
    expect(JSON.stringify(plan.items[0]?.body)).toContain('Imported task');
  } finally {
    marked.setOptions(previous);
  }
});
it('imports toggle headings from HTML and both Notion Markdown formats, preserving children and links', async () => {
  const plan = previewNotionZip(
    archive({
      'HTML.html':
        '<details><summary><h1><strong>HTML title</strong></h1></summary><p>HTML body</p><details><summary><h2>Nested title</h2></summary><p>Nested body</p></details></details><details><summary>Plain toggle</summary><p>Plain body</p></details>',
      'Legacy.md':
        '### Legacy title {toggle="true"}\n\t[Link](HTML.html)\n\t\n\tBody\n\nAfter',
      'Current.md':
        '<toggle heading="h2">\n**Current title**\n\nCurrent body\n\n<toggle heading="h3">\nNested title\n\nNested body\n</toggle>\n</toggle>\n\nAfter',
    })
  );
  const html = plan.items.find((item) => item.path === 'HTML.html')!.body;
  expect(html[0]?.attrs?.headingLevel).toBe(1);
  expect(html[0]?.content?.[0]?.content?.[0]?.marks?.[0]?.type).toBe('bold');
  expect(html[0]?.content?.[2]?.attrs?.headingLevel).toBe(2);
  expect(html[1]?.attrs?.headingLevel).toBeUndefined();
  const legacy = plan.items.find((item) => item.path === 'Legacy.md')!.body;
  expect(legacy[0]?.attrs?.headingLevel).toBe(3);
  expect(JSON.stringify(legacy[0])).toContain('import:HTML.html');
  expect(legacy[1]?.content?.[0]?.text).toBe('After');
  const current = plan.items.find((item) => item.path === 'Current.md')!.body;
  expect(current[0]?.attrs?.headingLevel).toBe(2);
  expect(current[0]?.content?.[2]?.attrs?.headingLevel).toBe(3);
  expect(current[1]?.content?.[0]?.text).toBe('After');
  const inputs: Record<string, unknown>[] = [];
  Object.defineProperty(window, 'colanode', {
    configurable: true,
    value: {
      executeMutation: vi.fn(async (input: Record<string, unknown>) => {
        inputs.push(input);
        return { success: true };
      }),
    },
  });
  await importNotionPlan(plan, {
    parentId: 'existing',
    workspaceId: 'ws',
    userId: 'user',
  });
  const saved = inputs
    .filter((input) => input.type === 'document.update')
    .map((input) =>
      buildEditorContent(
        input.documentId as string,
        richTextContentSchema.parse(
          new YDoc(input.update as string).getObject()
        )
      )
    );
  expect(saved).toHaveLength(4); // Three imported pages and their wrapper.
  expect(
    saved
      .flatMap((doc) => doc.content ?? [])
      .filter((node) => node.type === 'toggle')
      .map((node) => node.attrs?.headingLevel)
  ).toEqual(expect.arrayContaining([1, 2, 3, undefined]));
});
afterEach(() => vi.unstubAllGlobals());
it('previews hierarchy, quoted multiline CSV, record bodies and exact local images without remote requests', () => {
  const network = vi.fn();
  vi.stubGlobal('fetch', network);
  const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1]);
  const plan = previewNotionZip(
    archive({
      'Export/Hub.html':
        '<header><h1 class="page-title">Hub</h1></header><div class="page-body"><h2>Before</h2><a href="Hub/Tasks.csv">Tasks</a><p>After</p><script>fetch("https://bad.test")</script><img src="https://bad.test/pixel.png"><p><a href="javascript:alert(1)">Unsafe</a></p></div>',
      'Export/Hub/Child.md':
        '# Child\n\n**Bold**\n\n![Photo](../assets/photo.png)',
      'Export/Hub/Tasks.csv':
        'Name,Comment,Body page\r\n"Full row title","one, two\nthree","Tasks/Row.html"\r\n',
      'Export/Hub/Tasks/Row.html':
        '<div class="page-body"><p>Record body</p><img src="../../assets/photo.png"></div>',
      'Export/assets/photo.png': bytes,
    })
  );
  expect(plan.items.map((item) => [item.name, item.kind, item.parent])).toEqual(
    [
      ['Hub', 'page', undefined],
      ['Child', 'page', 'Export/Hub.html'],
      ['Full row title', 'record', 'Export/Hub/Tasks.csv'],
      ['Tasks', 'database', 'Export/Hub.html'],
    ]
  );
  expect(plan.items.find((item) => item.kind === 'record')?.values?.[1]).toBe(
    'one, two\nthree'
  );
  expect(plan.images).toEqual(['Export/assets/photo.png']);
  expect(plan.files['Export/assets/photo.png']).toEqual(bytes);
  const body = JSON.stringify(plan.items[0]?.body);
  expect(body).not.toContain('javascript:');
  expect(body).not.toContain('fetch(');
  expect(network).not.toHaveBeenCalled();
});
it('creates native parent IDs from a flat HTML export without moving linked pages', async () => {
  const teamId = '11111111111111111111111111111111';
  const guideId = '22222222222222222222222222222222';
  const refId = '33333333333333333333333333333333';
  const plan = previewNotionZip(
    archive({
      'Home.html': `<figure id="11111111-1111-1111-1111-111111111111" class="link-to-page"><a href="Team%20${teamId}.html">Team</a></figure>`,
      [`Team ${teamId}.html`]:
        `<figure id="${guideId}" class="link-to-page"><a href="Guide%20${guideId}.html">Guide</a></figure>` +
        `<figure id="${teamId}" class="link-to-page"><a href="Reference%20${refId}.html">Reference</a></figure>`,
      [`Guide ${guideId}.html`]: '<p>Guidance</p>',
      [`Reference ${refId}.html`]: '<p>Separate page</p>',
    })
  );
  const nodes = new Map<string, { id: string; parentId: string }>();
  vi.stubGlobal('colanode', {
    executeMutation: async (input: {
      type: string;
      nodeId: string;
      attributes: { name: string; parentId: string };
    }) => {
      if (input.type === 'node.create') {
        nodes.set(input.attributes.name, {
          id: input.nodeId,
          parentId: input.attributes.parentId,
        });
      }
      return { success: true, output: {} };
    },
  });
  const root = await importNotionPlan(plan, {
    parentId: 'existing',
    workspaceId: 'ws',
    userId: 'user',
  });
  const unresolved = nodes.get('Notion — Parent unresolved');
  expect(unresolved?.parentId).toBe(root);
  expect(nodes.get('Home')?.parentId).toBe(unresolved?.id);
  expect(nodes.get('Team')?.parentId).toBe(nodes.get('Home')?.id);
  expect(nodes.get('Guide')?.parentId).toBe(nodes.get('Team')?.id);
  expect(nodes.get('Reference')?.parentId).toBe(unresolved?.id);
  expect(plan.warnings).toContainEqual(
    expect.stringContaining('Notion — Parent unresolved" (2 total)')
  );
});

it('keeps an archive root separate from an unresolved subtree', () => {
  const plan = previewNotionZip(
    archive({
      'Home.html': '<p>Top level</p>',
      'Home/Guide.html': '<p>Known child</p>',
      'Missing parent/Unplaced.html': '<p>Parent unknown</p>',
      'Missing parent/Unplaced/Nested.html': '<p>Keep this child</p>',
    })
  );
  const items = new Map(plan.items.map((item) => [item.path, item]));

  expect(items.get('Home.html')?.parent).toBeUndefined();
  expect(items.get('Home/Guide.html')?.parent).toBe('Home.html');
  expect(items.get('Missing parent/Unplaced.html')?.parent).toBe(
    '#unresolved-parents'
  );
  expect(items.get('Missing parent/Unplaced/Nested.html')?.parent).toBe(
    'Missing parent/Unplaced.html'
  );
});

it('keeps the surrounding page body when an HTML export contains an inline collection table', () => {
  const plan = previewNotionZip(
    archive({
      'Page.html':
        '<div class="page-body"><p>Before</p><table class="collection-content"><thead><tr><th>Name</th><th>Status</th></tr></thead><tbody><tr><td><a href="Page/Row.html">Row</a></td><td>Ready</td></tr></tbody></table><p>After</p></div>',
      'Page/Row.html': '<div class="page-body"><p>Record body</p></div>',
    })
  );
  const page = plan.items.find((item) => item.path === 'Page.html')!;
  const db = plan.items.find((item) => item.kind === 'database')!;
  const row = plan.items.find((item) => item.kind === 'record')!;
  expect(page.kind).toBe('page');
  expect(db.parent).toBe(page.path);
  expect(page.body.map((node) => node.type)).toEqual([
    'paragraph',
    'database',
    'paragraph',
  ]);
  expect(page.body[1]?.attrs).toEqual({ importTarget: db.path, inline: true });
  expect(JSON.stringify(page.body)).toContain('Before');
  expect(JSON.stringify(page.body)).toContain('After');
  expect(row.parent).toBe(db.path);
  expect(row.name).toBe('Row');
  expect(row.values).toEqual(['Row', 'Ready']);
  expect(JSON.stringify(row.body)).toContain('Record body');
});

const booksZip = (
  view: 'full' | 'subset' | 'repeated' | 'columns' | 'unmatched'
) => {
  const owner = 'a'.repeat(32);
  const dune = 'b'.repeat(32);
  const solaris = 'c'.repeat(32);
  const dunePage = `Dune ${dune}.html`;
  const solarisPage = `Solaris ${solaris}.html`;
  const rows = [
    { id: dune, path: dunePage, title: 'Dune', year: '1965' },
    { id: solaris, path: solarisPage, title: 'Solaris', year: '1961' },
  ];
  const table = (id: string, entries: typeof rows, year = true) =>
    `<div id="${id}"><table class="collection-content"><tr><th>Name</th>${year ? '<th>Year</th>' : ''}</tr>` +
    entries
      .map(
        (row) =>
          `<tr id="${row.id}"><td><a href="${encodeURIComponent(row.path)}">${row.title}</a></td>${year ? `<td>${row.year}</td>` : ''}</tr>`
      )
      .join('') +
    '</table></div>';
  const visible =
    view === 'subset'
      ? rows.slice(0, 1)
      : view === 'repeated'
        ? [rows[0]!, rows[0]!]
        : view === 'unmatched'
          ? [
              rows[0]!,
              { ...rows[1]!, id: 'e'.repeat(32), path: 'Missing.html' },
            ]
          : rows;
  return archive({
    'Shelf.html':
      '<p>Reading list</p>' +
      table('d'.repeat(32), visible, view !== 'columns'),
    [`Books ${owner}.csv`]: 'Name,Year\nDune,1965\nSolaris,1961',
    [`Books ${owner}.html`]: table(owner, rows),
    [dunePage]: '<p>Dune body</p>',
    [solarisPage]: '<p>Solaris body</p>',
  });
};

it('writes a linked database block pointing to the sole native database without duplicating its rows', async () => {
  const plan = previewNotionZip(booksZip('full'));
  expect(plan.linkedDatabaseViews).toBe(1);
  expect(plan.linkedDatabaseDifferences).toEqual([]);
  expect(plan.items.filter(({ kind }) => kind === 'record')).toHaveLength(2);

  const executeMutation = vi.fn(async (_input: Record<string, unknown>) => ({
    success: true,
    output: {},
  }));
  vi.stubGlobal('colanode', { executeMutation });
  await importNotionPlan(plan, {
    parentId: 'parent',
    userId: 'user',
    workspaceId: 'ws',
  });

  const calls = executeMutation.mock.calls.map(([input]) => input);
  const created = calls.filter(({ type }) => type === 'node.create');
  const attributes = (input: Record<string, unknown>) =>
    input.attributes as { type: string; name?: string; databaseId?: string };
  const databases = created.filter(
    (node) => attributes(node).type === 'database'
  );
  expect(databases).toHaveLength(1);
  const databaseId = databases[0]!.nodeId;
  const records = created.filter((node) => attributes(node).type === 'record');
  expect(records.map((row) => attributes(row).databaseId)).toEqual([
    databaseId,
    databaseId,
  ]);
  expect(records.map((row) => attributes(row).name).sort()).toEqual([
    'Dune',
    'Solaris',
  ]);
  const shelfId = created.find(
    (node) => attributes(node).name === 'Shelf'
  )?.nodeId;
  const document = calls.find(
    ({ type, documentId }) =>
      type === 'document.update' && documentId === shelfId
  )!;
  const saved = richTextContentSchema.parse(
    new YDoc(document.update as string).getObject()
  );
  const editor = buildEditorContent(shelfId as string, saved);
  const view = editor.content?.find(({ type }) => type === 'database');
  expect(view?.attrs).toMatchObject({
    inline: true,
    sourceDatabaseId: databaseId,
  });
  expect(view?.attrs?.id).not.toBe(databaseId);
  expect(JSON.stringify(saved)).not.toMatch(/importTarget|importLinkedView/);
  const duneId = records.find(
    (node) => attributes(node).name === 'Dune'
  )?.nodeId;
  const dune = calls.find(
    ({ type, documentId }) =>
      type === 'document.update' && documentId === duneId
  )!;
  expect(JSON.stringify(new YDoc(dune.update as string).getObject())).toContain(
    'Dune body'
  );
});

it.each([
  ['subset', 'linked-db-row-coverage', 1],
  ['repeated', 'linked-db-row-coverage', 2],
  ['columns', 'linked-db-columns', 2],
  ['unmatched', 'linked-db-row-owners', 2],
] as const)(
  'keeps a %s table as exported and reports the reason',
  (view, code, copiedRows) => {
    const plan = previewNotionZip(booksZip(view));
    const copy = plan.items.find(
      ({ kind, parent }) => kind === 'database' && parent === 'Shelf.html'
    )!;
    expect(plan.linkedDatabaseViews).toBe(0);
    expect(
      plan.items.filter(
        ({ kind, parent }) => kind === 'record' && parent === copy.path
      )
    ).toHaveLength(copiedRows);
    expect(plan.items.filter(({ kind }) => kind === 'record')).toHaveLength(
      2 + copiedRows
    );
    const fallback = plan.items.find(
      ({ kind, parent }) => kind === 'record' && parent === copy.path
    );
    expect(JSON.stringify(fallback?.body)).toContain('Open original record');
    const report = notionZipPreviewReport(plan, {
      workspaceId: 'ws',
      parentId: 'parent',
    });
    expect(report.differenceCounts[code]).toBe(1);
    expect(report.differences).toContainEqual({
      code,
      source: { path: 'Shelf.html' },
      setting: 'Embedded table 1',
      message: expect.stringContaining('Copied the exported table'),
    });
  }
);

it('rejects unsafe paths, duplicates and declared oversized decompression before importing', () => {
  expect(() => previewNotionZip(archive({ '../secret.html': 'bad' }))).toThrow(
    'Unsafe'
  );
  expect(() => previewNotionZip(archive({ 'C:/secret.html': 'bad' }))).toThrow(
    'Unsafe'
  );
  expect(() =>
    previewNotionZip(
      archive({ 'same/é.html': 'one', 'same/e\u0301.html': 'two' })
    )
  ).toThrow('duplicate');
  const bytes = archive({ 'Page.html': '<p>Safe</p>' });
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < bytes.length - 46; index++)
    if (view.getUint32(index, true) === 0x02014b50)
      view.setUint32(index + 24, 300 * 1024 * 1024, true);
  expect(() => previewNotionZip(bytes)).toThrow('expands');
  expect(() => parseNotionCsv('Name\n"broken')).toThrow('unterminated');
});
it('creates fresh native nodes and CRDT documents with rewritten page/image IDs and preserves the existing parent', async () => {
  const plan = previewNotionZip(
    archive({
      'Page.html':
        '<p>Before</p><a href="Page/DB.csv">DB</a><p>After</p><img src="assets/p.png">',
      'Page/DB.csv': 'Name,State\nRow,Ready\n',
      'assets/p.png': new Uint8Array([137, 80, 78, 71]),
    })
  );
  const inputs: Record<string, unknown>[] = [];
  const executeMutation = vi.fn(async (input: Record<string, unknown>) => {
    inputs.push(input);
    return { success: true, output: { id: 'image-new' } };
  });
  Object.defineProperty(window, 'colanode', {
    configurable: true,
    value: {
      executeMutation,
      saveTempFile: vi.fn(async () => ({ id: 'temp-new' })),
    },
  });
  const root = await importNotionPlan(plan, {
    parentId: 'existing',
    workspaceId: 'ws',
    userId: 'user',
  });
  const creates = inputs.filter((input) => input.type === 'node.create');
  expect(creates).toHaveLength(5); // wrapper, page, database, default view, row
  const database = creates
    .map(
      (input) =>
        input.attributes as {
          type: string;
          fields?: Record<string, { index: string }>;
        }
    )
    .find((attrs) => attrs.type === 'database')!;
  const indexes = Object.values(database.fields!).map((field) => field.index);
  expect(indexes).toEqual(['a0']);
  expect(() => generateFractionalIndex(indexes.at(-1)!, null)).not.toThrow();
  expect(creates.every((input) => input.nodeId !== 'existing')).toBe(true);
  const document = inputs.find((input) => input.type === 'document.update')!;
  const ydoc = new YDoc(document.update as string);
  const content = richTextContentSchema.parse(ydoc.getObject());
  const editor = buildEditorContent(document.documentId as string, content);
  expect(editor.content?.map((node) => node.type)).toEqual([
    'paragraph',
    'database',
    'paragraph',
    'file',
  ]);
  expect(editor.content?.at(-1)?.attrs?.id).toBe('image-new');
  expect(JSON.stringify(content)).not.toContain('importTarget');
  expect(root).not.toBe('existing');
});
it('saves imported columns with the original order, image placement and rewritten link', async () => {
  const plan = previewNotionZip(
    archive({
      'Page.html': [
        '<p>Before</p>',
        '<div class="column-list">',
        '<!-- export marker -->',
        '<div class="column"><h2>Left heading</h2><p>Left body</p></div>',
        '<div class="column"><p>Right <a href="Page/Child.html">child</a></p><img src="assets/p.png"></div>',
        '</div>',
        '<div data-type="column_list">',
        '<div data-type="column"><p>One</p></div>',
        '<div data-type="column"></div>',
        '<div data-type="column"><p>Three</p></div>',
        '</div>',
        '<p>After</p>',
      ].join(''),
      'Page/Child.html': '<p>Child body</p>',
      'assets/p.png': new Uint8Array([137, 80, 78, 71]),
    })
  );
  const inputs: Record<string, unknown>[] = [];
  Object.defineProperty(window, 'colanode', {
    configurable: true,
    value: {
      executeMutation: vi.fn(async (input: Record<string, unknown>) => {
        inputs.push(input);
        return { success: true, output: { id: 'image-new' } };
      }),
      saveTempFile: vi.fn(async () => ({ id: 'temp-new' })),
    },
  });
  await importNotionPlan(plan, {
    parentId: 'existing',
    workspaceId: 'ws',
    userId: 'user',
  });
  const document = inputs.find((input) => input.type === 'document.update')!;
  const saved = new YDoc(document.update as string);
  const content = richTextContentSchema.parse(saved.getObject());
  const editor = buildEditorContent(document.documentId as string, content);
  expect(editor.content?.map((node) => node.type)).toEqual([
    'paragraph',
    'columnList',
    'columnList',
    'paragraph',
  ]);
  const two = editor.content![1]!.content!;
  const three = editor.content![2]!.content!;
  expect(
    two.map((column) => column.content?.map((block) => block.type))
  ).toEqual([
    ['heading2', 'paragraph'],
    ['paragraph', 'file'],
  ]);
  expect(two[0]?.content?.map((node) => node.content?.[0]?.text)).toEqual([
    'Left heading',
    'Left body',
  ]);
  expect(two[1]?.content?.[1]?.attrs?.id).toBe('image-new');
  const child = inputs.find(
    (input) =>
      (input.attributes as { name?: string } | undefined)?.name === 'Child'
  );
  expect(two[1]?.content?.[0]?.content?.[1]?.marks?.[0]?.attrs?.href).toContain(
    String(child!.nodeId)
  );
  expect(
    three.map((column) => column.content?.[0]?.content?.[0]?.text)
  ).toEqual(['One', undefined, 'Three']);
});

it.each([
  ['25%', '75%', [0.5, 1.5], false],
  ['62.5%', '37.5%', [1.25, 0.75], false],
  ['300px', '100px', [1.5, 0.5], false],
  ['25%', '', [0.5, 1.5], false],
  ['50%', '50%', [undefined, undefined], false],
  ['49.99%', '50.01%', [undefined, undefined], false],
  ['', '', [undefined, undefined], false],
  ['25%', '300px', [undefined, undefined], true],
  ['calc(10% + 1px)', '75%', [undefined, undefined], true],
  ['100%', '', [undefined, undefined], true],
])(
  'imports columns of %s and %s as wide as they were',
  async (left, right, widths, warned) => {
    const column = (width: string, name: string) =>
      `<div${width && ` style="width:${width}"`} class="column"><p>${name}</p></div>`;
    const plan = previewNotionZip(
      archive({
        'Page.html': `<div class="column-list">${column(left, 'Left')}${column(right, 'Right')}</div>`,
      })
    );
    const inputs: Record<string, unknown>[] = [];
    Object.defineProperty(window, 'colanode', {
      configurable: true,
      value: {
        executeMutation: vi.fn(async (input: Record<string, unknown>) => {
          inputs.push(input);
          return { success: true, output: {} };
        }),
      },
    });
    const report = await importNotionPlan(plan, {
      parentId: 'existing',
      workspaceId: 'ws',
      userId: 'user',
    });
    const document = inputs.find((input) => input.type === 'document.update')!;
    const { blocks } = richTextContentSchema.parse(
      new YDoc(document.update as string).getObject()
    );
    const columns = Object.values(blocks)
      .filter(({ type }) => type === 'column')
      .sort((a, b) => (a.index < b.index ? -1 : 1));
    expect(columns.map(({ attrs }) => attrs?.width)).toEqual(widths);
    expect(
      JSON.stringify([plan, report]).includes('Custom column widths')
    ).toBe(warned);
  }
);

it('retains an inspectable partial root on failure and does not automatically delete or overwrite anything', async () => {
  const plan = previewNotionZip(archive({ 'Page.html': '<p>Body</p>' }));
  const onRoot = vi.fn();
  const mutation = vi
    .fn()
    .mockResolvedValueOnce({ success: true, output: {} })
    .mockResolvedValue({ success: false, error: { message: 'No permission' } });
  Object.defineProperty(window, 'colanode', {
    configurable: true,
    value: { executeMutation: mutation },
  });
  await expect(
    importNotionPlan(plan, {
      parentId: 'existing',
      workspaceId: 'ws',
      userId: 'user',
      onRoot,
    })
  ).rejects.toThrow('No permission');
  expect(onRoot).toHaveBeenCalledOnce();
  expect(
    mutation.mock.calls.every(([input]) => input.type === 'node.create')
  ).toBe(true);
});

it('keeps the exported ZIP table row order even when record HTML files occur in a different order', async () => {
  const plan = previewNotionZip(
    archive({
      'Tasks/Alpha.html': '<p>Alpha body</p>',
      'Tasks/Bravo.html': '<p>Bravo body</p>',
      'Tasks.csv': 'Name,Status,Priority\nBravo,In progress,3\nAlpha,Done,1\n',
    })
  );
  const executeMutation = vi.fn(async (_: Record<string, unknown>) => ({
    success: true,
    output: {},
  }));
  Object.defineProperty(window, 'colanode', {
    configurable: true,
    value: { executeMutation },
  });
  await importNotionPlan(plan, {
    parentId: 'existing',
    workspaceId: 'ws',
    userId: 'user',
  });
  const creates = executeMutation.mock.calls.flatMap(([input]) =>
    input.type === 'node.create'
      ? [
          {
            id: input.nodeId,
            attributes: input.attributes as Record<string, unknown>,
          },
        ]
      : []
  );
  const view = creates.find(
    ({ attributes }) => attributes.type === 'database_view'
  )!.attributes;
  const recordId = (name: string) =>
    creates.find(
      ({ attributes }) =>
        attributes.type === 'record' && attributes.name === name
    )!.id;
  expect(view.manualSort).toBe(true);
  expect(view.manualRowOrder).toEqual([recordId('Bravo'), recordId('Alpha')]);
});

it.each(['html', 'md'])(
  'matches _all CSV rows to the ID-bearing subpage folder (%s)',
  async (extension) => {
    const database = 'Tasks aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const csv = database + '_all.csv';
    const row =
      database + '/Alpha bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.' + extension;
    const plan = previewNotionZip(
      archive({
        [csv]: 'Name,Status\nAlpha,Ready\n',
        [row]:
          extension === 'html'
            ? '<div class="page-body"><p>Saved row body</p></div>'
            : '# Alpha\n\nSaved row body',
      })
    );
    const records = plan.items.filter((item) => item.kind === 'record');
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ path: row, parent: csv });
    expect(JSON.stringify(records[0]?.body)).toContain('Saved row body');
    expect(plan.items.filter((item) => item.path === row)).toHaveLength(1);

    const executeMutation = vi.fn(async (_: Record<string, unknown>) => ({
      success: true,
      output: {},
    }));
    Object.defineProperty(window, 'colanode', {
      configurable: true,
      value: { executeMutation },
    });
    await importNotionPlan(plan, {
      parentId: 'existing',
      workspaceId: 'ws',
      userId: 'user',
    });
    const record = executeMutation.mock.calls
      .map(([mutation]) => mutation)
      .find(
        (mutation) =>
          mutation.type === 'node.create' &&
          (mutation.attributes as { type: string }).type === 'record'
      );
    expect(record).toBeDefined();
    const update = executeMutation.mock.calls
      .map(([mutation]) => mutation)
      .find(
        (mutation) =>
          mutation.type === 'document.update' &&
          mutation.documentId === record?.nodeId
      );
    expect(update).toBeDefined();
    expect(
      JSON.stringify(new YDoc(update!.update as string).getObject())
    ).toContain('Saved row body');
  }
);

it('keeps both candidate bodies when the _all and ID-bearing folders conflict', () => {
  const database = 'Tasks aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const plan = previewNotionZip(
    archive({
      [database + '_all.csv']: 'Name,Status\nAlpha,Ready\n',
      [database + '/Alpha bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.html']:
        '<p>Original body A</p>',
      [database + '_all/Alpha cccccccccccccccccccccccccccccccc.html']:
        '<p>Original body B</p>',
    })
  );
  const record = plan.items.find((item) => item.kind === 'record');
  expect(record?.body).toEqual([]);
  expect(
    plan.items.filter(
      (item) =>
        item.kind === 'page' &&
        JSON.stringify(item.body).includes('Original body')
    )
  ).toHaveLength(2);
});

it('keeps the rows and columns a view hid, after those it showed', () => {
  const stem = 'Tasks aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const { items } = previewNotionZip(
    archive({
      [stem + '.csv']: 'Name,Size\nSecond,2\nFirst,1\n',
      [stem + '_all.csv']:
        'Name,Extra,Size\nFirst,a,1\nHidden,b,3\nSecond,c,2\n',
    })
  );
  expect(items.filter(({ kind }) => kind === 'database')).toHaveLength(1);
  expect(items.find(({ kind }) => kind === 'database')!.columns).toEqual([
    'Name',
    'Size',
    'Extra',
  ]);
  expect(
    items.filter(({ kind }) => kind === 'record').map(({ values }) => values)
  ).toEqual([
    ['Second', '2', 'c'],
    ['First', '1', 'a'],
    ['Hidden', '3', 'b'],
  ]);
});

it('uses a database HTML companion and _all CSV as one database', () => {
  const database = 'Tasks aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const row = database + '/Alpha bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.html';
  const plan = previewNotionZip(
    archive({
      [database + '.html']:
        '<table class="collection-content"><tr><th>Name</th><th>Status</th></tr>' +
        '<tr><td>Alpha</td><td>Ready</td></tr></table>',
      [database + '_all.csv']: 'Name,Status\nAlpha,Ready\n',
      [row]: '<p>Companion body</p>',
    })
  );
  expect(plan.items.filter((item) => item.kind === 'database')).toHaveLength(1);
  const record = plan.items.find((item) => item.kind === 'record');
  expect(record).toMatchObject({ path: row, parent: database + '.html' });
  expect(JSON.stringify(record?.body)).toContain('Companion body');
});

it('restores a folded inline CSV with its HTML companion and links the view to it', () => {
  const block = '2'.repeat(32);
  const database = '3'.repeat(32);
  const rowId = '4'.repeat(32);
  const stem = 'Cuts/Untitled ' + block + '_Shots ' + database;
  const companion = stem + '.html';
  const row = 'Cuts/Untitled/Shots/Shot A ' + rowId + '.html';
  const href = row.split('/').map(encodeURIComponent).join('/');
  const plan = previewNotionZip(
    archive({
      [stem + '_all.csv']: 'Name,State\nShot A,Red',
      [companion]: '<p>Database notes</p>',
      'Cuts.html':
        '<p>Notes</p><div id="' +
        block +
        '">' +
        '<table class="collection-content"><tr><th>Name</th><th>State</th></tr>' +
        '<tr id="' +
        rowId +
        '"><td><a href="' +
        href +
        '">Shot A</a></td><td>Red</td></tr></table></div>',
      [row]: '<p>Original row body</p>',
    })
  );
  expect(plan.items.filter((item) => item.kind === 'database')).toHaveLength(1);
  expect(plan.items.filter((item) => item.kind === 'record')).toHaveLength(1);
  const record = plan.items.find((item) => item.path === row);
  expect(record).toMatchObject({ kind: 'record', parent: companion });
  expect(JSON.stringify(record?.body)).toContain('Original row body');
  expect(plan.linkedDatabaseViews).toBe(1);
  expect(
    JSON.stringify(plan.items.find((item) => item.path === 'Cuts.html')?.body)
  ).toContain(companion);
});

it.each(['unconfirmed', 'folded', 'ordinary', 'contradictory'] as const)(
  'does not create an extra database for an inline folder collision with %s ownership',
  (owner) => {
    const foldedId = '3'.repeat(32);
    const ordinaryId = '5'.repeat(32);
    const rowId = '4'.repeat(32);
    const folded =
      'Cuts/Untitled ' + '2'.repeat(32) + '_Shots ' + foldedId + '.csv';
    const ordinary = 'Cuts/Untitled/Shots ' + ordinaryId + '.csv';
    const row = 'Cuts/Untitled/Shots/Shot A ' + rowId + '.html';
    const href = row.split('/').map(encodeURIComponent).join('/');
    const ownerId =
      owner === 'folded'
        ? foldedId
        : owner === 'unconfirmed'
          ? '6'.repeat(32)
          : ordinaryId;
    const viewRowId = owner === 'contradictory' ? '7'.repeat(32) : rowId;
    const plan = previewNotionZip(
      archive({
        [folded]: 'Name,State\nShot A,Red',
        [ordinary]: 'Name,State\nShot A,Red',
        'Board.html':
          '<p>Board</p><div id="' +
          ownerId +
          '">' +
          '<table class="collection-content"><tr><th>Name</th><th>State</th></tr>' +
          '<tr id="' +
          viewRowId +
          '"><td><a href="' +
          href +
          '">Shot A</a></td><td>Red</td></tr></table></div>',
        [row]: '<p>Original row body</p>',
      })
    );
    const record = plan.items.find((item) => item.path === row);
    const board = JSON.stringify(
      plan.items.find((item) => item.path === 'Board.html')?.body
    );
    expect(plan.items.filter((item) => item.kind === 'database')).toHaveLength(
      2
    );
    expect(JSON.stringify(record?.body)).toContain('Original row body');
    if (owner === 'unconfirmed' || owner === 'contradictory') {
      expect(record?.kind).toBe('page');
      expect(plan.linkedDatabaseViews).toBe(0);
      expect(board).not.toContain(folded);
      expect(board).not.toContain(ordinary);
      expect(plan.warnings).toContain(
        'An inline database view with unclear ownership was kept as an ordinary table.'
      );
    } else {
      const correct = owner === 'folded' ? folded : ordinary;
      const other = owner === 'folded' ? ordinary : folded;
      expect(record).toMatchObject({ kind: 'record', parent: correct });
      expect(plan.linkedDatabaseViews).toBe(1);
      expect(board).toContain(correct);
      expect(board).not.toContain(other);
    }
  }
);

it.each(['unconfirmed', 'folded'] as const)(
  'does not claim an ID-less exact folder over a folded alias with %s ownership',
  (owner) => {
    const foldedId = '3'.repeat(32);
    const rowId = '4'.repeat(32);
    const folded =
      'Cuts/Untitled ' + '2'.repeat(32) + '_Shots ' + foldedId + '.csv';
    const direct = 'Cuts/Untitled/Shots.csv';
    const row = 'Cuts/Untitled/Shots/Shot A ' + rowId + '.html';
    const href = row.split('/').map(encodeURIComponent).join('/');
    const ownerId = owner === 'folded' ? foldedId : '6'.repeat(32);
    const plan = previewNotionZip(
      archive({
        [folded]: 'Name,State\nShot A,Red',
        [direct]: 'Name,State\nShot A,Red',
        'Board.html':
          '<p>Board</p><div id="' +
          ownerId +
          '">' +
          '<table class="collection-content"><tr><th>Name</th><th>State</th></tr>' +
          '<tr id="' +
          rowId +
          '"><td><a href="' +
          href +
          '">Shot A</a></td><td>Red</td></tr></table></div>',
        [row]: '<p>Original row body</p>',
      })
    );
    const record = plan.items.find((item) => item.path === row);
    const board = JSON.stringify(
      plan.items.find((item) => item.path === 'Board.html')?.body
    );
    expect(plan.items.filter((item) => item.kind === 'database')).toHaveLength(
      2
    );
    expect(JSON.stringify(record?.body)).toContain('Original row body');
    expect(board).not.toContain(direct);
    if (owner === 'folded') {
      expect(record).toMatchObject({ kind: 'record', parent: folded });
      expect(plan.linkedDatabaseViews).toBe(1);
      expect(board).toContain(folded);
    } else {
      expect(record?.kind).toBe('page');
      expect(plan.linkedDatabaseViews).toBe(0);
      expect(board).not.toContain(folded);
    }
  }
);

const propertyRow = (type: string, name: string, value: string) =>
  `<tr class="property-row-${type}"><th>${name}</th><td>${value}</td></tr>`;

const tag = (name: string, color?: string) =>
  `<span class="selected-value${color ? ' select-value-color-' + color : ''}">${name}</span>`;

const typedArchive = () =>
  archive({
    'Tasks.csv':
      'Name,Stage,Labels,Score,Due,Done,Mixed\n' +
      'First,Open,"A, B",3,2026-01-02,Yes,Alpha\n' +
      'Second,Closed,C,4.5,2026-02-03,No,7\n',
    'Tasks/First.html':
      '<table class="properties">' +
      propertyRow('status', 'Stage', tag('Open', 'red')) +
      propertyRow('multi_select', 'Labels', tag('A', 'blue') + tag('B')) +
      propertyRow('number', 'Score', '3') +
      propertyRow(
        'date',
        'Due',
        '<time datetime="2026-01-02">January 2, 2026</time>'
      ) +
      propertyRow(
        'checkbox',
        'Done',
        '<div class="checkbox checkbox-on"></div>'
      ) +
      propertyRow('select', 'Mixed', tag('Alpha')) +
      '</table><p>First body</p>',
    'Tasks/Second.html':
      '<table class="properties">' +
      propertyRow('status', 'Stage', tag('Closed', 'green')) +
      propertyRow('multi_select', 'Labels', tag('C')) +
      propertyRow('number', 'Score', '4.5') +
      propertyRow(
        'date',
        'Due',
        '<time datetime="2026-02-03">February 3, 2026</time>'
      ) +
      propertyRow(
        'checkbox',
        'Done',
        '<div class="checkbox checkbox-off"></div>'
      ) +
      propertyRow('number', 'Mixed', '7') +
      '</table><p>Second body</p>',
  });

it.each([
  ['2026-01-05', '2026-01-09', 'date'],
  ['2026-01-06', '2026-01-09', 'text'],
  ['2026-01-05', '2026-01-10', 'text'],
  ['2026-01-05T23:00:00-08:00', '2026-01-09', 'text'],
])(
  'checks HTML datetime endpoints against the visible CSV range: %s / %s',
  async (start, end, type) => {
    const range = 'January 5, 2026 → January 9, 2026';
    const { attributes } = await runImport(
      archive({
        'Tasks.csv': 'Name,Term\nFirst,"' + range + '"',
        'Tasks/First.html':
          '<table class="properties">' +
          propertyRow(
            'date',
            'Term',
            '<time datetime="' +
              start +
              '">January 5, 2026</time> → <time datetime="' +
              end +
              '">January 9, 2026</time>'
          ) +
          '</table><p>Body</p>',
      })
    );
    const fields = Object.values(
      (
        attributes('Tasks') as unknown as {
          fields: Record<string, { id: string; name: string; type: string }>;
        }
      ).fields
    );
    const term = fields.find(({ name }) => name === 'Term')!;
    expect(term.type).toBe(type);
    if (type === 'text')
      expect(
        (
          attributes('First') as unknown as {
            fields: Record<string, { value: string }>;
          }
        ).fields[term.id]?.value
      ).toBe(range);
  }
);

it.each([
  'January 5, 2026 → January 9, 2026',
  '2026-01-05T23:00:00-08:00 → 2026-01-06T23:00:00-08:00',
])(
  'preserves range boundaries or timed source text through browser import: %s',
  async (range) => {
    const { attributes } = await runImport(
      archive({
        'Tasks.csv': 'Name,Term\nFirst,"' + range + '"',
        'Tasks/First.html':
          '<table class="properties">' +
          propertyRow('date', 'Term', range) +
          '</table><p>Original body</p>',
      })
    );
    const db = attributes('Tasks') as unknown as {
      fields: Record<string, { id: string; name: string; type: string }>;
    };
    const fields = Object.values(db.fields),
      start = fields.find(({ name }) => name === 'Term')!;
    const record = attributes('First') as unknown as {
      fields: Record<string, { value: unknown }>;
    };
    if (range.includes('T23:')) {
      expect(start.type).toBe('text');
      expect(record.fields[start.id]?.value).toBe(range);
      expect(fields).toHaveLength(1);
    } else {
      expect(start.type).toBe('date');
      expect(record.fields[start.id]?.value).toBe('2026-01-05T00:00:00.000Z');
      expect(
        record.fields[fields.find(({ name }) => name === 'Term(終了)')!.id]
          ?.value
      ).toBe('2026-01-09T00:00:00.000Z');
    }
  }
);

const runImport = async (bytes: Uint8Array) => {
  const plan = previewNotionZip(bytes);
  const inputs: Record<string, unknown>[] = [];
  vi.stubGlobal('colanode', {
    executeMutation: vi.fn(async (input: Record<string, unknown>) => {
      inputs.push(input);
      return { success: true, output: {} };
    }),
  });
  await importNotionPlan(plan, {
    parentId: 'existing',
    workspaceId: 'ws',
    userId: 'user',
    createWrapper: false,
  });
  const creates = inputs.filter((input) => input.type === 'node.create');
  const attributes = (name: string) =>
    creates.find(
      (input) => (input.attributes as { name: string }).name === name
    )!.attributes as Record<string, never>;
  return { plan, attributes };
};

it('types exported database columns from the confirmed row properties', async () => {
  const { plan, attributes } = await runImport(typedArchive());
  const database = attributes('Tasks') as unknown as {
    fields: Record<
      string,
      {
        name: string;
        type: string;
        options?: Record<string, { name: string; color: string }>;
      }
    >;
  };
  const byName = Object.fromEntries(
    Object.values(database.fields).map((field) => [field.name, field])
  );
  expect(byName['Stage']!.type).toBe('select');
  expect(byName['Labels']!.type).toBe('multi_select');
  expect(byName['Score']!.type).toBe('number');
  expect(byName['Due']!.type).toBe('date');
  expect(byName['Done']!.type).toBe('boolean');
  const stage = Object.values(byName['Stage']!.options ?? {});
  expect(stage.map(({ name }) => name)).toEqual(['Open', 'Closed']);
  expect(stage.map(({ color }) => color)).toEqual(['red', 'green']);
  const labels = Object.values(byName['Labels']!.options ?? {});
  expect(labels.map(({ name }) => name)).toEqual(['A', 'B', 'C']);
  expect(labels.find(({ name }) => name === 'A')?.color).toBe('blue');
  expect(labels.find(({ name }) => name === 'B')?.color).toBe('gray');
  expect(
    plan.warnings.some((warning) => warning.startsWith('Typed fields'))
  ).toBe(true);
});

it('writes typed record values against the planned fields', async () => {
  const { attributes } = await runImport(typedArchive());
  const database = attributes('Tasks') as unknown as {
    fields: Record<
      string,
      {
        id: string;
        name: string;
        type: string;
        options?: Record<string, { id: string; name: string }>;
      }
    >;
  };
  const field = (name: string) =>
    Object.values(database.fields).find((entry) => entry.name === name)!;
  const first = attributes('First') as unknown as {
    fields: Record<string, { type: string; value: unknown }>;
  };
  const second = attributes('Second') as unknown as {
    fields: Record<string, { type: string; value: unknown }>;
  };
  const stage = field('Stage');
  const open = Object.values(stage.options!).find(
    ({ name }) => name === 'Open'
  )!;
  expect(first.fields[stage.id]).toEqual({ type: 'string', value: open.id });
  const labels = field('Labels');
  const chosen = ['A', 'B'].map(
    (name) =>
      Object.values(labels.options!).find((option) => option.name === name)!.id
  );
  expect(first.fields[labels.id]).toEqual({
    type: 'string_array',
    value: chosen,
  });
  expect(first.fields[field('Score').id]).toEqual({ type: 'number', value: 3 });
  expect(second.fields[field('Score').id]).toEqual({
    type: 'number',
    value: 4.5,
  });
  expect(first.fields[field('Due').id]).toMatchObject({ type: 'string' });
  expect(
    String((first.fields[field('Due').id] as { value: string }).value)
  ).toContain('2026-01-02');
  expect(first.fields[field('Done').id]).toEqual({
    type: 'boolean',
    value: true,
  });
  expect(second.fields[field('Done').id]).toEqual({
    type: 'boolean',
    value: false,
  });
});

it('keeps a column with conflicting exported types as text and reports it', async () => {
  const { plan, attributes } = await runImport(typedArchive());
  const database = attributes('Tasks') as unknown as {
    fields: Record<string, { id: string; name: string; type: string }>;
  };
  const mixed = Object.values(database.fields).find(
    ({ name }) => name === 'Mixed'
  )!;
  expect(mixed.type).toBe('text');
  const first = attributes('First') as unknown as {
    fields: Record<string, { type: string; value: unknown }>;
  };
  expect(first.fields[mixed.id]).toEqual({ type: 'text', value: 'Alpha' });
  expect(plan.fieldFallbacks).toContainEqual({
    path: 'Tasks.csv',
    name: 'Mixed',
  });
  const report = notionZipPreviewReport(plan, {
    workspaceId: 'ws',
    parentId: 'existing',
    createWrapper: false,
  });
  expect(report.differenceCounts['zip-field-kept-as-text']).toBe(1);
  expect(report.differences).toContainEqual({
    code: 'zip-field-kept-as-text',
    source: { path: 'Tasks.csv' },
    setting: 'Mixed',
  });
});

it('leaves out the icons Notion draws beside property names, people and page links', () => {
  const plan = previewNotionZip(
    archive({
      'Page.html':
        '<div class="page-body"><table><tr>' +
        '<th><span class="icon property-icon">' +
        '<img src="https://app.notion.com/icons/font_gray.svg"/></span>Name</th>' +
        '<th><span class="icon property-icon">' +
        '<img src="https://app.notion.com/icons/friends_gray.svg"/></span>Owners</th>' +
        '</tr><tr><td><a href="Page/Linked.html">' +
        '<img class="icon" src="Page/favicon.png"/>Linked</a></td>' +
        '<td><span class="user">' +
        '<img class="icon user-icon" src="https://lh3.googleusercontent.com/a/AAA=s100"/>' +
        'First</span><span class="user">' +
        '<img class="icon user-icon" src="Page/avatar.png"/>Second</span></td>' +
        '</tr></table></div>',
      'Page/Linked.html': '<div class="page-body"><p>Linked body</p></div>',
      'Page/favicon.png': 'favicon-bytes',
      'Page/avatar.png': 'avatar-bytes',
    })
  );
  const body = JSON.stringify(
    plan.items.find((item) => item.path === 'Page.html')!.body
  );
  expect(body).not.toContain('app.notion.com/icons');
  expect(body).not.toContain('googleusercontent');
  expect(body).not.toContain('importAttachmentPath');
  expect(body).not.toContain('imageAlign');
  for (const text of ['Name', 'Owners', 'First', 'Second'])
    expect(body).toContain(text);
  expect(plan.attachments).toEqual([]);
  expect(plan.images).toEqual([]);
});

it('retains content images with icon classes outside export decoration contexts', () => {
  const plan = previewNotionZip(
    archive({
      'Page.html':
        '<div class="page-body"><figure class="image"><img class="icon" src="Page/content.png"/></figure><p><img class="icon" src="Page/standalone.png"/></p><div class="icon"><img src="Page/other.png"/></div></div>',
      'Page/content.png': 'content',
      'Page/standalone.png': 'standalone',
      'Page/other.png': 'other',
    })
  );
  expect(plan.attachments.map((x) => x.path).sort()).toEqual([
    'Page/content.png',
    'Page/other.png',
    'Page/standalone.png',
  ]);
  const body = JSON.stringify(
    plan.items.find((x) => x.path === 'Page.html')!.body
  );
  for (const name of ['content.png', 'standalone.png', 'other.png'])
    expect(body).toContain(name);
});

it('shows the databases a workspace export only refers to', async () => {
  const id = (digit: string) => digit.repeat(32);
  const [home, tasks, board, row] = ['1', '2', '3', '4'].map(id) as [
    string,
    string,
    string,
    string,
  ];
  const embed = (block: string, name: string, href: string, settings = '') =>
    `<div id="${block}" class="collection-content"><h4 class="collection-title">${name}</h4><a href="${encodeURI(href)}"><code>${name}</code></a><br/>` +
    (settings &&
      `<div><b>Metadata: Filters &amp; Sorts</b><br/>The following filters and sorts are applied to the database<table><tbody><tr><th>Property name</th><th>Type</th><th>Condition</th></tr>${settings}</tbody></table></div>`) +
    '</div>';
  const setting = (...cells: string[]) =>
    '<tr>' + cells.map((cell) => `<td>${cell}</td>`).join('') + '</tr>';
  // The folder of the database is not one a page of the export owns.
  const csv = `Home 1111-1111/Tasks ${tasks}_all.csv`;
  const plan = previewNotionZip(
    archive({
      [`Home ${home}.html`]:
        '<div class="page-body"><p>Before</p>' +
        embed(tasks, 'Tasks', csv) +
        '</div>',
      [csv]: 'Name,Count\nFirst,2\nSecond,1\n',
      [`Home 1111-1111/Tasks ${tasks}/First ${row}.html`]:
        '<table class="properties"><tr class="property-row-number"><th>Count</th><td>2</td></tr></table><div class="page-body"><p>Row</p></div>',
      [`Board ${board}.html`]:
        '<div class="page-body">' +
        embed(
          id('b'),
          'Tasks',
          `Elsewhere/Tasks ${tasks}.html`,
          setting('Count', 'Sort', 'Descending') +
            setting('Name', 'Filter', '') +
            setting('Gone', 'Sort', 'Ascending')
        ) +
        embed(id('c'), 'Tasks', csv) +
        embed(id('d'), 'Absent', `Absent ${id('e')}.html`) +
        '</div>',
    })
  );
  const item = (path: string) => plan.items.find((item) => item.path === path)!;
  expect(plan.items.filter(({ kind }) => kind === 'database')).toHaveLength(1);
  expect(item(csv).parent).toBe(`Home ${home}.html`);
  expect(item(`Home ${home}.html`).body.map(({ attrs }) => attrs)).toEqual([
    undefined,
    { importTarget: csv, inline: true },
  ]);
  const [sorted, plain, ...rest] = item(`Board ${board}.html`).body;
  expect(plain!.attrs).toEqual({
    importTarget: csv,
    inline: true,
    importLinkedView: true,
  });
  expect(JSON.stringify(rest)).toContain('Absent');
  expect(JSON.stringify([sorted, plain])).not.toContain('Metadata');
  expect(plan.linkedDatabaseViews).toBe(2);
  const report = notionZipPreviewReport(plan, {
    workspaceId: 'ws',
    parentId: 'parent',
  });
  expect(
    report.differences
      .filter(({ code }) => code.startsWith('linked-db-'))
      .map((entry) => [entry.code, 'setting' in entry && entry.setting])
  ).toEqual([
    ['linked-db-source-missing', 'Absent'],
    ['linked-db-filters', 'Tasks: Name'],
    ['linked-db-sorts', 'Tasks: Gone'],
  ]);

  const inputs: Record<string, unknown>[] = [];
  vi.stubGlobal('colanode', {
    executeMutation: vi.fn(async (input: Record<string, unknown>) => {
      inputs.push(input);
      return { success: true, output: {} };
    }),
  });
  await importNotionPlan(plan, {
    parentId: 'parent',
    workspaceId: 'ws',
    userId: 'user',
  });
  const nodes = inputs
    .filter(({ type }) => type === 'node.create')
    .map((input) => ({
      id: input.nodeId as string,
      ...(input.attributes as {
        type: string;
        name: string;
        parentId: string;
        inline?: boolean;
        manualSort?: boolean;
        fields?: Record<string, { name: string }>;
        sorts?: Record<string, { fieldId: string; direction: string }>;
      }),
    }));
  const database = nodes.find(({ type }) => type === 'database')!;
  const [table, view, ...views] = nodes.filter(
    ({ type }) => type === 'database_view'
  );
  expect(views).toEqual([]);
  expect(table!.manualSort).toBe(true);
  expect(view).toMatchObject({ parentId: database.id, inline: true });
  expect(view!.manualSort).toBeUndefined();
  expect(
    Object.values(view!.sorts!).map(({ fieldId, direction }) => [
      database.fields![fieldId]!.name,
      direction,
    ])
  ).toEqual([['Count', 'desc']]);
  const documents = inputs
    .filter(({ type }) => type === 'document.update')
    .map(({ update }) => new YDoc(update as string).getObject());
  const shown = JSON.stringify(documents);
  expect(shown).toContain(`"sourceViewId":"${view!.id}"`);
  expect(shown.split(`"sourceDatabaseId":"${database.id}"`)).toHaveLength(3);
});
