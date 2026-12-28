import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import Zip from 'adm-zip';

import {
  type NodeAttributes,
  type Mutation,
  type DatabaseViewAttributes,
  type FieldAttributes,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';

import { withArchive } from './archive';
import {
  attributes,
  bodyMutations,
  putMeta,
  withCheckpoint,
  type PlannedNode,
} from './checkpoint';
import { enrichDatabase } from './enrich';
import { buildPlan } from './plan';
import type { EnrichmentDatabase, RecordMetadata } from './transfer';
import { stableId } from '../../.claude/notion-connected-migration/database.mjs';
import { createNotionApi } from '../../.claude/notion-connected-migration/notion-api.mjs';

const parent = 'Parent 11111111111111111111111111111111';
const dbPath = 'Tasks 22222222222222222222222222222222';
const rowPath = 'Build 33333333333333333333333333333333.html';
const dbId = '22222222222222222222222222222222';
const rowId = '33333333333333333333333333333333';
const sourceId = '44444444444444444444444444444444';
const tableId = '55555555555555555555555555555555';
const boardId = '66666666666666666666666666666666';
const galleryId = '77777777777777777777777777777777';
const member = '88888888888888888888888888us';
const target = {
  workspaceId: 'workspaceid',
  parentId: 'parentid',
  userId: 'userid',
  apiUrl: 'http://localhost:4000',
};
const children = (id: string, href: string, label: string) =>
  '<figure class="link-to-page" id="' +
  id +
  '"><a href="' +
  href.replaceAll(' ', '%20') +
  '">' +
  label +
  '</a></figure>';
const list = (results: unknown[]) => ({ has_more: false, results });
const page = (html: string) => '<div class="page-body">' + html + '</div>';

test('ZIP timeline enrichment uses checkpoint range IDs and replays without field or body writes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'notion-range-binding-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const zip = new Zip(),
    range = 'January 5, 2026 → January 9, 2026';
  zip.addFile(dbPath + '.csv', Buffer.from('Name,Term\nBuild,"' + range + '"'));
  zip.addFile(
    dbPath + '/' + rowPath,
    Buffer.from(
      '<table class="properties"><tr class="property-row-date"><th>Term</th><td>' +
        range +
        '</td></tr></table>' +
        page('<p>Range body sentinel</p>')
    )
  );
  const path = join(dir, 'range.zip');
  zip.writeZip(path);
  await withCheckpoint(dir, async (db) => {
    await withArchive(
      path,
      dir,
      { maxEntries: 20, maxExpandedBytes: 1e6 },
      (archive) => buildPlan(db, archive, 'Range')
    );
    db.exec('UPDATE nodes SET created=1');
    putMeta(db, 'verification', { fixture: true });
    const row = db
      .prepare(
        "SELECT * FROM nodes WHERE json_extract(attrs,'$.type')='database'"
      )
      .get() as PlannedNode;
    const attrs = attributes(row);
    assert.equal(attrs.type, 'database');
    if (attrs.type !== 'database') throw Error('expected DB');
    const views: EnrichmentDatabase['views'] = [];
    const fields = structuredClone(attrs.fields);
    const client = {
      enrichmentDatabase: async () => ({
        id: row.id,
        parentId: row.parent_id,
        fields,
        views: structuredClone(views),
      }),
      mutate: async (mutations: Mutation[]) => {
        for (const mutation of mutations) {
          assert.equal(mutation.type, 'node.create');
          if (mutation.type !== 'node.create') throw Error('no record writes');
          const next = new YDoc(
            mutation.data.data
          ).getObject<DatabaseViewAttributes>();
          assert.equal(next.type, 'database_view');
          views.push({ id: mutation.data.nodeId, attributes: next });
        }
        return mutations.map(({ id }) => ({ id, status: 200 }));
      },
    } as unknown as Parameters<typeof enrichDatabase>[1];
    const api = createNotionApi('synthetic', {
      spacingMs: 0,
      request: async (input) => {
        const url = new URL(String(input)),
          p = url.pathname.replace(/^\/v1/, '');
        if (p === '/data_sources/' + sourceId)
          return Response.json({
            object: 'data_source',
            id: sourceId,
            parent: { database_id: dbId },
            properties: {
              Term: { id: 'term', name: 'Term', type: 'date', date: {} },
            },
          });
        if (p === '/views') return Response.json(list([{ id: tableId }]));
        assert.equal(p, '/views/' + tableId);
        return Response.json({
          object: 'view',
          id: tableId,
          parent: { database_id: dbId },
          data_source_id: sourceId,
          name: 'Range timeline',
          type: 'timeline',
          configuration: { date_property_id: 'term', group_by: null },
        });
      },
    });
    const before = db.prepare('SELECT attrs FROM nodes ORDER BY rowid').all();
    const first = await enrichDatabase(
      db,
      client,
      target,
      { databaseId: row.id, dataSourceId: sourceId },
      dir,
      false,
      api
    );
    assert.equal(first.viewsAdded, 1);
    const end = Object.values(fields).find(
      ({ name }) => name === 'Term(終了)'
    )!;
    assert.equal(views[0]!.attributes.timeline?.endFieldId, end.id);
    assert.equal(
      (
        await enrichDatabase(
          db,
          client,
          target,
          { databaseId: row.id, dataSourceId: sourceId },
          dir,
          false,
          api
        )
      ).viewsAdded,
      0
    );
    assert.deepEqual(
      db.prepare('SELECT attrs FROM nodes ORDER BY rowid').all(),
      before
    );
    assert.deepEqual(fields, attrs.fields);
    fields[end.id] = { ...fields[end.id]!, name: 'Human custom end' };
    const oldViews = structuredClone(views);
    await enrichDatabase(
      db,
      client,
      target,
      { databaseId: row.id, dataSourceId: sourceId },
      dir,
      false,
      api
    );
    const report = JSON.parse(
      await readFile(join(dir, 'migration-report.enrich.json'), 'utf8')
    );
    assert(
      report.differences.some(
        ({ setting }: { setting?: string }) =>
          setting === 'unverified timeline range end: Term(終了)'
      )
    );
    assert.deepEqual(
      views,
      oldViews,
      'existing view is retained when its end definition changed'
    );
    assert.equal(fields[end.id]!.name, 'Human custom end');
  });
});

