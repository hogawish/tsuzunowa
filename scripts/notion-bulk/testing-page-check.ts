import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  FileStatus,
  richTextContentSchema,
  type PageExportSnapshot,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';

import { putMeta, withCheckpoint } from './checkpoint';
import type { LiveReader } from './page-check';

export const target = {
  apiUrl: 'http://localhost',
  workspaceId: 'workspace'.padEnd(26, '0') + 'wc',
  userId: 'user'.padEnd(26, '0') + 'us',
  parentId: 'top'.padEnd(26, '0') + 'pg',
};
export const zip = 'a'.repeat(64);
export const notion = (n: number) => String(n).padStart(32, '0');

export type Item = {
  key: string;
  type: 'page' | 'database' | 'record';
  path: string;
  parent: string;
  name: string;
  notionId?: string;
  fields?: Record<string, unknown>;
  /** Text of each paragraph, or the key of an item the block shows. */
  body?: (
    | string
    | { text: string; href: string }
    | { file: string }
    | { database: string; inline?: boolean }
  )[];
  files?: string[];
};

const suffix = { page: 'pg', database: 'db', record: 'rc' };
export const idOf = (plan: string, type: keyof typeof suffix, key: string) =>
  (plan + key).toLowerCase().replaceAll(' ', '').padEnd(26, '0') + suffix[type];

export const fileId = (plan: string, name: string) =>
  (plan + name).padEnd(26, '0') + 'fi';

/** Writes a plan as the importer would, with IDs of its own. */
export async function writePlan(
  directory: string,
  plan: string,
  items: Item[],
  {
    summary = {},
    sha256 = zip,
    applied = false,
  }: { summary?: object; sha256?: string; applied?: boolean } = {}
) {
  const ids = new Map(items.map((i) => [i.key, idOf(plan, i.type, i.key)]));
  await withCheckpoint(directory, async (db) => {
    putMeta(db, 'binding', { sha256, selection: { target } });
    putMeta(db, 'summary', { rootId: 'none', warnings: [], ...summary });
    for (const item of items) {
      const id = ids.get(item.key)!;
      const parent = ids.get(item.parent) ?? target.parentId;
      db.prepare(
        'INSERT INTO nodes(id,path,parent_id,attrs,created) VALUES(?,?,?,?,?)'
      ).run(
        id,
        item.path,
        parent,
        JSON.stringify({
          type: item.type,
          name: item.name,
          parentId: parent,
          ...(item.type === 'record' && { databaseId: parent }),
          ...(item.type !== 'page' && { fields: item.fields ?? {} }),
          ...(item.notionId && { metadata: { 'notion.id': item.notionId } }),
        }),
        Number(applied)
      );
      for (const file of item.files ?? []) {
        db.prepare('INSERT INTO files(id,owner,path,size) VALUES(?,?,?,1)').run(
          fileId(plan, file),
          id,
          'files/' + file
        );
        db.prepare(
          'INSERT INTO nodes(id,path,parent_id,attrs,created) VALUES(?,?,?,?,?)'
        ).run(
          fileId(plan, file),
          item.path + '#file-' + file,
          id,
          JSON.stringify({
            type: 'file',
            parentId: id,
            subtype: 'other',
            name: file,
            originalName: file,
            mimeType: 'text/plain',
            extension: '.txt',
            size: 1,
            version: '1',
            status: FileStatus.Pending,
          }),
          Number(applied)
        );
      }
      if (!item.body) continue;
      const doc = new YDoc();
      doc.update(richTextContentSchema, {
        type: 'rich_text',
        blocks: Object.fromEntries(
          item.body.map((line, n) => {
            const block = (plan + item.key + n).padEnd(26, '0') + 'bl';
            const base = { id: block, parentId: id, index: 'a' + n };
            if (typeof line === 'string')
              return [
                block,
                {
                  ...base,
                  type: 'paragraph',
                  content: [{ type: 'text', text: line }],
                },
              ];
            if ('text' in line)
              return [
                block,
                {
                  ...base,
                  type: 'paragraph',
                  content: [
                    {
                      type: 'text',
                      text: line.text,
                      marks: [{ type: 'link', attrs: { href: line.href } }],
                    },
                  ],
                },
              ];
            return [
              'file' in line ? fileId(plan, line.file) : block,
              'file' in line
                ? {
                    ...base,
                    id: fileId(plan, line.file),
                    type: 'file',
                  }
                : {
                    ...base,
                    type: 'database',
                    attrs: { id: ids.get(line.database)!, inline: true },
                  },
            ];
          })
        ),
      });
      db.prepare(
        'INSERT INTO body_updates(node_id,position,payload,saved) VALUES(?,0,?,?)'
      ).run(
        id,
        JSON.stringify({
          type: 'document.update',
          data: { data: doc.getEncodedState() },
        }),
        Number(applied)
      );
    }
  });
}

