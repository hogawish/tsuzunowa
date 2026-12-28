import type { JSONContent } from '@tiptap/core';
import { strToU8, zipSync } from 'fflate';
import { expect, it } from 'vitest';

import type { RichTextContent } from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import {
  importNotionPlan,
  previewNotionZip,
} from '@colanode/ui/lib/notion-import';

// The class names and attributes of current Notion exports, around invented
// text.
const id = (digit: string) => digit.repeat(32);
const PAGE = `Page ${id('1')}`;
const CHILD = `Child ${id('2')}`;
const OTHER = `Other ${id('3')}`;
const link = (name: string, label: string) =>
  `<a href="${encodeURIComponent(name)}.html">${label}</a>`;
const childLink = `<a href="${encodeURIComponent(PAGE)}/${encodeURIComponent(CHILD)}.html">Child</a>`;

const read = (body: string, files: Record<string, string> = {}) => {
  const plan = previewNotionZip(
    zipSync({
      [`${PAGE}.html`]: strToU8(body),
      ...Object.fromEntries(
        Object.entries(files).map(([path, value]) => [path, strToU8(value)])
      ),
    })
  );
  const page = plan.items.find((item) => item.path === `${PAGE}.html`)!;
  return { ...plan, body: page.body };
};
/** A document written as nested types, texts and marks. */
const outline = (node: JSONContent): unknown => {
  if (node.type === 'hardBreak') return '\n';
  if (node.type === 'text')
    return node.marks?.length
      ? [
          node.text,
          ...node.marks.map((mark) =>
            mark.type === 'link' ? mark.attrs!.href : mark.type
          ),
        ]
      : node.text;
  return {
    [node.type!]:
      node.attrs?.importTarget ??
      node.attrs?.importAttachmentPath ??
      (node.content ?? []).map(outline),
  };
};
const pages = {
  [`${PAGE}/${CHILD}.html`]: '<p>Child body</p>',
  [`${OTHER}.html`]: '<p>Other body</p>',
};
const time = '<time datetime="2030-02-03">@February 3, 2030</time>';

it.each([
  ['a list item', '<ul><li>', '</li></ul>'],
  ['a quote', '<blockquote>', '</blockquote>'],
  ['a table cell', '<table><tbody><tr><td>', '</td></tr></tbody></table>'],
])('keeps a sentence with links and dates whole in %s', (_, open, close) => {
  const { body } = read(
    `${open}See ${link(OTHER, 'Other')} and ${childLink} by ${time}, please${close}`,
    pages
  );
  let block = body[0]!;
  while (block.content![0]!.type !== 'text') {
    expect(block.content).toHaveLength(1);
    block = block.content![0]!;
  }
  expect(outline(block)).toEqual({
    paragraph: [
      'See ',
      ['Other', `import:${OTHER}.html`],
      ' and ',
      ['Child', `import:${PAGE}/${CHILD}.html`],
      ' by ',
      '@February 3, 2030',
      ', please',
    ],
  });
});

it('still places a child page where a line is only a link to it', () => {
  const target = `${PAGE}/${CHILD}.html`;
  expect(
    read(`<ul><li>${childLink}</li></ul>`, pages).body.map(outline)
  ).toEqual([
    { bulletList: [{ listItem: [{ paragraph: [] }, { page: target }] }] },
  ]);
  expect(
    read(
      `<blockquote>Above<br/>${childLink}<br/>Below<br/>${link(OTHER, 'Other')}</blockquote>`,
      pages
    ).body.map(outline)
  ).toEqual([
    {
      blockquote: [
        { paragraph: ['Above'] },
        { page: target },
        { paragraph: ['Below', '\n', ['Other', `import:${OTHER}.html`]] },
      ],
    },
  ]);
});

const SITE = 'https://example.com/guide';
const card = (title: string, description = '', image = '') =>
  `<figure id="b"><a href="${SITE}" class="bookmark source"><div class="bookmark-info"><div class="bookmark-text"><div class="bookmark-title">${title}</div>${description && `<div class="bookmark-description">${description}</div>`}</div><div class="bookmark-href"><img src="https://example.com/favicon.ico" class="icon bookmark-icon"/>${SITE}</div></div>${image}</a></figure>`;

