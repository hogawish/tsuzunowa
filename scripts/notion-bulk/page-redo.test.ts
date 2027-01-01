import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  generateId,
  getNodeModel,
  IdType,
  richTextContentSchema,
  type Block,
  type NodeAttributes,
  type RichTextContent,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';

import type { ArchiveFile } from './archive';
import { attributes, bodyMutations, withCheckpoint } from './checkpoint';
import { planDocument } from './document-updates';
import { bodyLines, nameOf, withPlan, type Plan } from './page-check';
import { onePage } from './page-check-repairs';
import {
  approvalOf,
  changesAnything,
  emptyMemory,
  PageRedo,
  type RedoPlan,
} from './page-redo';
import { applyRedo, type RedoWriter } from './page-redo-apply';
import { redoReport } from './page-redo-report';
import {
  detached,
  fileId,
  idOf,
  notion,
  tasks,
  withFolder,
  writePlan,
  writeTasks,
  type Item,
} from './testing-page-check';

/** Holds states and bodies as the server does, and answers like it. */
class Fake implements RedoWriter {
  nodes = new Map<string, YDoc>();
  bodies = new Map<string, { doc: YDoc; revision: number }>();
  contents = new Set<string>();
  /** In the trash: not shown, and creating it again is answered with OK. */
  trash = new Map<string, YDoc>();
  writes = 0;
  /** Stops a run in the middle, as a lost connection would. */
  failAfter = Infinity;

  constructor(plan: Plan) {
    for (const row of plan.db
      .prepare('SELECT * FROM nodes WHERE created=1')
      .all() as never[]) {
      const { id } = row as { id: string };
      const attrs = attributes(row);
      this.set(id, attrs);
      if (attrs.type === 'file') this.contents.add(id);
      const body = plan.body(id);
      if (body) this.write(id, body);
    }
  }
  set(id: string, attrs: NodeAttributes) {
    const doc = this.nodes.get(id) ?? new YDoc();
    doc.update(getNodeModel(attrs.type).attributesSchema, attrs);
    this.nodes.set(id, doc);
  }
  write(id: string, body: RichTextContent) {
    const doc = this.bodies.get(id)?.doc ?? new YDoc(null, id);
    doc.update(richTextContentSchema, body);
    this.bodies.set(id, {
      doc,
      revision: (this.bodies.get(id)?.revision ?? 0) + 1,
    });
  }
  remove(id: string) {
    for (const [node, doc] of [...this.nodes]) {
      const attrs = doc.getObject<NodeAttributes>();
      if ('parentId' in attrs && attrs.parentId === id) this.remove(node);
    }
    this.trash.set(id, this.nodes.get(id)!);
    this.nodes.delete(id);
  }
  /** As the server does: its block leaves the text, and comes back with it. */
  trashed = new Map<string, { parent: string; block: Block }>();
  putInTrash(id: string) {
    const { parentId } = this.attrs(id) as { parentId: string };
    const { [id]: block, ...blocks } = this.content(parentId)!.blocks;
    if (block) {
      this.write(parentId, { type: 'rich_text', blocks });
      this.trashed.set(id, { parent: parentId, block });
    }
    this.remove(id);
  }
  restore(id: string) {
    this.nodes.set(id, this.trash.get(id)!);
    this.trash.delete(id);
    const { parent, block } = this.trashed.get(id)!;
    const { blocks } = this.content(parent)!;
    if (!blocks[id])
      this.write(parent, {
        type: 'rich_text',
        blocks: { ...blocks, [id]: block },
      });
  }
  attrs = (id: string) => this.nodes.get(id)?.getObject<NodeAttributes>();
  content = (id: string) =>
    this.bodies.get(id)?.doc.getObject<RichTextContent>() ?? null;
  lines = (id: string) =>
    bodyLines(id, this.content(id), (node) => {
      const attrs = this.attrs(node);
      return attrs && nameOf(attrs);
    });
  inside = (id: string) =>
    [...this.nodes]
      .filter(([, doc]) => {
        const attrs = doc.getObject<NodeAttributes>();
        return 'parentId' in attrs && attrs.parentId === id;
      })
      .map(([node]) => nameOf(this.attrs(node)!))
      .sort();

