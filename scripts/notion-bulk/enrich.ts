import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';

import { z } from 'zod/v4';

import {
  generateFractionalIndex,
  type DatabaseViewAttributes,
  type FieldAttributes,
  type Mutation,
} from '@colanode/core';

import { attributes, meta, type PlannedNode } from './checkpoint';
import type { DatabaseColumnTypes } from './plan';
import {
  creation,
  type Target,
  type EnrichmentDatabase,
  type RecordMetadata,
} from './transfer';
import {
  convertExistingView,
  convertTypedField,
  stableId,
} from '../../.claude/notion-connected-migration/database.mjs';
import { createNotionApi } from '../../.claude/notion-connected-migration/notion-api.mjs';
import { writeMigrationReport } from '../../.claude/skills/notion-to-tsuzunowa/migration-report.mjs';
import { keepsNotionResults } from '../../packages/ui/src/lib/notion-import-fields';
import { notionId, stem } from '../../packages/ui/src/lib/notion-import-html';

/** What follows the name of a column of text kept beside a typed one. */
const KEPT_TEXT = '(文字列変換)';

export const enrichmentSchema = z.strictObject({
  databaseId: z.string().regex(/^[a-z0-9]{28}$/),
  dataSourceId: z
    .string()
    .regex(/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i)
    .transform((value) => value.replaceAll('-', '').toLowerCase()),
});

type Enrichment = z.infer<typeof enrichmentSchema>;
export type EnrichmentClient = {
  enrichmentDatabase(
    id: string,
    includeUsage?: boolean
  ): Promise<EnrichmentDatabase>;
  enrichmentMembers(
    id: string,
    emails: string[]
  ): Promise<{ ids: (string | null)[] }>;
  putEnrichment(id: string, path: string, payload: object): Promise<boolean>;
  record(id: string): Promise<RecordMetadata | null>;
  mutate(mutations: Mutation[]): Promise<{ id: string; status: number }[]>;
};
type Difference = {
  code: string;
  source?: { id?: string; path?: string };
  destination?: { id: string };
  setting?: string;
  view?: string;
};
type SourceProperty = { id: string; name: string; type: string };
type Person = { id?: string; type?: string; person?: { email?: string } };
type PeopleValue = {
  id: string;
  type: string;
  people?: Person[];
  created_by?: Person;
  last_edited_by?: Person;
  has_more?: boolean;
};

/**
 * The column types whose value is one or more people. Who made a row and
 * who last touched it name a person just as a people column does, and the
 * export writes only their name, which no account can be found from. Each
 * becomes a column of people here, where Notion can still be asked who
 * they are. A person with no account found is left out of the column, the
 * same as in a people column.
 */
const peopleTypes = ['people', 'created_by', 'last_edited_by'];

/** The people a value holds, whichever of those types it is. */
const peopleOf = (value: PeopleValue) =>
  value.type === 'people'
    ? value.people
    : value.type === 'created_by'
      ? value.created_by && [value.created_by]
      : value.type === 'last_edited_by'
        ? value.last_edited_by && [value.last_edited_by]
        : undefined;
type SourceRow = {
  object: string;
  id: string;
  parent?: { data_source_id?: string };
  properties: Record<string, PeopleValue>;
  in_trash?: boolean;
  archived?: boolean;
};
const viewVersion = '2026-12-01';
const archiveId = (path: string) => notionId(stem(path).replace(/_all$/i, ''));
const emailSchema = z.email().max(254);
const sameIdSet = (left: string[], right: string[]) =>
  isDeepStrictEqual([...new Set(left)].sort(), [...new Set(right)].sort());