it('reads a bookmark card as its linked title and description', () => {
  const { body, warnings } = read(
    card(
      'A guide',
      'How to start',
      '<img src="https://example.com/cover.png" class="bookmark-image"/>'
    ) +
      card('Title only') +
      card('') +
      `<ul><li>Item${card('Nested')}</li></ul>` +
      `<figure><div class="bookmark source"><img style="width:1.2em" src="https://example.com/favicon.ico"/><a href="${SITE}">Older card</a><br/><a class="bookmark-href" href="${SITE}">${SITE}</a></div></figure>`
  );
  expect(body.map(outline)).toEqual([
    { paragraph: [['A guide', SITE], '\n', 'How to start'] },
    { paragraph: [['Title only', SITE]] },
    { paragraph: [[SITE, SITE]] },
    {
      bulletList: [
        {
          listItem: [
            { paragraph: ['Item'] },
            { paragraph: [['Nested', SITE]] },
          ],
        },
      ],
    },
    { paragraph: [['Older card', SITE]] },
  ]);
  expect(warnings.join()).not.toContain('media file');
});

it('keeps the column widths of a table and the color of its rows', () => {
  const { body } = read(
    '<table class="simple-table"><thead class="simple-table-header"><tr><th class="simple-table-header-color simple-table-header" style="width:180.5px">A</th><th class="simple-table-header" style="width:320px">B</th></tr></thead>' +
      '<tbody><tr class="block-color-blue_background"><td class="" style="width:180.5px">1</td><td class="block-color-red_background" style="width:320px"></td></tr>' +
      '<tr><td class="">3</td><td class="">4</td></tr></tbody></table>'
  );
  expect(
    body[0]!.content!.map((row) => row.content!.map((cell) => cell.attrs))
  ).toEqual([
    [{ colwidth: [181] }, { colwidth: [320] }],
    [
      { colwidth: [181], backgroundColor: 'blue' },
      { colwidth: [320], backgroundColor: 'red' },
    ],
    [undefined, undefined],
  ]);
});

it('keeps an underline however the export writes it', () => {
  const border = '<span style="border-bottom:0.05em solid">';
  const { body } = read(
    `<p>One ${border}two</span> <strong>${border}three</span></strong> <u>four</u> <ins>five</ins> <span style="text-decoration: underline">six</span></p>` +
      `<ul><li>${border}seven</span> <span style="padding:0em">eight</span></li></ul>`
  );
  expect(body.map(outline)).toEqual([
    {
      paragraph: [
        'One ',
        ['two', 'underline'],
        ' ',
        ['three', 'bold', 'underline'],
        ' ',
        ['four', 'underline'],
        ' ',
        ['five', 'underline'],
        ' ',
        ['six', 'underline'],
      ],
    },
    {
      bulletList: [
        {
          listItem: [{ paragraph: [['seven', 'underline'], ' ', 'eight'] }],
        },
      ],
    },
  ]);
});

it('names attachments as people wrote them', () => {
  const encoded = encodeURIComponent('資料.pdf');
  const file = (path: string, rest = '') =>
    `<figure id="f"><div class="source"><a href="${path
      .split('/')
      .map(encodeURIComponent)
      .join('/')}"${rest}>${path}</a></div></figure>`;
  const { attachments, body } = read(
    file(`files/${encoded}`) +
      file('files/_A_ plan.pdf', ' data-notion-file-alias="【A】 plan.pdf"') +
      file('files/50%25.pdf') +
      file('files/%E8%B3.pdf'),
    {
      [`files/${encoded}`]: 'a',
      'files/_A_ plan.pdf': 'b',
      'files/50%25.pdf': 'c',
      'files/%E8%B3.pdf': 'd',
    }
  );
  expect(attachments.map((item) => item.name)).toEqual([
    '資料.pdf',
    '【A】 plan.pdf',
    '50%25.pdf',
    '%E8%B3.pdf',
  ]);
  expect(body.map((block) => block.type)).toEqual(Array(4).fill('file'));
});

const columns = (...contents: string[]) =>
  `<div class="column-list">${contents
    .map((content) => `<div style="width:50%" class="column">${content}</div>`)
    .join('')}</div>`;
const lost = 'A column is empty because its content could not be imported.';

it('drops a column layout that has nothing to lay out', () => {
  const blank = '<p> </p>';
  const table = '<table><tbody><tr><td>Cell</td></tr></tbody></table>';
  const { body, warnings } = read(
    columns('', blank) +
      columns(table, blank) +
      columns('<p><br/></p>', '<p>Only</p><p>Two</p>') +
      columns('<p>A</p>', '<p>B</p>', '')
  );
  expect(body.map(outline)).toEqual([
    { table: [{ tableRow: [{ tableCell: [{ paragraph: ['Cell'] }] }] }] },
    { paragraph: ['Only'] },
    { paragraph: ['Two'] },
    {
      columnList: [
        { column: [{ paragraph: ['A'] }] },
        { column: [{ paragraph: ['B'] }] },
        { column: [{ paragraph: [] }] },
      ],
    },
  ]);
  expect(warnings).not.toContain(lost);
});