  node = async (id: string) => {
    const doc = this.nodes.get(id);
    return doc && { state: doc.getEncodedState() };
  };
  body = async (id: string) => {
    const body = this.bodies.get(id);
    return {
      revision: body ? String(body.revision) : null,
      content: this.content(id),
      state: body?.doc.getEncodedState() ?? null,
      mode: 'crdt' as const,
    };
  };
  snapshot = async (id: string) =>
    ({
      id,
      children: [...this.nodes].flatMap(([node, doc]) => {
        const attrs = doc.getObject<NodeAttributes>();
        return 'parentId' in attrs &&
          attrs.parentId === id &&
          attrs.type !== 'file'
          ? [{ id: node, name: nameOf(attrs), kind: attrs.type }]
          : [];
      }),
      nextOffset: null,
    }) as never;
  awaitsContents = async (id: string) =>
    this.nodes.has(id) && !this.contents.has(id);
  private step() {
    if (this.writes++ >= this.failAfter) throw new Error('Connection lost');
  }
  mutate: RedoWriter['mutate'] = async (mutations) =>
    mutations.map((mutation) => {
      this.step();
      if (mutation.type === 'node.create') {
        const { nodeId, data } = mutation.data;
        if (this.trash.has(nodeId)) return { id: mutation.id, status: 200 };
        const attrs = new YDoc(data).getObject<NodeAttributes>();
        assert('parentId' in attrs && this.nodes.has(attrs.parentId!));
        this.nodes.set(nodeId, new YDoc(data));
      } else if (mutation.type === 'node.update') {
        const { nodeId, data } = mutation.data;
        this.nodes.get(nodeId)!.applyUpdate(data);
      } else {
        assert(mutation.type === 'document.update');
        const { documentId, data } = mutation.data;
        if (!this.nodes.has(documentId))
          return { id: mutation.id, status: 404 };
        const body = this.bodies.get(documentId) ?? {
          doc: new YDoc(null, documentId),
          revision: 0,
        };
        body.doc.applyUpdate(data);
        body.revision++;
        this.bodies.set(documentId, body);
      }
      return { id: mutation.id, status: 200 };
    });
  upload: RedoWriter['upload'] = async ({ id }) => {
    this.step();
    if (!this.nodes.has(id)) throw new Error('TUS creation returned HTTP 404');
    this.contents.add(id);
    return { hash: '' };
  };
  repairFollowup: RedoWriter['repairFollowup'] = async (move, approval) => {
    if (!approval) return { status: 'ready', approval: 'yes', details: {} };
    this.step();
    const attrs = this.attrs(move.nodeId)!;
    this.set(move.nodeId, { ...attrs, parentId: move.parentId } as never);
    return { status: 'applied', details: {} };
  };
}

const link = (id: string) => 'https://notes.example/w/' + id;

async function run(
  folder: string,
  { from = 'new', seed }: { from?: string; seed?: (server: Fake) => void } = {}
) {
  let server!: Fake;
  await withPlan(join(folder, 'old'), (old) => {
    server = new Fake(old);
  });
  seed?.(server);
  const memory = emptyMemory();
  const withPlans = <T>(use: (old: Plan, source: Plan) => Promise<T>) =>
    withPlan(join(folder, 'old'), (old) =>
      from === 'old'
        ? use(old, old)
        : withPlan(join(folder, from), (source) => use(old, source))
    );
  const plan = (address: string, other?: string, overwrite: string[] = []) =>
    withPlans(async (old, source) => {
      const redo = new PageRedo(
        old,
        source,
        server,
        memory,
        new Set(overwrite)
      );
      const choice = redo.choose(
        onePage(old, address, link),
        other ? onePage(old, other, link) : undefined
      );
      assert(choice.status === 'ready', 'A choice is needed');
      return redo.plan(choice);
    });
  const apply = (plan: RedoPlan) =>
    applyRedo(
      server,
      plan,
      memory,
      async () => {},
      (write) =>
        write(
          new Map(
            plan.uploads.map(({ path, size }) => [
              path,
              { size } as unknown as ArchiveFile,
            ])
          )
        )
    );
  return { server, memory, plan, apply, withPlans };
}