test('typed ZIP and API enrichment preserve the row body and hierarchy and converge on retry', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tsuzunowa-zip-enrich-'));
  try {
    const zip = new Zip();
    const files = {
      [parent + '.html']: page(children(dbId, dbPath + '.html', 'Tasks')),
      [dbPath + '.csv']: 'Name,Labels,Owner,Notes\nBuild,"A, B",Fixture,keep',
      [dbPath + '.html']: page(
        '<table class="collection-content"><tr><th>Name</th><th>Labels</th><th>Owner</th><th>Notes</th></tr>' +
          '<tr><td><a href="' +
          rowPath.replaceAll(' ', '%20') +
          '">Build</a></td>' +
          '<td><span class="selected-value">A</span><span class="selected-value">B</span></td><td>Fixture</td><td>keep</td></tr></table>'
      ),
      [rowPath]:
        '<table class="properties"><tr class="property-row-multi_select"><th>Labels</th><td>' +
        '<span class="selected-value select-value-color-red">A</span><span class="selected-value select-value-color-blue">B</span></td></tr>' +
        '<tr class="property-row-people"><th>Owner</th><td>Fixture</td></tr></table>' +
        page('<p>Keep the original row body.</p>'),
    };
    for (const [path, value] of Object.entries(files))
      zip.addFile(path, Buffer.from(value));
    const zipPath = join(dir, 'fixture.zip');
    zip.writeZip(zipPath);

    await withCheckpoint(dir, async (checkpoint) => {
      const planned = await withArchive(
        zipPath,
        dir,
        { maxEntries: 50, maxExpandedBytes: 1e6 },
        (archive) => buildPlan(checkpoint, archive, 'Test')
      );
      assert.equal(planned.records, 1);
      const node = (path: string) =>
        checkpoint
          .prepare('SELECT * FROM nodes WHERE path=?')
          .get(path) as PlannedNode;
      const databaseRow = node(dbPath + '.html');
      const recordRow = node(rowPath);
      const db = attributes(databaseRow);
      const record = attributes(recordRow);
      assert(db.type === 'database' && record.type === 'record');
      assert.equal(db.parentId, node(parent + '.html').id);
      assert.equal(record.parentId, databaseRow.id);
      const labels = Object.values(db.fields).find(
        ({ name }) => name === 'Labels'
      )!;
      assert.equal(labels.type, 'multi_select');
      if (labels.type !== 'multi_select') throw Error('Missing typed field');
      const selected = record.fields[labels.id];
      assert(selected?.type === 'string_array');
      assert.deepEqual(
        selected.value.map((id) => labels.options?.[id]?.name),
        ['A', 'B']
      );
      assert.deepEqual(
        selected.value.map((id) => labels.options?.[id]?.color),
        ['red', 'blue']
      );
      const savedBody = new YDoc(
        [...bodyMutations(checkpoint, recordRow.id)].map(
          ({ data }) => data.data
        )
      ).getObject();
      assert.match(JSON.stringify(savedBody), /Keep the original row body/);

      const emptyColumn: FieldAttributes = {
        id: 'stage-field',
        name: 'Stage',
        type: 'text',
        index: 'a8',
      };
      const storedRecord: RecordMetadata = {
        id: recordRow.id,
        databaseId: databaseRow.id,
        name: record.name,
        fields: {
          ...structuredClone(record.fields),
          // The import writes a text value into every column of every row, so
          // the column it found empty holds a blank here, not nothing.
          [emptyColumn.id]: { type: 'text', value: '' },
        },
      };
      // The server reads each value, not just the key: the blank above is not
      // a value, so the column may still be given its real type. fieldsInUse
      // on the server makes the same judgment.
      const inUse = (fields: RecordMetadata['fields']) =>
        Object.entries(fields)
          .filter(([, value]) => !(value.type === 'text' && value.value === ''))
          .map(([id]) => id);
      const destination: EnrichmentDatabase = {
        id: databaseRow.id,
        parentId: db.parentId,
        fields: {
          ...structuredClone(db.fields),
          // A column every ZIP row left empty: the import had no value to
          // read a type from, so it wrote text.
          [emptyColumn.id]: structuredClone(emptyColumn),
        },
        usedFields: inUse(storedRecord.fields),
        supportsTextCompanions: true,
        views: [
          {
            id: 'initial-table',
            attributes: {
              type: 'database_view',
              layout: 'table',
              parentId: databaseRow.id,
              name: 'Imported table',
              index: 'a0',
            },
          },
        ],
      };
      checkpoint
        .prepare(
          'INSERT INTO nodes(id,path,parent_id,attrs,created) VALUES (?,?,?,?,1)'
        )
        .run(
          'initial-table',
          'Tasks.csv#view',
          databaseRow.id,
          JSON.stringify(destination.views[0]!.attributes)
        );
      checkpoint.prepare('UPDATE nodes SET attrs=? WHERE id=?').run(
        JSON.stringify({
          ...db,
          fields: structuredClone(destination.fields),
        }),
        databaseRow.id
      );
      let writes = 0;
      let loseViewReply = true;
      const client = {
        enrichmentDatabase: async () => structuredClone(destination),
        enrichmentMembers: async (_id: string, emails: string[]) => {
          assert.equal(_id, databaseRow.id);
          assert.deepEqual(emails, [
            'fixture@example.invalid',
            'unknown@example.invalid',
          ]);
          return { ids: [member, null] };
        },
        record: async (id: string) =>
          id === recordRow.id ? structuredClone(storedRecord) : null,
        putEnrichment: async (id: string, path: string, payload: object) => {
          assert.equal(id, databaseRow.id);
          const fieldId = path.split('/').at(-1)!;
          writes++;
          if (path.endsWith('/typed-copy')) {
            const { sourceField, field, sourceName } = payload as {
              sourceName: string;
              sourceField: FieldAttributes;
              field: FieldAttributes;
            };
            assert.deepEqual(destination.fields[sourceField.id], sourceField);
            // The original may still hold the blank the import left behind;
            // what it must not hold is a value.
            if (field.type !== 'collaborator') {
              const original = storedRecord.fields[sourceField.id];
              assert(
                !original || (original.type === 'text' && original.value === '')
              );
            }
            assert(!destination.fields[field.id]);
            destination.fields[sourceField.id] = {
              ...sourceField,
              name: sourceName + '(文字列変換)',
            };
            destination.fields[field.id] = field;
          } else if (path.startsWith('/fields/')) {
            assert(!destination.fields[fieldId]);
            const { name } = payload as { name: string };
            destination.fields[fieldId] = {
              id: fieldId,
              name,
              type: 'collaborator',
              index: 'a9',
            };
          } else {
            assert(path.startsWith('/records/' + recordRow.id + '/fields/'));
            assert(!storedRecord.fields[fieldId]);
            storedRecord.fields[fieldId] = {
              type: 'string_array',
              value: (payload as { ids: string[] }).ids,
            };
          }
          return true;
        },
        mutate: async (mutations: Mutation[]) => {
          const change = mutations[0];
          assert(change?.type === 'node.create');
          assert(!destination.views.some(({ id }) => id === change.id));
          const view = new YDoc([change.data.data]).getObject<NodeAttributes>();
          assert(view.type === 'database_view');
          destination.views.push({ id: change.id, attributes: view });
          writes++;
          if (loseViewReply) {
            loseViewReply = false;
            throw new Error('fixture lost view response after commit');
          }
          return [{ id: change.id, status: 1 }];
        },
      };
      const apiProps = {
        Name: { id: 'title', name: 'Name', type: 'title' },
        Labels: {
          id: 'tags',
          name: 'Labels',
          type: 'multi_select',
          multi_select: {
            options: [
              { id: 'source-a', name: 'A' },
              { id: 'source-b', name: 'B' },
            ],
          },
        },
        Owner: { id: 'owner', name: 'Owner', type: 'people' },
        'Made by': { id: 'madeby', name: 'Made by', type: 'created_by' },
        Notes: { id: 'notes', name: 'Notes', type: 'rich_text' },
        Stage: {
          id: 'stage',
          name: 'Stage',
          type: 'select',
          select: { options: [{ id: 'source-todo', name: 'To do' }] },
        },
      };
      const notion = createNotionApi('fixture', {
        request: async (input: string, init: RequestInit) => {
          const url = new URL(input);
          assert.equal(url.origin, 'https://api.notion.com');
          const path = url.pathname.replace('/v1', '');
          if (path === '/data_sources/' + sourceId)
            return Response.json({
              object: 'data_source',
              id: sourceId,
              parent: { database_id: dbId },
              properties: apiProps,
            });
          if (path.endsWith('/query')) {
            assert.equal(path, '/data_sources/' + sourceId + '/query');
            assert.equal(init.method, 'POST');
            return Response.json(
              list([
                {
                  object: 'page',
                  id: rowId,
                  parent: { data_source_id: sourceId },
                  properties: {
                    'Made by': {
                      id: 'madeby',
                      type: 'created_by',
                      created_by: {
                        type: 'person',
                        person: { email: 'Fixture@EXAMPLE.invalid' },
                      },
                    },
                    Owner: {
                      id: 'owner',
                      type: 'people',
                      people: [
                        {
                          type: 'person',
                          person: { email: 'Fixture@EXAMPLE.invalid' },
                        },
                        {
                          type: 'person',
                          person: { email: 'unknown@example.invalid' },
                        },
                        { type: 'person' },
                      ],
                    },
                  },
                },
              ])
            );
          }
          assert.equal(
            new Headers(init.headers).get('Notion-Version'),
            '2026-12-01'
          );
          if (path === '/views') {
            assert.equal(url.searchParams.get('database_id'), dbId);
            return Response.json(
              list([tableId, boardId, galleryId].map((id) => ({ id })))
            );
          }
          const id = path.split('/').at(-1);
          assert(id && [tableId, boardId, galleryId].includes(id));
          const type =
            id === tableId ? 'table' : id === boardId ? 'board' : 'gallery';
          return Response.json({
            object: 'view',
            id,
            type,
            name: type,
            parent: { database_id: dbId },
            data_source_id: sourceId,
            filter:
              type === 'board'
                ? {
                    or: [
                      { property: 'tags', multi_select: { contains: 'A' } },
                      { property: 'stage', select: { is_empty: true } },
                    ],
                  }
                : { property: 'tags', multi_select: { contains: 'A' } },
            sorts: [{ property: 'title', direction: 'ascending' }],
            configuration: {
              properties: [{ property_id: 'tags', visible: true }],
              ...(type === 'board' && {
                group_by: { property_id: 'stage', type: 'select' },
              }),
            },
          });
        },
      });
      checkpoint.exec('UPDATE nodes SET created=1');
      putMeta(checkpoint, 'verification', { records: 1 });
      const config = { databaseId: databaseRow.id, dataSourceId: sourceId };
      const dryRun = await enrichDatabase(
        checkpoint,
        client,
        target,
        config,
        dir,
        true,
        notion
      );
      assert.equal(writes, 0);
      // Two of these are the column of who made the row and that row's own
      // value in it: who made a row names a person, as a people column does.
      assert.equal(dryRun.wouldAdd, 8);
      assert.equal(dryRun.typedFieldsWouldAdd, 1);
      assert.equal(dryRun.textFieldsWouldRename, 2);
      await assert.rejects(
        enrichDatabase(checkpoint, client, target, config, dir, false, notion),
        /lost view response/
      );
      await enrichDatabase(
        checkpoint,
        client,
        target,
        config,
        dir,
        false,
        notion
      );
      // A delayed old-client write must remain visible on the original field.
      storedRecord.fields[emptyColumn.id] = {
        type: 'text',
        value: 'late offline text',
      };
      destination.usedFields!.push(emptyColumn.id);
      const localView = destination.views.find(
        ({ attributes }) => attributes.layout === 'board'
      )!;
      localView.attributes.name = 'Local edited board';
      const localViewSnapshot = structuredClone(localView);
      const recordedWrites = writes;
      const replay = await enrichDatabase(
        checkpoint,
        client,
        target,
        config,
        dir,
        false,
        notion
      );
      assert.equal(writes, recordedWrites);
      assert.deepEqual(
        destination.views.find(({ id }) => id === localView.id),
        localViewSnapshot
      );
      assert.deepEqual(
        [replay.fieldsAdded, replay.assignmentsAdded, replay.viewsAdded],
        [0, 0, 0]
      );
      assert.equal(destination.views.length, 4);
      const table = destination.views.find(
        ({ attributes }) => attributes.name === 'table'
      )!.attributes;
      const board = destination.views.find(
        ({ attributes }) => attributes.layout === 'board'
      )!.attributes as DatabaseViewAttributes;
      const gallery = destination.views.find(
        ({ attributes }) => attributes.layout === 'gallery'
      )!.attributes as DatabaseViewAttributes;
      assert.equal(gallery.name, 'gallery');
      assert.equal(gallery.fields?.[labels.id]?.display, true);
      assert.deepEqual(
        Object.values(gallery.sorts ?? {}).map(({ fieldId, direction }) => [
          fieldId,
          direction,
        ]),
        [['name', 'asc']]
      );
      // The board groups by a column the ZIP could only guess at. Once the
      // field carries Notion's type, the board has columns to draw and stays
      // a board instead of falling back to a table.
      const typedId = stableId(
        'fd',
        databaseRow.id,
        'notion-typed-copy',
        'stage'
      );
      assert.equal(board.groupBy, typedId);
      const group = Object.values(board.filters ?? {})[0];
      assert(group?.type === 'group' && group.operator === 'or');
      assert(group.filters.some((filter) => filter.fieldId === typedId));
      assert.deepEqual(destination.fields[emptyColumn.id], {
        ...emptyColumn,
        name: 'Stage(文字列変換)',
      });
      // The column kept beside it is there to be shown, and starts hidden.
      for (const view of [board, table])
        assert.deepEqual(view.fields?.[emptyColumn.id], {
          id: emptyColumn.id,
          display: false,
        });
      assert.deepEqual(storedRecord.fields[emptyColumn.id], {
        type: 'text',
        value: 'late offline text',
      });
      assert.equal(storedRecord.fields[typedId], undefined);
      assert.deepEqual(destination.views[0], {
        id: 'initial-table',
        attributes: {
          type: 'database_view',
          layout: 'table',
          parentId: databaseRow.id,
          name: 'Imported table',
          index: 'a0',
        },
      });
      // The database had views of its own in Notion, so it opens on the
      // first of those, in Notion's order, and the table the import made to
      // hold the rows comes last.
      assert.deepEqual(
        [...destination.views]
          .sort((a, b) => (a.attributes.index < b.attributes.index ? -1 : 1))
          .map(({ attributes }) => attributes.name),
        ['table', 'Local edited board', 'gallery', 'Imported table']
      );
      const stage = destination.fields[typedId]!;
      assert.equal(stage.type, 'select');
      assert.equal(stage.name, emptyColumn.name);
      assert.deepEqual(
        Object.values(stage.type === 'select' ? (stage.options ?? {}) : {}).map(
          ({ name }) => name
        ),
        ['To do']
      );
      // The column that already holds text keeps its type, and says so.
      assert.equal(destination.fields[labels.id]?.type, 'multi_select');
      assert.deepEqual(
        Object.values(table.filters ?? {}).map((filter) =>
          filter.type === 'field' ? filter.value : undefined
        ),
        [[selected.value[0]]]
      );
      assert.deepEqual(
        Object.values(table.sorts ?? {}).map(({ fieldId, direction }) => [
          fieldId,
          direction,
        ]),
        [['name', 'asc']]
      );
      assert.equal(table.fields?.[labels.id]?.display, true);
      const everyone = Object.values(destination.fields).filter(
        ({ type }) => type === 'collaborator'
      );
      const people = everyone.find(({ name }) => name === 'Owner')!;
      // Who made the row became a column of people too, and holds the one
      // account that was found for it.
      const madeBy = everyone.find(({ name }) => name === 'Made by')!;
      assert.equal(everyone.length, 2);
      assert.deepEqual(storedRecord.fields[madeBy.id], {
        type: 'string_array',
        value: [member],
      });
      const originalOwner = Object.values(db.fields).find(
        ({ name }) => name === 'Owner'
      )!;
      assert.deepEqual(destination.fields[originalOwner.id], {
        ...originalOwner,
        name: 'Owner(文字列変換)',
      });
      assert.deepEqual(storedRecord.fields[people.id], {
        type: 'string_array',
        value: [member],
      });
      for (const [id, value] of Object.entries(record.fields))
        assert.deepEqual(storedRecord.fields[id], value);
      assert.deepEqual(
        new YDoc(
          [...bodyMutations(checkpoint, recordRow.id)].map(
            ({ data }) => data.data
          )
        ).getObject(),
        savedBody
      );
      const reportText = await readFile(
        join(dir, 'migration-report.enrich.json'),
        'utf8'
      );
      const report = JSON.parse(reportText);
      assert.equal(report.status, 'verified');
      assert.deepEqual(report.differenceCounts, {
        'field-type-original-text-preserved': 1,
        'people-original-text-preserved': 1,
        'field-type-kept-text': 1,
        'view-destination-conflict': 1,
        'people-email-unavailable': 1,
        'people-email-unmatched': 1,
        'view-presentation': 1,
      });
      assert(!reportText.includes('@example.invalid'));
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an inline database is enriched through the ID the plan kept', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tsuzunowa-inline-enrich-'));
  const inlineId = '99999999999999999999999999999999';
  const asked: string[] = [];
  try {
    await withCheckpoint(dir, async (checkpoint) => {
      checkpoint
        .prepare(
          'INSERT INTO nodes(id, path, parent_id, attrs, created, source_id) VALUES (?, ?, ?, ?, 1, ?)'
        )
        .run(
          'databaseid',
          // An inline database: its path carries no Notion ID at all.
          'Notes.html#inline-db-0',
          'parentid',
          JSON.stringify({
            type: 'database',
            parentId: 'parentid',
            name: 'Keys',
            nameField: { name: 'Name' },
            fields: {},
          } satisfies NodeAttributes),
          inlineId
        );
      putMeta(checkpoint, 'verification', { records: 0 });

      const client = {
        enrichmentDatabase: async () => ({
          id: 'databaseid',
          parentId: 'parentid',
          fields: {},
          usedFields: [],
          views: [],
          records: new Map<string, RecordMetadata>(),
        }),
      } as unknown as Parameters<typeof enrichDatabase>[1];

      const notion = createNotionApi('fixture', {
        request: async (input: RequestInfo | URL) => {
          const path = new URL(String(input)).pathname.replace('/v1', '');
          asked.push(path);
          if (path === '/data_sources/' + sourceId)
            return Response.json({
              object: 'data_source',
              id: sourceId,
              // Notion confirms which database owns this data source. A wrong
              // ID fails here rather than enriching the wrong database.
              parent: { database_id: inlineId },
              properties: {
                Name: { id: 'title', name: 'Name', type: 'title' },
              },
            });
          if (path.endsWith('/query')) return Response.json(list([]));
          if (path === '/views') return Response.json(list([]));
          throw new Error('unexpected request ' + path);
        },
      });

      const counts = await enrichDatabase(
        checkpoint,
        client,
        target,
        { databaseId: 'databaseid', dataSourceId: sourceId },
        dir,
        true,
        notion
      );
      assert.equal(counts.viewsAdded, 0);
      assert(asked.includes('/data_sources/' + sourceId));
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('typed companions skip nonempty, ambiguous, unverified and conflicting destinations without copying text', async (t) => {
  for (const mode of [
    'nonempty',
    'ambiguous',
    'unverified',
    'unsupported-server',
    'name-conflict',
    'changed-companion',
    'suffix-collision',
    'renamed-original',
    'people-native-conflict',
    'people-suffix-conflict',
    'people-edited-companion',
    'late-write',
  ] as const) {
    await t.test(mode, async () => {
      const dir = await mkdtemp(join(tmpdir(), 'tsuzunowa-companion-'));
      try {
        await withCheckpoint(dir, async (checkpoint) => {
          const databaseId = 'databaseid';
          const original: FieldAttributes = {
            id: 'old-text',
            name: 'Stage',
            type: 'text',
            index: 'a0',
          };
          const fields: EnrichmentDatabase['fields'] = {
            [original.id]: original,
          };
          const people = mode.startsWith('people-');
          const typedId = stableId(
            'fd',
            databaseId,
            people ? 'notion-people' : 'notion-typed-copy',
            'stage'
          );
          if (mode === 'ambiguous') fields.other = { ...original, id: 'other' };
          if (mode === 'name-conflict')
            fields.other = {
              ...original,
              id: 'other',
              name: 'Stage',
              type: 'number',
            };
          if (mode === 'changed-companion')
            fields[typedId] = {
              id: typedId,
              name: 'Local edit',
              type: 'number',
              index: 'a1',
            };
          if (mode === 'suffix-collision' || mode === 'people-suffix-conflict')
            fields.other = {
              ...original,
              id: 'other',
              name: 'Stage(文字列変換)',
            };
          if (mode === 'people-native-conflict')
            fields.other = {
              id: 'other',
              name: 'Stage',
              index: 'a1',
              type: 'collaborator',
            };
          if (mode === 'people-edited-companion')
            fields[typedId] = {
              id: typedId,
              name: 'Stage (Notion People)',
              index: 'a1',
              type: 'collaborator',
            };
          if (mode === 'renamed-original')
            fields[original.id] = { ...original, name: 'Local edit' };
          checkpoint
            .prepare(
              'INSERT INTO nodes(id,path,parent_id,attrs,created) VALUES (?,?,?,?,1)'
            )
            .run(
              databaseId,
              dbPath + '.csv',
              'parentid',
              JSON.stringify({
                type: 'database',
                name: 'Tasks',
                parentId: 'parentid',
                fields:
                  mode === 'ambiguous' ? fields : { [original.id]: original },
                nameField: { name: 'Name' },
              })
            );
          putMeta(checkpoint, 'verification', { records: 0 });
          let rowText = mode === 'nonempty' ? 'keep existing text' : '';
          let calls = 0;
          const before = structuredClone(fields);
          const client = {
            enrichmentDatabase: async () => ({
              id: databaseId,
              parentId: 'parentid',
              fields: structuredClone(fields),
              supportsTextCompanions: mode !== 'unsupported-server',
              usedFields:
                mode === 'unverified'
                  ? undefined
                  : rowText
                    ? [original.id]
                    : [],
              views: [],
            }),
            putEnrichment: async (_id: string, path: string) => {
              calls++;
              assert.equal(mode, 'late-write');
              assert(path.endsWith('/typed-copy'));
              rowText = 'late text before companion commit';
              return false;
            },
          } as unknown as Parameters<typeof enrichDatabase>[1];
          const notion = createNotionApi('fixture', {
            request: async (input: RequestInfo | URL) => {
              const path = new URL(String(input)).pathname.replace('/v1', '');
              if (path === '/data_sources/' + sourceId)
                return Response.json({
                  object: 'data_source',
                  id: sourceId,
                  parent: { database_id: dbId },
                  properties: {
                    Stage: {
                      id: 'stage',
                      name: 'Stage',
                      type: people ? 'people' : 'select',
                      select: { options: [{ id: 'done', name: 'Done' }] },
                    },
                  },
                });
              if (path === '/views') return Response.json(list([]));
              throw Error('unexpected source read ' + path);
            },
          });
          const counts = await enrichDatabase(
            checkpoint,
            client,
            target,
            { databaseId, dataSourceId: sourceId },
            dir,
            false,
            notion
          );
          assert.equal(counts.fieldsAdded, 0);
          assert.equal(calls, mode === 'late-write' ? 1 : 0);
          assert.deepEqual(fields, before);
          if (mode === 'late-write' || mode === 'nonempty')
            assert(rowText.length > 0);
          const report = JSON.parse(
            await readFile(join(dir, 'migration-report.enrich.json'), 'utf8')
          );
          const code = people
            ? 'people-field-conflict'
            : mode === 'unsupported-server'
              ? 'companion-endpoint-unavailable'
              : mode === 'nonempty'
                ? 'field-type-kept-text'
                : mode === 'unverified'
                  ? 'field-type-unverified'
                  : mode === 'ambiguous'
                    ? 'field-type-ambiguous'
                    : 'field-type-conflict';
          assert.equal(report.differenceCounts[code], 1);
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});