it('reports a column whose content was lost', () => {
  const { body, warnings } = read(
    columns(
      '<p>Kept</p>',
      '<figure id="e"><div class="source"><a href=""></a></div></figure>'
    )
  );
  expect(body.map(outline)).toEqual([{ paragraph: ['Kept'] }]);
  expect(warnings).toContain(lost);
});

it('keeps each column at its own width beside a blank one', () => {
  const sized = (...list: [string, string][]) =>
    `<div class="column-list">${list
      .map(
        ([width, content]) =>
          `<div class="column" style="width:${width}">${content}</div>`
      )
      .join('')}</div>`;
  const { body } = read(
    sized(['20%', '<p>A</p>'], ['50%', ''], ['30%', '<p>C</p>']) +
      sized(['75%', ''], ['25%', '<p>Only</p>'])
  );
  expect(body.map((block) => block.type)).toEqual(['columnList', 'paragraph']);
  const [first, blank, last] = body[0]!.content!;
  expect([first, blank, last].map((column) => outline(column!))).toEqual([
    { column: [{ paragraph: ['A'] }] },
    { column: [{ paragraph: [] }] },
    { column: [{ paragraph: ['C'] }] },
  ]);
  const width = (column?: JSONContent) => column!.attrs!.width as number;
  expect(width(blank) / width(first)).toBeCloseTo(2.5, 1);
  expect(width(last) / width(first)).toBeCloseTo(1.5, 1);
});

it('imports a level 4 heading as a level 3 heading', () => {
  const { body, warnings } = read(
    '<h3>Three</h3><h4 class="block-color-blue_background">Four <strong>bold</strong></h4><p>Text</p>'
  );
  expect(body.map(outline)).toEqual([
    { heading3: ['Three'] },
    { heading3: ['Four ', ['bold', 'bold']] },
    { paragraph: ['Text'] },
  ]);
  expect(body[1]!.attrs).toEqual({ blockBackground: 'blue' });
  expect(warnings).toContain(
    'Headings below level 3 were converted to level 3.'
  );
});

it('keeps the address of an embed and reports what it cannot read', () => {
  const map = 'https://example.com/map?a=1';
  const { body, warnings } = read(
    `<iframe src="${map}"></iframe><p>Before <iframe src="//example.com/board"></iframe></p>` +
      `<figure id="s"><div class="source">${map.replace('&', '&amp;')}</div></figure>`
  );
  const board = 'https://example.com/board';
  expect(body.map(outline)).toEqual([
    { paragraph: [[map, map]] },
    { paragraph: ['Before '] },
    { paragraph: [[board, board]] },
    { paragraph: [[map, map]] },
  ]);
  expect(warnings).toContain(
    'Embedded content was kept as a link to its address.'
  );

  const unknown = read(
    '<figure id="e"><div class="source"><a href=""></a></div></figure><notion-poll>Lunch?</notion-poll>'
  );
  expect(unknown.body.map(outline)).toEqual([{ paragraph: ['Lunch?'] }]);
  expect(unknown.warnings).toEqual(
    expect.arrayContaining([
      'An embed or file without an address in the export was left out.',
      'Unrecognized content (notion-poll) was imported as the text it holds.',
    ])
  );
  const known = read('<div><p>Text</p></div><figure><p>Text</p></figure>');
  expect(known.warnings.join()).not.toMatch(/Unrecognized|left out|Embedded/);
});

it('keeps an embedded HTML file as a file instead of a page of text', () => {
  const report =
    '<html><body><p>Chart</p><script>draw()</script></body></html>';
  const plan = read(
    '<figure id="f"><div class="source"><a href="files/report.html">report.html</a></div></figure>' +
      '<iframe src="files/board.html"></iframe>' +
      `<figure id="g"><div class="source">${link(OTHER, 'Other')}</div></figure>`,
    {
      'files/report.html': report,
      'files/board.html': report,
      [`${OTHER}.html`]: '<p>Other body</p>',
    }
  );
  expect(plan.body.map(outline)).toEqual([
    { file: 'files/report.html' },
    { file: 'files/board.html' },
    { paragraph: [['Other', `import:${OTHER}.html`]] },
  ]);
  expect(plan.items.map((item) => item.path)).not.toContain(
    'files/report.html'
  );
  // Never a type a browser would open and run.
  expect(plan.attachments).toMatchObject([
    { name: 'report.html', mimeType: 'application/octet-stream' },
    { name: 'board.html', mimeType: 'application/octet-stream' },
  ]);
  expect(new TextDecoder().decode(plan.files['files/report.html'])).toBe(
    report
  );
});