const pagePath = 'Team ' + notion(1) + '.html';
const childPath = (n: number, name: string) =>
  'Team ' + notion(1) + '/' + name + ' ' + notion(n) + '.html';
const team = (body: Item['body'], files: string[] = []): Item => ({
  key: 'team',
  type: 'page',
  path: pagePath,
  parent: '',
  name: 'Team',
  notionId: notion(1),
  body,
  files,
});
const child = (
  n: number,
  name: string,
  parent: string,
  body: Item['body']
): Item => ({
  key: name,
  type: 'page',
  path: childPath(n, name),
  parent,
  name,
  notionId: notion(n),
  body,
});
const at = idOf('old', 'page', 'team');

/** An import that lost text, an attachment and a page, and misplaced one. */
async function writeBroken(folder: string) {
  await writePlan(
    join(folder, 'old'),
    'old',
    [
      team(['Welcome']),
      child(2, 'Notes', 'team', ['Notes text']),
      child(4, 'Deep', 'team', ['Deep text']),
    ],
    { applied: true }
  );
  await writePlan(join(folder, 'new'), 'new', [
    team(['Welcome', 'Second line', { file: 'plan.txt' }], ['plan.txt']),
    child(2, 'Notes', 'team', ['Notes text']),
    child(3, 'Lost', 'team', ['Lost text']),
    child(4, 'Deep', 'Notes', ['Deep text']),
  ]);
}

test('brings back text, an attachment and a page at the same address', () =>
  withFolder(async (folder) => {
    await writeBroken(folder);
    const { server, plan, apply } = await run(folder);
    const first = Object.keys(server.content(at)!.blocks);
    const found = await plan(at);
    assert.deepEqual(
      found.creates.map(({ kind, title }) => [kind, title]).sort(),
      [
        ['file', 'plan.txt'],
        ['page', 'Lost'],
      ]
    );
    assert.deepEqual(
      found.moves.map(({ title, toTitle }) => [title, toTitle]),
      [['Deep', 'Notes']]
    );
    assert.deepEqual([found.edited, found.left], [[], []]);
    assert.equal(server.writes, 0);
    const report = redoReport(found, {
      language: 'en',
      link,
      command: 'redo URL',
      approval: approvalOf(found),
    });
    assert.match(report, /Add the page "Lost"/);
    assert.match(report, /\+ Second line/);
    assert.match(report, /--approve=[a-f0-9]{64}/);

    await apply(found);
    assert.deepEqual(server.lines(at), [
      'Welcome',
      'Second line',
      '[file] plan.txt',
    ]);
    assert.deepEqual(server.inside(at), ['Lost', 'Notes', 'plan.txt']);
    assert.deepEqual(server.inside(idOf('old', 'page', 'Notes')), ['Deep']);
    assert.deepEqual(server.lines(idOf('new', 'page', 'Lost')), ['Lost text']);
    assert(server.contents.has(fileId('new', 'plan.txt')));
    // What was there keeps its ID, for links and comments.
    assert(first.every((id) => server.content(at)!.blocks[id]));

    const again = await plan(at);
    assert.equal(changesAnything(again), false, JSON.stringify(again));
    assert.deepEqual([again.edited, again.left], [[], []]);
  }));

test('a run that stopped anywhere carries on without adding things twice', () =>
  withFolder(async (folder) => {
    await writeBroken(folder);
    for (let writes = 0; ; writes++) {
      const { server, plan, apply } = await run(folder);
      server.failAfter = writes;
      const stopped = await apply(await plan(at)).then(
        () => false,
        () => true
      );
      server.failAfter = Infinity;
      if (stopped) await apply(await plan(at));
      assert.deepEqual(server.inside(at), ['Lost', 'Notes', 'plan.txt']);
      assert.equal(server.nodes.size, 5, 'after ' + writes);
      assert.equal(changesAnything(await plan(at)), false, 'after ' + writes);
      if (!stopped) {
        assert(writes > 4);
        return;
      }
    }
  }));