export async function withFolder(run: (folder: string) => Promise<void>) {
  const folder = await mkdtemp(join(tmpdir(), 'page-check-'));
  try {
    await run(folder);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/** A server that answers from the given pages and refuses everything else. */
export const answers = (
  pages: Record<string, Partial<PageExportSnapshot>>
): LiveReader & { asked: string[] } => {
  const asked: string[] = [];
  return {
    asked,
    snapshot: async (id) => {
      asked.push(id);
      if (!pages[id])
        throw Object.assign(new Error('Not found'), { status: 404 });
      return {
        id,
        name: '',
        kind: 'page',
        content: null,
        files: [],
        children: [],
        nextOffset: null,
        ...pages[id],
      } as PageExportSnapshot;
    },
  };
};

const field = (id: string, name: string, type = 'text') => ({
  [id]: { id, name, type, index: 'a0' },
});

/**
 * A table of three rows whose first import found no page for any of them, and
 * a newer reading that joined one of the pages to its row.
 */
export const tasks = 'Team/Tasks ' + notion(9) + '.csv';
export const detached = (n: number, title: string) =>
  'Team/Tasks/' + title + ' ' + notion(n) + '.html';

export async function writeTasks(
  folder: string,
  { reported = true, sha256 = zip } = {}
) {
  const report = {
    rowBodyDifferences: [
      { path: detached(1, 'Fix'), code: 'row-body-owner-unconfirmed' },
      { path: detached(2, 'Ship'), code: 'row-body-owner-unconfirmed' },
    ],
  };
  const page = (n: number, title: string): Item => ({
    key: title,
    type: 'page',
    path: detached(n, title),
    parent: 'team',
    name: title,
    notionId: notion(n),
    body: ['Status Done', title + ' body', { file: 'log.txt' }],
    files: ['log.txt'],
  });
  const row = (n: number, name: string, status: string): Item => ({
    key: 'row' + n,
    type: 'record',
    path: tasks + '#row-' + n,
    parent: 'tasks',
    name,
    fields: { status: { type: 'text', value: status } },
  });
  const team: Item = {
    key: 'team',
    type: 'page',
    path: 'Team.html',
    parent: '',
    name: 'Team',
    body: ['Welcome'],
  };
  const table: Item = {
    key: 'tasks',
    type: 'database',
    path: tasks,
    parent: 'team',
    name: 'Tasks',
    notionId: notion(9),
    fields: field('status', 'Status'),
  };
  await writePlan(
    join(folder, 'old'),
    'old',
    [
      team,
      table,
      row(0, 'Fix', 'Done'),
      row(1, 'Fix', 'Open'),
      row(2, 'Ship @today', 'Done'),
      page(1, 'Fix'),
      { ...page(2, 'Ship'), files: [], body: ['Ship body'] },
    ],
    { summary: reported ? report : {}, applied: true, sha256 }
  );
  await writePlan(
    join(folder, 'new'),
    'new',
    [
      team,
      table,
      row(1, 'Fix', 'Open'),
      row(2, 'Ship @today', 'Done'),
      {
        ...page(1, 'Fix'),
        type: 'record',
        parent: 'tasks',
        fields: { status: { type: 'text', value: 'Done' } },
        body: ['Fix body', { file: 'log.txt' }],
      },
      { ...page(2, 'Ship'), files: [], body: ['Ship body'] },
    ],
    { sha256 }
  );
}