const uuid = (digit: string) =>
  `${digit.repeat(8)}-${digit.repeat(4)}-${digit.repeat(4)}-${digit.repeat(4)}-${digit.repeat(12)}`;

/** Saves a plan and returns the documents and nodes that were written. */
const save = async (plan: ReturnType<typeof previewNotionZip>) => {
  const nodes = new Map<string, Record<string, unknown>>();
  const documents = new Map<string, RichTextContent>();
  const uploads: string[] = [];
  const missingIcons: string[] = [];
  Object.defineProperty(window, 'colanode', {
    configurable: true,
    value: {
      saveTempFile: async (file: File) => ({
        id: await file.text(),
        type: file.type,
      }),
      executeQuery: async (input: { type: string; unified: string }) =>
        input.unified === '1f600' ? { id: 'grin', unified: '1f600' } : null,
      executeMutation: async (input: Record<string, unknown>) => {
        if (input.type === 'node.create')
          nodes.set(
            String(input.nodeId),
            input.attributes as Record<string, unknown>
          );
        if (input.type === 'document.update') {
          const doc = new YDoc(input.update as string);
          documents.set(
            String(input.documentId),
            doc.getObject() as RichTextContent
          );
        }
        if (input.type === 'avatar.upload') {
          const file = input.file as { id: string; type: string };
          uploads.push(`${input.accountId} ${file.type} ${file.id}`);
          if (file.id === 'broken')
            return { success: false, error: { message: 'Unreadable' } };
          return { success: true, output: { id: 'avatar-' + file.id } };
        }
        return { success: true, output: { id: 'saved' } };
      },
    },
  });
  await importNotionPlan(plan, {
    userId: 'user',
    accountId: 'account',
    workspaceId: 'workspace',
    parentId: 'parent',
    onMissingIcons: (names) => missingIcons.push(...names),
  });
  const named = (name: string) =>
    [...nodes].find(([, node]) => node.name === name)!;
  return {
    named,
    uploads,
    missingIcons,
    blocks: (name: string) =>
      Object.values(documents.get(named(name)[0])?.blocks ?? {}),
  };
};

it('leads a link to a heading or a block to that block', async () => {
  const [heading, item, toggle, gone] = ['a', 'b', 'c', 'd'];
  const plain = (digit: string) => digit.repeat(32);
  const web = `https://www.notion.so/team/${encodeURIComponent(OTHER.replace(' ', '-'))}`;
  const plan = read(
    `<h2 id="${uuid(heading!)}">Here</h2>` +
      `<p><a href="#${plain(heading!)}">same page</a></p>` +
      `<p><a href="${encodeURIComponent(OTHER)}.html#${uuid(item!)}">item</a></p>` +
      `<p><a href="${web}?pvs=4#${plain(toggle!)}">toggle</a></p>` +
      `<p><a href="${web}?source=copy_link&amp;pvs=4#${plain(gone!)}">gone</a></p>`,
    {
      [`${OTHER}.html`]:
        `<title>Other</title><ul id="${uuid('e')}"><li>One</li></ul><ul id="${uuid(item!)}"><li>Two</li></ul>` +
        `<details><summary><h3 id="${uuid(toggle!)}">Three</h3></summary><p>Body</p></details>`,
    }
  );
  const saved = await save(plan);
  const textOf = (block: RichTextContent['blocks'][string]) =>
    block.content?.map((leaf) => leaf.text).join('');
  const links = Object.fromEntries(
    saved
      .blocks('Page')
      .flatMap((block) => block.content ?? [])
      .flatMap((leaf) =>
        leaf.marks?.length ? [[leaf.text, leaf.marks[0]!.attrs!.href]] : []
      )
  );
  const [page] = saved.named('Page');
  const [other] = saved.named('Other');
  const others = saved.blocks('Other');
  const parentOf = (text: string) =>
    others.find((block) => textOf(block) === text)!.parentId;
  expect(links).toEqual({
    'same page': `/workspace/${page}#block=${
      saved.blocks('Page').find((block) => block.type === 'heading2')!.id
    }`,
    item: `/workspace/${other}#block=${parentOf('Two')}`,
    toggle: `/workspace/${other}#block=${parentOf('Three')}`,
    gone: `/workspace/${other}`,
  });
  expect(JSON.stringify(others)).not.toContain('importBlockId');
});