test('leaves alone what people changed until told otherwise', () =>
  withFolder(async (folder) => {
    await writeBroken(folder);
    const { server, plan, apply } = await run(folder);
    const body = server.content(at)!;
    const block = Object.values(body.blocks)[0]!;
    const added = {
      id: 'mine'.padEnd(26, '0') + 'pg',
      type: 'page',
      parentId: at,
      index: 'a9',
      attrs: { id: 'mine'.padEnd(26, '0') + 'pg' },
    };
    server.set(added.id, {
      type: 'page',
      name: 'Mine',
      parentId: at,
    } as NodeAttributes);
    server.write(at, {
      ...body,
      blocks: {
        [block.id]: {
          ...block,
          content: [{ type: 'text', text: 'Welcome, all' }],
        },
        [added.id]: added,
      },
    });
    const found = await plan(at);
    assert.deepEqual(
      found.bodies.map(({ title }) => title),
      ['Lost']
    );
    const [edit] = found.edited;
    assert.equal(edit?.what, 'body');
    assert.deepEqual(edit.now, ['Welcome, all', '[page] Mine']);
    assert.deepEqual(
      found.creates.map(({ title }) => title),
      ['Lost'],
      'An attachment the text would not show is not added'
    );
    assert.deepEqual(found.uploads, []);
    await apply(found);
    assert.deepEqual(server.lines(at), ['Welcome, all', '[page] Mine']);

    const told = await plan(at, undefined, [at]);
    assert.deepEqual(told.edited, []);
    await apply(told);
    // The page somebody added stays in sight.
    assert.deepEqual(server.lines(at), [
      'Welcome',
      'Second line',
      '[file] plan.txt',
      '[page] Mine',
    ]);
    assert.equal(changesAnything(await plan(at)), false);

    // An edit after the redo is somebody's too.
    const now = server.content(at)!;
    const line = Object.values(now.blocks).find(
      ({ content }) => content?.[0]?.text === 'Second line'
    )!;
    line.content = [{ type: 'text', text: 'Changed again' }];
    server.write(at, now);
    const later = await plan(at);
    assert.equal(changesAnything(later), false);
    assert.deepEqual(
      later.edited.map(({ what }) => what),
      ['body']
    );
  }));

test('an empty paragraph the editor adds is not an edit', () =>
  withFolder(async (folder) => {
    await writeBroken(folder);
    const { server, plan } = await run(folder);
    const body = server.content(at)!;
    server.write(at, {
      ...body,
      blocks: {
        ...body.blocks,
        empty: {
          id: 'empty',
          type: 'paragraph',
          parentId: at,
          index: 'a9',
          content: [],
        },
      },
    });
    assert.deepEqual((await plan(at)).edited, []);
  }));

test('does not add a page somebody put back by hand', () =>
  withFolder(async (folder) => {
    await writeBroken(folder);
    const { plan } = await run(folder, {
      seed: (server) =>
        server.set('hand'.padEnd(26, '0') + 'pg', {
          type: 'page',
          name: 'Lost',
          parentId: at,
        } as NodeAttributes),
    });
    const found = await plan(at);
    assert.deepEqual(
      found.creates.map(({ title }) => title),
      ['plan.txt']
    );
    assert.deepEqual(
      found.left.map(({ why, title }) => [why, title]),
      [['same-name', 'Lost']]
    );
  }));