export async function enrichDatabase(
  db: DatabaseSync,
  client: EnrichmentClient,
  target: Target,
  config: Enrichment,
  output: string,
  dryRun: boolean,
  notion = createNotionApi(process.env.NOTION_MIGRATION_TOKEN)
) {
  assert(
    meta(db, 'verification'),
    'Run ZIP verify before enriching the existing destination.'
  );
  const { databaseId, dataSourceId } = config;
  const imported = db
    .prepare('SELECT * FROM nodes WHERE id=? AND created=1')
    .get(databaseId) as PlannedNode | undefined;
  assert(
    imported && attributes(imported).type === 'database',
    'Choose a verified ZIP database.'
  );
  // An inline database carries no ID in its path; the plan kept the one
  // the archive marked it with. Notion is asked to confirm it below.
  const sourceId =
    archiveId(imported.path) ?? notionId(imported.source_id ?? '');
  assert(sourceId, 'The ZIP database carries no Notion database ID.');
  const source = await notion.get('/data_sources/' + dataSourceId);
  assert(
    source.object === 'data_source' &&
      notionId(source.id ?? '') === dataSourceId &&
      notionId(source.parent?.database_id ?? '') === sourceId,
    'The Notion data source does not own the ZIP database.'
  );

  const targetDb = await client.enrichmentDatabase(databaseId, true);
  assert(
    targetDb.id === databaseId && targetDb.parentId === imported.parent_id,
    'The destination database moved since the ZIP import.'
  );
  const importedDatabase = attributes(imported);
  assert(importedDatabase.type === 'database');
  let views = targetDb.views;
  const virtualFields = { ...targetDb.fields };
  const properties = Object.values(source.properties ?? {}) as SourceProperty[];
  assert(
    properties.every(
      ({ id, name, type }) =>
        typeof id === 'string' &&
        typeof name === 'string' &&
        typeof type === 'string'
    ),
    'Invalid Notion property metadata'
  );

  const differences: Difference[] = [];
  const counts = {
    fieldsAdded: 0,
    typedFieldsAdded: 0,
    assignmentsAdded: 0,
    viewsAdded: 0,
    unchanged: 0,
    wouldAdd: 0,
    typedFieldsWouldAdd: 0,
    textFieldsRenamed: 0,
    textFieldsWouldRename: 0,
    records: 0,
  };
  const bindings = new Map<string, { id: string; name: string }>();
  const viewBindings: Record<string, string> = {};
  let completed = false;
  try {
    // The checkpoint proves the original field ID; a name alone cannot prove
    // that a renamed column still belongs to the import. IDs and values stay
    // unchanged. Rename and companion creation commit atomically on the server.
    const used = Array.isArray(targetDb.usedFields)
      ? new Set(targetDb.usedFields)
      : null;
    const companion = async (property: SourceProperty, people: boolean) => {
      const code = people ? 'people-field-conflict' : 'field-type-conflict';
      const note = (reason: string, original?: FieldAttributes) =>
        differences.push({
          code: reason,
          setting: property.name,
          ...(original && { destination: { id: original.id } }),
        });
      const fail = (reason: string, original?: FieldAttributes) => {
        viewBindings[property.id] = ''; // Explicitly unbound; never borrow a colliding native field.
        note(reason, original);
        return null;
      };
      if (
        properties.filter(
          (item) => item.id === property.id || item.name === property.name
        ).length !== 1
      ) {
        return fail(people ? code : 'field-type-ambiguous');
      }
      const planned = Object.values(importedDatabase.fields).filter(
        (field) => field.name === property.name
      );
      if (planned.length > 1) {
        return fail(people ? code : 'field-type-ambiguous');
      }
      const before = planned[0];
      if (before && before.type !== 'text') {
        if (people) return fail(code);
        return null;
      }
      const original = before ? virtualFields[before.id] : undefined;
      const preservedName = property.name + KEPT_TEXT;
      if (
        before &&
        (!original ||
          original.type !== 'text' ||
          ![property.name, preservedName].includes(original.name))
      ) {
        return fail(code, original);
      }
      if (!people && !original) return null;
      const fieldId = stableId(
        'fd',
        databaseId,
        people ? 'notion-people' : 'notion-typed-copy',
        property.id
      );
      const existing = virtualFields[fieldId];
      const last =
        Object.values(virtualFields)
          .map(({ index }) => index)
          .sort()
          .at(-1) ?? null;
      const template = {
        id: fieldId,
        name: property.name,
        index: existing?.index ?? generateFractionalIndex(last, null),
      };
      const next: FieldAttributes | null = people
        ? { ...template, type: 'collaborator' }
        : convertTypedField(property, { ...template, type: 'text' });
      if (!next) return null;
      if (
        (existing &&
          (!isDeepStrictEqual(existing, next) ||
            (original && original.name !== preservedName))) ||
        Object.values(virtualFields).some(
          (field) =>
            (field.id !== fieldId &&
              field.id !== original?.id &&
              field.name === property.name) ||
            (field.id !== original?.id && field.name === preservedName)
        )
      ) {
        return fail(code, original);
      }
      if (
        !existing &&
        !people &&
        (!used || used.has(original!.id) || used.has(fieldId))
      ) {
        return fail(
          used ? 'field-type-kept-text' : 'field-type-unverified',
          original
        );
      }
      const renamed = original && { ...original, name: preservedName };
      if (!existing) {
        if (original && targetDb.supportsTextCompanions !== true)
          return fail('companion-endpoint-unavailable', original);
        if (dryRun) {
          counts.wouldAdd++;
          if (!people) counts.typedFieldsWouldAdd++;
          if (original && original.name !== preservedName)
            counts.textFieldsWouldRename++;
        } else {
          const saved = original
            ? await client.putEnrichment(
                databaseId,
                '/fields/' + fieldId + '/typed-copy',
                {
                  sourceName: property.name,
                  sourceField: original,
                  field: next,
                }
              )
            : await client.putEnrichment(databaseId, '/fields/' + fieldId, {
                name: property.name,
              });
          if (!saved) {
            return fail(code, original);
          }
          const readBack = await client.enrichmentDatabase(databaseId);
          const savedField = readBack.fields[fieldId];
          assert(
            savedField &&
              (original
                ? isDeepStrictEqual(savedField, next)
                : savedField.type === next.type &&
                  savedField.name === next.name) &&
              (!original ||
                isDeepStrictEqual(readBack.fields[original.id], renamed)),
            'Companion field read-back differs'
          );
          // The existing standalone People route chooses its own position.
          next.index = savedField.index;
          counts.fieldsAdded++;
          if (!people) counts.typedFieldsAdded++;
          if (original && original.name !== preservedName)
            counts.textFieldsRenamed++;
        }
      }
      virtualFields[fieldId] = next;
      if (original && renamed) {
        virtualFields[original.id] = renamed;
        note(
          people
            ? 'people-original-text-preserved'
            : 'field-type-original-text-preserved',
          original
        );
        if (!people && used?.has(original.id))
          note('field-type-kept-text', original);
      }
      viewBindings[property.id] = fieldId;
      return { id: fieldId, name: property.name };
    };
    for (const property of properties.filter(
      ({ type }) => !peopleTypes.includes(type)
    ))
      await companion(property, false);
    for (const property of properties.filter(({ type }) =>
      peopleTypes.includes(type)
    )) {
      const field = await companion(property, true);
      if (field) bindings.set(property.id, field);
    }

    if (bindings.size) {
      const records = new Map<string, PlannedNode | null>();
      for (const row of db
        .prepare(
          "SELECT * FROM nodes WHERE parent_id=? AND created=1 AND json_extract(attrs,'$.type')='record'"
        )
        .iterate(databaseId) as Iterable<PlannedNode>) {
        const id = archiveId(row.path);
        if (id) records.set(id, records.has(id) ? null : row);
        else
          differences.push({
            code: 'zip-row-without-notion-id',
            source: { path: row.path },
            destination: { id: row.id },
          });
      }
      const personEmails = new Map<string, string | null>();
      const memberIds = new Map<string, string | null>();
      for await (const value of notion.paginate(
        '/data_sources/' + dataSourceId + '/query',
        { query: true }
      )) {
        const row = value as SourceRow;
        const rowId = notionId(row.id ?? '');
        assert(
          rowId &&
            row.object === 'page' &&
            notionId(row.parent?.data_source_id ?? '') === dataSourceId,
          'Notion returned a row outside the selected data source.'
        );
        const item = records.get(rowId);
        if (!item || row.in_trash || row.archived) {
          differences.push({
            code: item ? 'source-row-archived' : 'people-row-unmatched',
            source: { id: rowId },
          });
          continue;
        }
        records.delete(rowId);
        counts.records++;
        const destination = { id: item.id };
        const current = await client.record(item.id);
        assert(
          current?.id === item.id && current.databaseId === databaseId,
          'The destination record moved or is unavailable.'
        );
        for (const [sourceFieldId, binding] of bindings) {
          const note = (code: string) =>
            differences.push({
              code,
              source: { id: rowId, path: item.path },
              destination,
              setting: binding.name,
            });
          const property = Object.values(row.properties ?? {}).find(
            ({ id }) => id === sourceFieldId
          );
          const held = property && peopleOf(property);
          if (!Array.isArray(held)) {
            note('people-read-incomplete');
            continue;
          }
          let people = held;
          // Only a people column holds more than it answers with; who made
          // a row, and who last touched it, are one person each.
          if (
            property.type === 'people' &&
            (property.has_more || people.length >= 25)
          ) {
            const field = encodeURIComponent(decodeURIComponent(sourceFieldId));
            people = [];
            try {
              for await (const entry of notion.paginate(
                '/pages/' + rowId + '/properties/' + field
              )) {
                assert(
                  entry.type === 'people' && entry.people,
                  'Invalid Notion People value'
                );
                people.push(entry.people);
              }
            } catch (error) {
              if (
                ![403, 404].includes((error as { status?: number }).status ?? 0)
              )
                throw error;
              note('people-read-incomplete');
              continue;
            }
          }
          const emails = new Set<string>();
          for (const person of people) {
            if (person?.type === 'bot' || person?.type === 'group') {
              note('people-unsupported-principal');
              continue;
            }
            const personId = notionId(person?.id ?? '');
            let email = person?.person?.email;
            if (!email && personId) {
              if (!personEmails.has(personId)) {
                try {
                  const user = await notion.get('/users/' + personId);
                  if (
                    notionId(user.id ?? '') === personId &&
                    user.type === 'person'
                  )
                    email = user.person?.email;
                } catch (error) {
                  if (
                    ![403, 404].includes(
                      (error as { status?: number }).status ?? 0
                    )
                  )
                    throw error;
                }
                personEmails.set(personId, email ?? null);
              }
              email = personEmails.get(personId) ?? undefined;
            }
            const normalized =
              typeof email === 'string' ? email.trim().toLowerCase() : '';
            if (emailSchema.safeParse(normalized).success)
              emails.add(normalized);
            else note('people-email-unavailable');
          }
          const unresolved = [...emails].filter(
            (email) => !memberIds.has(email)
          );
          for (let cursor = 0; cursor < unresolved.length; cursor += 100) {
            const batch = unresolved.slice(cursor, cursor + 100);
            const { ids } = await client.enrichmentMembers(databaseId, batch);
            assert(
              ids.length === batch.length,
              'Unexpected member match response'
            );
            for (const [index, email] of batch.entries())
              memberIds.set(email, ids[index] ?? null);
          }
          const ids = new Set<string>();
          for (const email of emails) {
            const id = memberIds.get(email);
            if (id) ids.add(id);
            else note('people-email-unmatched');
          }
          if (!ids.size) continue;
          const next = [...ids].sort();
          const previous = current.fields[binding.id];
          if (
            previous?.type === 'string_array' &&
            sameIdSet(previous.value, next)
          ) {
            counts.unchanged++;
            continue;
          }
          if (
            previous &&
            !(previous.type === 'string_array' && !previous.value.length)
          ) {
            note('people-assignment-conflict');
            continue;
          }
          if (dryRun) {
            counts.wouldAdd++;
            continue;
          }
          const path = '/records/' + item.id + '/fields/' + binding.id;
          if (!(await client.putEnrichment(databaseId, path, { ids: next }))) {
            note('people-assignment-conflict');
            continue;
          }
          const saved = await client.record(item.id);
          const assigned = saved?.fields[binding.id];
          assert(
            saved?.databaseId === databaseId &&
              assigned?.type === 'string_array' &&
              sameIdSet(assigned.value, next),
            'People assignment read-back differs'
          );
          counts.assignmentsAdded++;
        }
      }
      for (const [id, row] of records) {
        differences.push({
          code: 'people-source-row-unavailable',
          source: { id, path: row?.path },
          ...(row && { destination: { id: row.id } }),
        });
      }
    }

    let listed = 0;
    // The views the import itself made, by the checkpoint that made them.
    const importedViews = new Set(
      (
        db
          .prepare(
            "SELECT id FROM nodes WHERE parent_id=? AND created=1 AND json_extract(attrs,'$.type')='database_view'"
          )
          .all(databaseId) as { id: string }[]
      ).map(({ id }) => id)
    );
    // Notion's own views go in front of it. A database that had views of its
    // own in Notion should open on the first of those, named and arranged as
    // the people using it arranged them, not on the plain table the import
    // made to hold the rows. Where the import's table is the only view, it
    // stays first by being the only one.
    const importedIndex =
      views
        .filter(({ id }) => importedViews.has(id))
        .map(({ attributes }) => attributes.index)
        .sort()[0] ?? null;
    // Where the import's own table is gone, they follow the last view there.
    let lastIndex: string | null = importedIndex
      ? null
      : (views
          .map(({ attributes }) => attributes.index)
          .sort()
          .at(-1) ?? null);
    try {
      for await (const ref of notion.paginate('/views', {
        params: { database_id: sourceId },
        version: viewVersion,
      })) {
        listed++;
        const id = notionId(ref.id ?? '');
        assert(id, 'Notion returned an invalid view ID.');
        let view;
        try {
          view = await notion.get('/views/' + id, { version: viewVersion });
        } catch (error) {
          if (![403, 404].includes((error as { status?: number }).status ?? 0))
            throw error;
          differences.push({ code: 'view-unavailable', source: { id } });
          continue;
        }
        assert(
          view.object === 'view' &&
            notionId(view.id ?? '') === id &&
            notionId(view.parent?.database_id ?? '') === sourceId &&
            typeof view.name === 'string',
          'Notion returned a view outside the selected database.'
        );
        if (
          view.data_source_id &&
          notionId(view.data_source_id) !== dataSourceId
        ) {
          differences.push({
            code: 'view-data-source',
            source: { id },
            view: view.name,
          });
          continue;
        }
        const rangeBindings: Record<string, string> = {};
        const rangeColumns =
          meta<DatabaseColumnTypes[]>(db, 'database-column-types')?.find(
            (entry) => entry.destination.id === databaseId
          )?.columns ?? [];
        for (const property of properties) {
          const starts = Object.values(importedDatabase.fields).filter(
            (field) => field.name === property.name && field.type === 'date'
          );
          if (starts.length !== 1) continue;
          const start = starts[0]!;
          const endId = rangeColumns.find(
            (column) => column.destination?.id === start.id
          )?.destination?.rangeEndId;
          if (endId) rangeBindings[property.id] = ''; // Preserve a changed pair as explicitly unbound.
          if (
            endId &&
            importedDatabase.fields[endId]?.type === 'date' &&
            isDeepStrictEqual(virtualFields[start.id], start) &&
            isDeepStrictEqual(
              virtualFields[endId],
              importedDatabase.fields[endId]
            )
          )
            rangeBindings[property.id] = endId;
        }
        const { settings: converted, details } = convertExistingView(
          databaseId,
          { ...view, id },
          source.properties,
          virtualFields,
          viewBindings,
          rangeBindings
        );
        differences.push(
          ...details.map((detail: Difference) => ({
            ...detail,
            source: { id },
          }))
        );
        if (!converted) continue;
        // Notion has no such column, so its view says nothing about it. It
        // holds what another column could not, and is shown when asked for.
        const settings = {
          ...converted,
          fields: {
            ...converted.fields,
            ...Object.fromEntries(
              Object.values(virtualFields)
                .filter(
                  ({ name, type }) =>
                    type === 'text' &&
                    (name.endsWith(KEPT_TEXT) || keepsNotionResults(name)) &&
                    !properties.some((property) => property.name === name)
                )
                .map(({ id }) => [id, { id, display: false }])
            ),
          },
        };
        if (!Object.keys(settings.fields).length)
          delete (settings as Partial<typeof settings>).fields;
        const viewId = stableId('dv', databaseId, 'notion-view', id);
        const existing = views.find((entry) => entry.id === viewId);
        const next: DatabaseViewAttributes = {
          ...settings,
          type: 'database_view',
          parentId: databaseId,
          name: view.name,
          index:
            existing?.attributes.index ??
            generateFractionalIndex(lastIndex, importedIndex),
        };
        if (existing) {
          // A view saved before kept columns were hidden is not a conflict.
          if (
            isDeepStrictEqual(next, existing.attributes) ||
            isDeepStrictEqual(
              { ...next, fields: converted.fields },
              { fields: undefined, ...existing.attributes }
            )
          )
            counts.unchanged++;
          else
            differences.push({
              code: 'view-destination-conflict',
              source: { id },
              destination: { id: viewId },
              view: view.name,
            });
          continue;
        }
        if (views.some(({ attributes }) => attributes.name === view.name)) {
          differences.push({
            code: 'view-name-conflict',
            source: { id },
            view: view.name,
          });
          continue;
        }
        lastIndex = next.index;
        if (dryRun) {
          counts.wouldAdd++;
          views = [...views, { id: viewId, attributes: next }];
          continue;
        }
        try {
          await client.mutate([
            creation({
              id: viewId,
              path: id,
              parent_id: databaseId,
              source_id: null,
              attrs: JSON.stringify(next),
              created: 0,
            }),
          ]);
          views = (await client.enrichmentDatabase(databaseId)).views;
          const saved = views.find((entry) => entry.id === viewId);
          assert(
            saved && isDeepStrictEqual(saved.attributes, next),
            'Saved view read-back differs.'
          );
          counts.viewsAdded++;
        } catch (error) {
          differences.push({
            code: 'view-write-unconfirmed',
            source: { id },
            destination: { id: viewId },
            view: view.name,
          });
          throw error;
        }
      }
    } catch (error) {
      if (![403, 404].includes((error as { status?: number }).status ?? 0))
        throw error;
      differences.push({
        code: 'view-list-unavailable',
        source: { id: sourceId },
      });
    }
    if (
      !listed &&
      !differences.some(({ code }) => code === 'view-list-unavailable')
    )
      differences.push({ code: 'view-list-empty', source: { id: sourceId } });
    completed = true;
    return { ...counts, dryRun, differences: differences.length };
  } finally {
    await writeMigrationReport(output, {
      phase: 'enrich',
      status: !completed ? 'incomplete' : dryRun ? 'planned' : 'verified',
      mode: 'zip',
      runner: 'bulk',
      source: { id: sourceId },
      destination: {
        workspaceId: target.workspaceId,
        parentId: target.parentId,
      },
      counts: { pages: 0, databases: 1, records: counts.records },
      differences,
      enrichment: { databaseId, ...counts, dryRun },
    });
  }
}
