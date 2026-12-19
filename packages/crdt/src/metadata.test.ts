import { describe, expect, it } from 'vitest';

import { pageAttributesSchema } from '@colanode/core';

import { YDoc } from './index';

const page = (metadata?: Record<string, string>) => ({
  type: 'page' as const,
  name: 'A page',
  parentId: '01page',
  ...(metadata && { metadata }),
});

describe('node metadata', () => {
  it('keeps properties the application does not know', () => {
    const doc = new YDoc();
    doc.update(
      pageAttributesSchema,
      page({ 'notion.id': '22f16ec4c93448d2a808d1f86e1eb019' })
    );

    expect(doc.getObject()).toEqual(
      page({ 'notion.id': '22f16ec4c93448d2a808d1f86e1eb019' })
    );
  });

  it('merges two writers who set different properties', () => {
    const start = new YDoc();
    start.update(pageAttributesSchema, page({ 'notion.id': 'abc' }));
    const state = start.getState();

    const one = new YDoc(state);
    one.update(
      pageAttributesSchema,
      page({ 'notion.id': 'abc', 'notion.url': 'https://example.invalid/abc' })
    );
    const two = new YDoc(state);
    two.update(
      pageAttributesSchema,
      page({ 'notion.id': 'abc', 'import.reservation': 'parent-unresolved' })
    );

    const merged = new YDoc(state);
    merged.applyUpdate(one.getState());
    merged.applyUpdate(two.getState());

    // Neither writer touched the other's property, so neither is undone.
    expect(merged.getObject()).toEqual(
      page({
        'notion.id': 'abc',
        'notion.url': 'https://example.invalid/abc',
        'import.reservation': 'parent-unresolved',
      })
    );
  });

  it('is absent on a node that was never given any', () => {
    const doc = new YDoc();
    doc.update(pageAttributesSchema, page());

    expect(doc.getObject()).toEqual(page());
  });

  it('refuses a property too large to belong to a node', () => {
    const doc = new YDoc();

    expect(() =>
      doc.update(pageAttributesSchema, page({ note: 'x'.repeat(1025) }))
    ).toThrow();
    expect(() =>
      doc.update(pageAttributesSchema, page({ ['k'.repeat(65)]: 'x' }))
    ).toThrow();
  });

  it('refuses more properties than a node may carry', () => {
    const doc = new YDoc();
    const many = Object.fromEntries(
      Array.from({ length: 65 }, (_, index) => ['k' + index, 'v'])
    );

    expect(() => doc.update(pageAttributesSchema, page(many))).toThrow();
  });
});