test('puts the page of a row into the row, attachments included', () =>
  withFolder(async (folder) => {
    await writeTasks(folder);
    const page = idOf('old', 'page', 'Fix');
    const row = idOf('old', 'record', 'row0');
    for (const address of [page, row]) {
      const { server, plan, apply } = await run(folder);
      const found = await plan(address);
      assert.equal(found.target.id, row);
      assert.equal(found.copiedFrom?.id, page);
      await apply(found);
      assert.deepEqual(server.lines(row), ['Fix body', '[file] log.txt']);
      // The row has an attachment of its own, not one of the page.
      assert.deepEqual(server.inside(row), ['log.txt']);
      assert(server.contents.has(fileId('new', 'log.txt')));
      assert.equal(server.lines(page).length, 3);
      assert.equal(changesAnything(await plan(address)), false);
    }
    // A page no row was found for asks for one.
    const { plan, server, apply } = await run(folder);
    const ship = idOf('old', 'page', 'Ship');
    const other = idOf('old', 'record', 'row2');
    const found = await plan(ship, other);
    await apply(found);
    assert.deepEqual(server.lines(other), ['Ship body']);
    assert.equal(
      nameOf(server.attrs(other)!),
      'Ship @today',
      'A title from the table stays'
    );
  }));

const column = (id: string, name: string, more: object) => ({
  [id]: { id, name, index: 'a0', ...more },
});
const values = (plan: string, status: string, wrong: boolean) => {
  const s = plan + 'status';
  const items: Item[] = [
    {
      key: 'tasks',
      type: 'database',
      path: tasks,
      parent: '',
      name: 'Tasks',
      notionId: notion(9),
      fields: {
        ...column(s, 'Status', {
          type: 'select',
          options: {
            [plan + 'open']: {
              id: plan + 'open',
              name: 'Open',
              color: 'gray',
              index: 'a0',
            },
            [plan + 'done']: {
              id: plan + 'done',
              name: 'Done',
              color: 'gray',
              index: 'a1',
            },
          },
        }),
        ...column(plan + 'due', 'Due', { type: 'date' }),
        ...column(plan + 'next', 'Next', {
          type: 'relation',
          databaseId: idOf(plan, 'database', 'tasks'),
        }),
        ...(wrong ? {} : column(plan + 'extra', 'Extra', { type: 'text' })),
      },
    },
    ...['One', 'Two'].map(
      (name, n): Item => ({
        key: name,
        type: 'record',
        path: detached(n + 1, name),
        parent: 'tasks',
        name,
        notionId: notion(n + 1),
        fields:
          name === 'Two'
            ? {}
            : {
                [s]: { type: 'string', value: plan + status },
                [plan + 'due']: {
                  type: 'string',
                  value: wrong ? '2026-01-02' : '2026-02-01',
                },
                ...(!wrong && {
                  [plan + 'next']: {
                    type: 'string_array',
                    value: [idOf(plan, 'record', 'Two')],
                  },
                  [plan + 'extra']: { type: 'text', value: 'More' },
                }),
              },
      })
    ),
  ];
  return items;
};

test('corrects values in the columns and options that are there', () =>
  withFolder(async (folder) => {
    await writePlan(join(folder, 'old'), 'old', values('old', 'open', true), {
      applied: true,
    });
    await writePlan(join(folder, 'new'), 'new', values('new', 'done', false));
    const one = idOf('old', 'record', 'One');
    const { server, plan, apply } = await run(folder);
    const attrs = server.attrs(one)!;
    assert(attrs.type === 'record');
    server.set(one, {
      ...attrs,
      fields: {
        ...attrs.fields,
        olddue: { type: 'string', value: '2026-03-03' },
      },
    });
    const found = await plan(one);
    assert.deepEqual(found.values[0]?.lines, [
      { column: 'Status', now: 'Open', next: 'Done' },
      { column: 'Next', now: '', next: 'Two' },
    ]);
    assert.deepEqual(found.edited[0]?.now, ['Due: 2026-03-03']);
    assert.deepEqual(
      found.left.map(({ why, names }) => [why, names]),
      [['column', ['Extra']]]
    );
    await apply(found);
    const now = server.attrs(one)!;
    assert(now.type === 'record');
    assert.deepEqual(
      Object.entries(now.fields).map(([id, { value }]) => [id, value]),
      [
        ['oldstatus', 'olddone'],
        ['olddue', '2026-03-03'],
        ['oldnext', [idOf('old', 'record', 'Two')]],
      ]
    );
    assert.equal(changesAnything(await plan(one)), false);
  }));

