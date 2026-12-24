import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  documentContentSchema,
  FieldAttributes,
  getNodeModel,
  LoginSuccessOutput,
  NodeAttributes,
  RichTextContent,
  syncMutationsInputSchema,
} from '@colanode/core';
import { decodeState, YDoc } from '@colanode/crdt';

import { generateStudio, type Sample, samples } from '.';
import type { User } from '../types';

const now = new Date(2026, 5, 10);

const generate = (sample: Sample) => {
  const users = sample.people.map(
    ({ key }): User => ({
      login: {} as LoginSuccessOutput,
      userId: `user-${key}`,
      mutations: [],
    })
  );
  generateStudio(sample, 'workspace', users, now);

  const nodes = new Map<string, NodeAttributes>();
  const bodies = new Map<string, RichTextContent>();
  for (const user of users) {
    for (const mutation of user.mutations) {
      if (mutation.type === 'node.create') {
        const doc = new YDoc(decodeState(mutation.data.data));
        const attributes = doc.getObject<NodeAttributes>();
        getNodeModel(attributes.type).attributesSchema.parse(attributes);
        // The server refuses a node whose parent it does not know yet.
        if ('parentId' in attributes) {
          assert.ok(nodes.has(attributes.parentId!), attributes.type);
        }
        nodes.set(mutation.data.nodeId, attributes);
      } else if (mutation.type === 'document.update') {
        const { documentId, data } = mutation.data;
        assert.ok(nodes.has(documentId));
        bodies.set(
          documentId,
          documentContentSchema.parse(new YDoc(decodeState(data)).getObject())
        );
      }
    }
  }
  return { users, nodes, bodies };
};

/** What each sample opens with, and what its tasks and their state are called. */
const expected: Record<string, { top: string[]; tasks: [string, string] }> = {
  studio: {
    top: ['NMH スタジオ Top', 'RKT スタジオ Top'],
    tasks: ['タスク', 'ステータス'],
  },
  'studio-en': { top: ['Studio Home'], tasks: ['Tasks', 'Status'] },
};

for (const [name, sample] of Object.entries(samples))
  describe(name, () => {
    const { users, nodes, bodies } = generate(sample);
    const {
      top: topPages,
      tasks: [tasksName, statusName],
    } = expected[name]!;
    const ofType = <T extends NodeAttributes['type']>(type: T) =>
      [...nodes].filter(
        (entry): entry is [string, Extract<NodeAttributes, { type: T }>] =>
          entry[1].type === type
      );

    test('the sample has one space that opens with its top pages', () => {
      for (const { mutations } of users) {
        syncMutationsInputSchema.parse({ mutations });
      }
      const spaces = ofType('space');
      assert.equal(spaces.length, 1);
      const [spaceId, space] = spaces[0]!;
      const top = [...nodes].filter(
        ([, node]) => 'parentId' in node && node.parentId === spaceId
      );
      assert.deepEqual(
        top.map(([, node]) => 'name' in node && node.name),
        topPages
      );
      assert.deepEqual(
        Object.values(space.children ?? {})
          .toSorted((a, b) => (a.index! < b.index! ? -1 : 1))
          .map(({ id }) => id),
        top.map(([id]) => id)
      );
      assert.equal(Object.keys(space.collaborators).length, users.length);
    });

    test('every value, view and block points at something that exists', () => {
      const userIds = new Set(users.map(({ userId }) => userId));
      for (const [, record] of ofType('record')) {
        const database = nodes.get(record.databaseId);
        assert.ok(database?.type === 'database');
        for (const [fieldId, value] of Object.entries(record.fields)) {
          const field: FieldAttributes | undefined = database.fields[fieldId];
          assert.ok(field, `${record.name} has a value without a field`);
          const values = [value.value].flat();
          if (field.type === 'select' || field.type === 'multi_select') {
            values.forEach((id) => assert.ok(field.options?.[String(id)]));
          } else if (field.type === 'collaborator') {
            values.forEach((id) => assert.ok(userIds.has(String(id))));
          } else if (field.type === 'relation') {
            for (const id of values) {
              const target = nodes.get(String(id));
              assert.ok(target?.type === 'record');
              assert.equal(target.databaseId, field.databaseId);
            }
          }
        }
      }

      for (const [, view] of ofType('database_view')) {
        const database = nodes.get(view.parentId);
        assert.ok(database?.type === 'database');
        const known = (id?: string | null) =>
          id == null || id === 'name' || id in database.fields;
        assert.ok(known(view.groupBy), view.name);
        assert.ok(known(view.timeline?.startFieldId), view.name);
        assert.ok(known(view.timeline?.endFieldId), view.name);
        assert.ok(Object.keys(view.fields ?? {}).every(known), view.name);
        for (const { fieldId } of Object.values(view.sorts ?? {})) {
          assert.ok(known(fieldId), view.name);
        }
        for (const filter of Object.values(view.filters ?? {})) {
          assert.ok(
            filter.type === 'field' && known(filter.fieldId),
            view.name
          );
        }
      }

      const embedded = new Set<string>();
      for (const [documentId, { blocks }] of bodies) {
        for (const block of Object.values(blocks)) {
          assert.ok(block.parentId === documentId || blocks[block.parentId]);
          if (block.type === 'page') {
            assert.equal(nodes.get(block.id)?.type, 'page');
          }
          if (block.type === 'database') {
            const source = block.attrs?.sourceDatabaseId;
            assert.equal(nodes.get(source ?? block.id)?.type, 'database');
            embedded.add(source ?? block.id);
            if (source) {
              const view = nodes.get(block.attrs?.sourceViewId);
              assert.ok(view?.type === 'database_view');
              assert.equal(view.parentId, source);
            }
          }
          for (const leaf of block.content ?? []) {
            for (const mark of leaf.marks ?? []) {
              if (mark.type !== 'link') continue;
              const target = /^\/workspace\/(\w+)$/.exec(mark.attrs?.href)?.[1];
              assert.equal(nodes.get(target!)?.type, 'page');
            }
          }
        }
      }
      // Nothing is left where a reader cannot find it from a page.
      assert.deepEqual(
        ofType('database')
          .filter(([id]) => !embedded.has(id))
          .map(([, { name }]) => name),
        []
      );
    });

    test('the tasks spread over every state around today', () => {
      const [databaseId, tasks] = ofType('database').find(
        ([, { name }]) => name === tasksName
      )!;
      const status = Object.values(tasks.fields).find(
        ({ name }) => name === statusName
      );
      assert.ok(status?.type === 'select');
      const counts = Object.fromEntries(
        Object.values(status.options!).map((option) => [
          option.name,
          ofType('record').filter(
            ([, record]) =>
              record.databaseId === databaseId &&
              record.fields[status.id]?.value === option.id
          ).length,
        ])
      );
      for (const [name, count] of Object.entries(counts)) {
        assert.ok(count > 0, `${name}: ${JSON.stringify(counts)}`);
      }
      assert.ok(ofType('record').length > 150);
    });

    test('two runs differ only in their ids', () => {
      const texts = ({ nodes, bodies }: ReturnType<typeof generate>) => [
        ...[...nodes.values()].map((node) => ('name' in node ? node.name : '')),
        ...[...bodies.values()].flatMap(({ blocks }) =>
          Object.values(blocks).flatMap(({ content }) =>
            (content ?? []).map(({ text }) => text)
          )
        ),
      ];
      assert.deepEqual(
        texts(generate(sample)),
        texts({ users, nodes, bodies })
      );
    });
  });
