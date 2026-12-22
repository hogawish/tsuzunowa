import assert from 'node:assert/strict';
import test from 'node:test';
import { generateNKeysBetween } from 'fractional-indexing';

import { createDatabaseConverter } from './database-engine.mjs';

const { convertExistingView } = createDatabaseConverter(generateNKeysBetween);
const properties = {
  title: { id: 'title', name: 'Name', type: 'title' },
  tags: { id: 'tags', name: 'Tags', type: 'multi_select' },
};
const fields = {
  tags: { id: 'tags-field', name: 'Tags', type: 'multi_select' },
};
const view = (cover) => ({
  id: 'gallery-1',
  type: 'gallery',
  name: 'Gallery',
  sorts: [{ property: 'title', direction: 'ascending' }],
  filter: { property: 'title', title: { contains: 'A' } },
  configuration: {
    properties: [{ property_id: 'tags', visible: true }],
    cover,
    cover_size: 'large',
    cover_aspect: 'contain',
    card_layout: 'compact',
  },
});

test('gallery settings, filters, and sort convert deterministically', () => {
  const first = convertExistingView(
    'db-1',
    view({ type: 'page_content' }),
    properties,
    fields
  );
  const second = convertExistingView(
    'db-1',
    view({ type: 'page_content' }),
    properties,
    fields
  );
  assert.deepEqual(first, second);
  assert.equal(first.settings?.layout, 'gallery');
  assert.equal(first.settings?.galleryCover, 'first-image');
  assert.equal(first.settings?.galleryCoverSize, 'large');
  assert.equal(first.settings?.galleryCoverAspect, 'contain');
  assert.equal(first.settings?.galleryCardLayout, 'compact');
  assert.equal(first.settings?.fields?.['tags-field']?.display, true);
  assert.deepEqual(
    Object.values(first.settings?.sorts ?? {}).map(({ fieldId }) => fieldId),
    ['name']
  );
  assert.equal(Object.values(first.settings?.filters ?? {})[0]?.type, 'field');
  assert(
    first.details.some(
      ({ code, setting }) =>
        code === 'view-presentation' && setting.includes('page_content')
    )
  );
});

test('explicitly cleared and omitted covers remain distinct', () => {
  const cleared = convertExistingView('db-1', view(null), properties, fields);
  assert.equal(cleared.settings?.galleryCover, 'none');
  const missing = view(undefined);
  delete missing.configuration.cover;
  const unknown = convertExistingView('db-1', missing, properties, fields);
  assert.equal(unknown.settings?.galleryCover, 'none');
  assert(
    unknown.details.some(({ setting }) => setting.includes('not supplied'))
  );
  const invalid = convertExistingView('db-1', view({}), properties, fields);
  assert.equal(invalid.settings?.galleryCover, 'none');
  assert(invalid.details.some(({ setting }) => setting.includes('invalid')));
  const legacy = convertExistingView(
    'db-1',
    view({ type: 'page_content_first' }),
    properties,
    fields
  );
  assert.equal(legacy.settings?.galleryCover, 'first-image');
});

test('unavailable cover sources remain visible in the difference report', () => {
  const page = convertExistingView(
    'db-1',
    view({ type: 'page_cover' }),
    properties,
    fields
  );
  assert.equal(page.settings?.galleryCover, 'page-cover');
  assert(
    page.details.some(
      ({ code, setting }) =>
        code === 'view-presentation' && setting.includes('page cover')
    )
  );
  const property = convertExistingView(
    'db-1',
    view({ type: 'property', property_id: 'missing' }),
    properties,
    fields
  );
  assert.equal(property.settings?.galleryCover, 'none');
  assert(property.details.some(({ setting }) => setting === 'missing'));
});

test('list view uses the same destination database fields, filters and order', () => {
  const source = {
    id: 'list-1',
    type: 'list',
    name: 'List',
    sorts: [{ property: 'title', direction: 'descending' }],
    filter: { property: 'title', title: { contains: 'A' } },
    configuration: {
      properties: [{ property_id: 'tags', visible: true, width: 120 }],
      group_by: { property_id: 'tags' },
    },
  };
  const first = convertExistingView('db-1', source, properties, fields);
  assert.deepEqual(
    first,
    convertExistingView('db-1', source, properties, fields)
  );
  assert.equal(first.settings?.layout, 'list');
  assert.equal(first.settings?.fields?.['tags-field']?.display, true);
  assert.equal(first.settings?.fields?.['tags-field']?.width, undefined);
  assert.equal(
    Object.values(first.settings?.sorts ?? {})[0]?.direction,
    'desc'
  );
  assert.equal(Object.values(first.settings?.filters ?? {})[0]?.type, 'field');
  assert(first.details.some(({ code }) => code === 'view-group'));
  assert(first.details.some(({ code }) => code === 'view-columns'));
});