test('takes one page exported again, by its Notion ID', () =>
  withFolder(async (folder) => {
    await writeBroken(folder);
    // Another ZIP: other paths, other checksum, and only this page in it.
    await writePlan(
      join(folder, 'single'),
      'one',
      [
        {
          ...team(
            [
              'Welcome',
              'Written later',
              { text: 'Lost', href: 'https://www.notion.so/Lost-' + notion(3) },
            ],
            []
          ),
          path: 'Export/Team ' + notion(1) + '.html',
        },
        {
          ...child(3, 'Lost', 'team', ['Lost text']),
          path: 'Export/Team/Lost ' + notion(3) + '.html',
        },
      ],
      { sha256: 'b'.repeat(64) }
    );
    const { server, plan, apply } = await run(folder, { from: 'single' });
    const found = await plan(at);
    assert.deepEqual(found.moves, []);
    await apply(found);
    assert.deepEqual(server.lines(at), ['Welcome', 'Written later', 'Lost']);
    // A link to a page added just now leads there, not to Notion.
    assert.match(
      JSON.stringify(server.content(at)),
      new RegExp('/' + idOf('one', 'page', 'Lost') + '"')
    );
    assert.deepEqual(server.inside(at), ['Deep', 'Lost', 'Notes']);
    assert.equal(changesAnything(await plan(at)), false);
  }));

test('without a newer plan it puts back what the import had', () =>
  withFolder(async (folder) => {
    await writeBroken(folder);
    const { server, plan, apply } = await run(folder, { from: 'old' });
    assert.equal(changesAnything(await plan(at)), false);
    server.write(at, { type: 'rich_text', blocks: {} });
    const emptied = await plan(at);
    assert.equal(changesAnything(emptied), false);
    assert.equal(emptied.edited.length, 1);
    await apply(await plan(at, undefined, [at]));
    assert.deepEqual(server.lines(at), ['Welcome']);
  }));

const gone = (plan: RedoPlan) =>
  plan.left.filter(({ why }) => why === 'gone').map(({ title }) => title);

test('leaves out what a person removed after it was added', () =>
  withFolder(async (folder) => {
    await writeBroken(folder);
    const lost = idOf('new', 'page', 'Lost');
    const file = fileId('new', 'plan.txt');
    const { server, plan, apply } = await run(folder);
    await apply(await plan(at));
    server.remove(lost);
    server.remove(file);

    const found = await plan(at);
    assert.equal(changesAnything(found), false);
    assert.deepEqual(gone(found).sort(), ['Lost', 'plan.txt']);
    // Its place in the text stays for when it is taken out of the trash.
    assert.match(JSON.stringify(server.content(at)), new RegExp(file));

    // The rest is still brought over, without the attachment.
    server.write(at, { type: 'rich_text', blocks: {} });
    const told = await plan(at, undefined, [at]);
    assert.deepEqual([told.creates, told.uploads], [[], []]);
    await apply(told);
    assert.deepEqual(server.lines(at), ['Welcome', 'Second line']);
    assert.equal(changesAnything(await plan(at)), false);
    assert.deepEqual(
      [server.nodes.has(lost), server.nodes.has(file)],
      [false, false]
    );
  }));

test('finishes with a memory that does not say what was created', () =>
  withFolder(async (folder) => {
    await writeBroken(folder);
    const { server, memory, plan, apply } = await run(folder);
    await apply(await plan(at));
    // As written before this was noted.
    delete (memory as { created?: unknown }).created;
    server.remove(idOf('new', 'page', 'Lost'));
    server.remove(fileId('new', 'plan.txt'));
    await apply(await plan(at));
    const found = await plan(at);
    assert.equal(changesAnything(found), false);
    assert.deepEqual(gone(found).sort(), ['Lost', 'plan.txt']);
  }));