it('leads a link to a page outside the export to Notion', () => {
  const missing = '7'.repeat(32);
  const named = `Tasks ${id('8')}`;
  const { body, warnings } = read(
    `<p>See <a href="../Team/Gone%20${missing}.html">Gone</a></p>` +
      `<figure class="link-to-page"><a href="Rows%20${missing}_all.csv">Rows</a></figure>` +
      `<p><a href="Gone%20${missing}.html#${'9'.repeat(32)}">Part</a></p>` +
      `<p><a href="Short.html" data-notion-page-id="${uuid('6')}">Short</a></p>` +
      `<p><a href="Elsewhere/${encodeURIComponent(OTHER)}.html">Moved</a></p>` +
      `<p><a href="#1 Plans/${encodeURIComponent(named)}.html">Numbered</a></p>` +
      '<p><a href="notes.html">Notes</a></p>',
    {
      [`${OTHER}.html`]: '<p>Other body</p>',
      [`#1 Plans/${named}.html`]: '<p>Tasks</p>',
    }
  );
  const notion = 'https://www.notion.so/';
  expect(body.map(outline)).toEqual([
    { paragraph: ['See ', ['Gone', notion + missing]] },
    { paragraph: [['Rows', notion + missing]] },
    { paragraph: [['Part', `${notion}${missing}#${'9'.repeat(32)}`]] },
    { paragraph: [['Short', notion + '6'.repeat(32)]] },
    { paragraph: [['Moved', `import:${OTHER}.html`]] },
    { paragraph: [['Numbered', `import:#1 Plans/${named}.html`]] },
    { paragraph: ['Notes'] },
  ]);
  expect(warnings).toEqual(
    expect.arrayContaining([
      'Links to pages outside the export lead to those pages in Notion.',
      'Some local links are missing from the ZIP and were kept as text.',
    ])
  );
});

it.each([
  ['Books', []],
  ['To read', [{ heading3: ['To read'] }]],
])('shows the name of an embedded database once under %s', (title, heading) => {
  const [database, dune] = [id('a'), id('b')];
  const table = `<table class="collection-content"><thead><tr><th>Name</th><th>Year</th></tr></thead><tbody><tr id="${dune}"><td><a href="Dune%20${dune}.html">Dune</a></td><td>1965</td></tr></tbody></table>`;
  const { body } = read(
    `<p>Shelf</p><div id="${id('d')}" class="collection-content"><h4 class="collection-title">${title}</h4><div class="collection-content-wrapper">` +
      table +
      '</div></div>',
    {
      [`Books ${database}.csv`]: 'Name,Year\nDune,1965',
      [`Books ${database}.html`]: `<div id="${database}">${table}</div>`,
      [`Dune ${dune}.html`]: '<p>Spice</p>',
    }
  );
  expect(body.map(outline)).toEqual([
    { paragraph: ['Shelf'] },
    ...heading,
    { database: `Books ${database}.html` },
  ]);
});