test('leaves out what a person removed from the import', () =>
  withFolder(async (folder) => {
    await writePlan(
      join(folder, 'old'),
      'old',
      [
        team(['Welcome', { file: 'old.txt' }], ['old.txt']),
        child(2, 'Notes', 'team', ['Notes text']),
        child(4, 'Deep', 'team', ['Deep text']),
      ],
      { applied: true }
    );
    await writePlan(join(folder, 'new'), 'new', [
      team(['Welcome', { file: 'old.txt' }, 'Second line'], ['old.txt']),
      child(2, 'Notes', 'team', ['Notes text']),
      child(4, 'Deep', 'Notes', ['Deep text']),
    ]);
    const { server, plan, apply } = await run(folder);
    server.remove(idOf('old', 'page', 'Notes'));
    server.remove(fileId('old', 'old.txt'));
    const found = await plan(at);
    assert.deepEqual(gone(found).sort(), ['Notes', 'old.txt']);
    await apply(found);
    // The text still had the attachment, so its place stays.
    assert.equal(server.lines(at).length, 3);
    assert.equal(changesAnything(await plan(at)), false);

    // It belongs in a page that was removed, so it stays where it is.
    const deep = await plan(idOf('old', 'page', 'Deep'));
    assert.equal(changesAnything(deep), false);
    assert.deepEqual(
      deep.left.map(({ why, names }) => [why, names]),
      [['place', ['Notes']]]
    );
  }));

test('leaves out a removed database, or a row of one it added', () =>
  withFolder(async (folder) => {
    const list = (rows: string[]): Item[] => [
      { ...team(['Welcome']), key: 'team' },
      {
        key: 'list',
        type: 'database',
        path: 'Team ' + notion(1) + '/List ' + notion(8) + '.csv',
        parent: 'team',
        name: 'List',
        notionId: notion(8),
        fields: {},
      },
      ...rows.map(
        (name, n): Item => ({
          key: name,
          type: 'record',
          path:
            'Team ' +
            notion(1) +
            '/List/' +
            name +
            ' ' +
            notion(20 + n) +
            '.html',
          parent: 'list',
          name,
          notionId: notion(20 + n),
          fields: {},
          body: [name + ' text'],
        })
      ),
    ];
    await writePlan(join(folder, 'old'), 'old', [team(['Welcome'])], {
      applied: true,
    });
    await writePlan(join(folder, 'new'), 'new', list(['One', 'Two']));
    const { server, plan, apply } = await run(folder);
    await apply(await plan(at));
    const database = idOf('new', 'database', 'list');
    assert.deepEqual(server.inside(at), ['List']);

    server.remove(idOf('new', 'record', 'One'));
    const row = await plan(at);
    assert.equal(changesAnything(row), false);
    assert.deepEqual(gone(row), ['One']);

    server.remove(database);
    const whole = await plan(at);
    assert.equal(changesAnything(whole), false);
    assert.deepEqual(gone(whole), ['List']);
  }));

test('a restored part comes back where it was, and text people wrote stays', () =>
  withFolder(async (folder) => {
    // In the text itself, and as the only thing in a list item.
    for (const alone of [false, true]) {
      const where = join(folder, String(alone));
      const database = idOf('new', 'database', 'list');
      const lost = idOf('new', 'page', 'Lost');
      await writePlan(join(where, 'old'), 'old', [team(['Welcome'])], {
        applied: true,
      });
      await writePlan(join(where, 'new'), 'new', [
        team(
          ['Welcome', { file: 'plan.txt' }, 'Middle', 'List', 'Lost', 'Last'],
          ['plan.txt']
        ),
        {
          key: 'list',
          type: 'database',
          path: 'Team ' + notion(1) + '/List ' + notion(8) + '.csv',
          parent: 'team',
          name: 'List',
          notionId: notion(8),
          fields: {},
        },
        child(3, 'Lost', 'team', ['Lost text']),
      ]);
      const file = fileId('new', 'plan.txt');
      const names = { [file]: 'plan.txt', [database]: 'List', [lost]: 'Lost' };
      const ids = Object.keys(names);
      await withCheckpoint(join(where, 'new'), async (db) => {
        const team = idOf('new', 'page', 'team');
        const body = new YDoc(
          [...bodyMutations(db, team)].map(({ data }) => data.data),
          team
        ).getObject<RichTextContent>();
        for (const [id, type] of [
          [database, 'database'],
          [lost, 'page'],
        ] as const) {
          const line = Object.values(body.blocks).find(
            ({ content }) => content?.[0]?.text === names[id]
          )!;
          delete body.blocks[line.id];
          const { parentId, index } = line;
          body.blocks[id] = { id, type, parentId, index, attrs: { id } };
        }
        for (const id of alone ? ids : []) {
          const block = body.blocks[id]!;
          const list = id.slice(0, 20) + 'listbl';
          const item = id.slice(0, 20) + 'itembl';
          Object.assign(body.blocks, {
            [list]: { ...block, id: list, type: 'bulletList', attrs: null },
            [item]: {
              id: item,
              type: 'listItem',
              parentId: list,
              index: 'a0',
            },
            [id]: { ...block, parentId: item, index: 'a0' },
          });
        }
        db.prepare('DELETE FROM body_updates WHERE node_id=?').run(team);
        const { updates } = planDocument(team, body.blocks);
        for (const [n, update] of updates.entries())
          db.prepare(
            'INSERT INTO body_updates(node_id,position,payload) VALUES(?,?,?)'
          ).run(team, n, JSON.stringify(update));
      });
      const { server, plan, apply } = await run(where);
      await apply(await plan(at));
      const shown = server.lines(at);
      assert.equal(shown.length, 6);

      for (const id of ids) server.putInTrash(id);
      const edit = () => {
        const body = server.content(at)!;
        const line = Object.values(body.blocks).find(
          ({ content }) => content?.[0]?.text === 'Last'
        )!;
        line.content = [{ type: 'text', text: 'Edited' }];
        // As an earlier version left it. The text must not keep that ID.
        body.blocks[file] = {
          id: file,
          type: 'paragraph',
          parentId: at,
          index: 'Zz',
          content: [],
        };
        server.write(at, body);
      };
      const counts: number[] = [];
      for (let n = 0; n < 3; n++) {
        edit();
        await apply(await plan(at, undefined, [at]));
        counts.push(Object.keys(server.content(at)!.blocks).length);
        assert(ids.every((id) => !server.content(at)!.blocks[id]));
        const again = await plan(at);
        assert.equal(changesAnything(again), false);
        assert.deepEqual(again.edited, []);
      }
      assert.equal(new Set(counts).size, 1, 'No empty paragraphs pile up');

      for (const id of ids) {
        // Somebody writes where it was: in the paragraph there, or a new one.
        const body = server.content(at)!;
        const { block } = server.trashed.get(id)!;
        const empty = Object.values(body.blocks).find(
          ({ type, parentId, content }) =>
            type === 'paragraph' &&
            parentId === block.parentId &&
            !content?.length
        );
        const paragraph = empty ?? {
          id: generateId(IdType.Block),
          type: 'paragraph',
          parentId: block.parentId,
          index: block.index + 'V',
        };
        body.blocks[paragraph.id] = {
          ...paragraph,
          content: [{ type: 'text', text: 'By hand' }],
        };
        server.write(at, body);
        server.restore(id);
        assert.deepEqual(
          server.lines(at).filter((line) => line !== 'By hand'),
          shown.filter((line) =>
            ids.every((other) => other === id || !line.includes(names[other]!))
          ),
          'It is in the text again, in its place'
        );
        server.putInTrash(id);
        assert(server.lines(at).includes('By hand'));
        const left = server.content(at)!;
        delete left.blocks[paragraph.id];
        if (empty) left.blocks[empty.id] = { ...empty, content: [] };
        server.write(at, left);
      }
      for (const id of ids) server.restore(id);
      const restored = await plan(at);
      assert.deepEqual(server.lines(at), shown);
      assert.equal(changesAnything(restored), false);
      assert.deepEqual([restored.edited, gone(restored)], [[], []]);
    }
  }));