it('gives pages, rows and databases their icons', async () => {
  const [database, dune] = [id('a'), id('b')];
  const headed = (title: string, icon: string, body = '') =>
    `<article class="page"><header><div class="page-header-icon undefined">${icon}</div><h1 class="page-title">${title}</h1></header>` +
    `<div class="page-body">${body}</div></article>`;
  const emoji = (value: string) =>
    `<span class="icon" data-emoji="${value}"></span>`;
  const image = (src: string) => `<img class="icon" src="${src}"/>`;
  const plan = read(headed('Page', emoji('😀'), '<p>Text</p>'), {
    [`Books ${database}.csv`]: 'Name,Year\nDune,1965',
    [`Books ${database}.html`]: headed(
      'Books',
      emoji('😀'),
      `<div id="${database}"><table class="collection-content"><tr><th>Name</th><th>Year</th></tr><tr id="${dune}"><td><a href="Dune%20${dune}.html">Dune</a></td><td>1965</td></tr></table></div>`
    ),
    [`Dune ${dune}.html`]: headed('Dune', image('Dune/worm%201.png')),
    'Dune/worm 1.png': 'worm',
    'Same.html': headed('Same', image('Dune/worm%201.png')),
    'Broken.html': headed('Broken', image('broken.jpg')),
    'broken.jpg': 'broken',
    'Unknown.html': headed('Unknown', emoji('🫥')),
    'Away.html': headed('Away', image('https://example.com/icons/book.svg')),
    'Vector.html': headed('Vector', image('vector.svg')),
    'vector.svg': '<svg></svg>',
  });
  expect(plan.warnings.join()).toContain('Some page icons were left out');
  const saved = await save(plan);
  const names = [
    ...['Page', 'Books', 'Dune', 'Same', 'Broken', 'Unknown', 'Away'],
    'Vector',
  ];
  expect(
    Object.fromEntries(
      names.map((name) => {
        const { type, avatar } = saved.named(name)[1];
        return [name, [type, avatar]];
      })
    )
  ).toEqual({
    Page: ['page', 'grin'],
    Books: ['database', 'grin'],
    Dune: ['record', 'avatar-worm'],
    Same: ['page', 'avatar-worm'],
    Broken: ['page', undefined],
    Unknown: ['page', undefined],
    Away: ['page', undefined],
    Vector: ['page', undefined],
  });
  expect(saved.uploads.toSorted()).toEqual([
    'account image/jpeg broken',
    'account image/png worm',
  ]);
  expect(saved.missingIcons.toSorted()).toEqual(['Broken', 'Unknown']);
});

it('leads a link to the database inside another page, whichever CSV it names', () => {
  const tasks = '2'.repeat(32);
  const note = 'Note ' + '5'.repeat(32) + '.html';
  const table = `Home/Tasks ${tasks}`;
  const hrefs = [
    `Home/Tasks%20${tasks}.csv`,
    `Home/Tasks%20${tasks}_all.csv`,
    `Home/Tasks%20${tasks}`,
    `/${tasks}?v=${'9'.repeat(32)}`,
  ];
  const plan = previewNotionZip(
    zipSync(
      Object.fromEntries(
        Object.entries({
          ['Home ' + '1'.repeat(32) + '.html']:
            `<div class="page-body"><div id="${tasks}" class="collection-content"><h4 class="collection-title">Tasks</h4><a href="Home/Tasks%20${tasks}_all.csv"><code>Tasks</code></a></div></div>`,
          [table + '.csv']: 'Name,State\nFirst,Open',
          [table + '_all.csv']: 'Name,State\nFirst,Open',
          [note]:
            '<div class="page-body">' +
            hrefs
              .map(
                (href, i) => `<p>See <a href="${href}">link ${i}</a> now</p>`
              )
              .join('') +
            '</div>',
        }).map(([path, text]) => [path, strToU8(text)])
      )
    )
  );
  const database = plan.items.find(({ kind }) => kind === 'database')!;
  expect(plan.attachments).toEqual([]);
  const body = plan.items.find(({ path }) => path === note)!.body;
  expect(
    body.map(
      ({ content }) =>
        content?.find(({ marks }) => marks?.length)?.marks?.[0]?.attrs?.href
    )
  ).toEqual(hrefs.map(() => 'import:' + database.path));
});

it('uploads the image icon of a callout once and keeps the text without it', async () => {
  const callout = (text: string, src: string) =>
    `<aside class="callout" data-notion-callout=""><div><img class="icon" src="${src}"></div><div><p>${text}</p></div></aside>`;
  const plan = read(
    callout('One', 'a/icon.png') +
      callout('Two', 'a/icon.png') +
      callout('Same bytes', 'b/copy.png') +
      callout('Refused', 'broken.png'),
    {
      'a/icon.png': 'lamp',
      'b/copy.png': 'lamp',
      'broken.png': 'broken',
    }
  );
  const saved = await save(plan);
  const name = plan.items.find((item) => item.path === PAGE + '.html')!.name;
  const boxes = saved.blocks(name).filter((block) => block.attrs?.container);
  expect(boxes.map((block) => block.attrs?.icon ?? null)).toEqual([
    'avatar-lamp',
    'avatar-lamp',
    'avatar-lamp',
    null,
  ]);
  expect(JSON.stringify(saved.blocks(name))).not.toContain('importIconPath');
  expect(JSON.stringify(saved.blocks(name))).toContain('Refused');
  expect(saved.uploads).toEqual([
    'account image/png lamp',
    'account image/png broken',
  ]);
  expect(saved.missingIcons).toEqual([name]);
});
