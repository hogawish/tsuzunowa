import {
  BasicIndex,
  and,
  createCollection,
  createLiveQueryCollection,
  eq,
  ilike,
} from '@tanstack/react-db';
import { describe, expect, it } from 'vitest';

import { parseNodeSubset } from '../src/lib/node-subset';

// A view asks for a page of records. The page limit only reaches the local
// database when every condition goes with it -- otherwise the limit would cut
// the rows before the real filter ran, and matching records would vanish. So
// what matters here is which filters carry their limit and which give it up.

type Row = {
  id: string;
  type: string;
  name: string;
  fields: Record<string, { value: unknown }>;
};

type Rows = { nodes: Row };
type Builder = {
  from: (source: unknown) => Builder;
  where: (predicate: (row: Rows) => unknown) => Builder;
  orderBy: (selector: (row: Rows) => unknown, direction: string) => Builder;
  limit: (count: number) => Builder;
};

const askedFor = async (build: (q: Builder, nodes: unknown) => unknown) => {
  let asked: ReturnType<typeof parseNodeSubset> | null = null;
  const nodes = createCollection<Row, string>({
    getKey: (item) => item.id,
    defaultIndexType: BasicIndex,
    autoIndex: 'eager',
    syncMode: 'on-demand',
    sync: {
      rowUpdateMode: 'full',
      sync({ markReady }) {
        markReady();
        return {
          loadSubset: (options) => {
            asked = parseNodeSubset(options as never);
          },
        };
      },
    },
  });

  const live = createLiveQueryCollection({
    query: ((q: Builder) => build(q, nodes)) as never,
    startSync: true,
  });
  await live.preload();

  const result = asked as ReturnType<typeof parseNodeSubset> | null;
  if (!result) throw new Error('the collection was never asked for a subset');
  return {
    filters: result.filters.map(
      (filter) => `${filter.field.join('.')} ${filter.operator}`
    ),
    sorts: result.sorts.map((sort) => sort.field.join('.')),
    limit: result.limit,
  };
};

describe('what a page of a view asks the local database for', () => {
  it('sends a contains filter down with the limit', async () => {
    expect(
      await askedFor((q, nodes) =>
        q
          .from({ nodes })
          .where(({ nodes: n }: Rows) =>
            and(eq(n.type, 'record'), ilike(n.name, '%cafe%'))
          )
          .orderBy(({ nodes: n }: Rows) => n.name, 'asc')
          .limit(100)
      )
    ).toEqual({
      filters: ['type eq', 'name ilike'],
      sorts: ['name'],
      limit: 100,
    });
  });

  it('keeps the limit when sorting by a field of the record', async () => {
    expect(
      await askedFor((q, nodes) =>
        q
          .from({ nodes })
          .where(({ nodes: n }: Rows) => eq(n.type, 'record'))
          .orderBy(({ nodes: n }: Rows) => n.fields['f1']?.value, 'asc')
          .limit(100)
      )
    ).toEqual({
      filters: ['type eq'],
      sorts: ['fields.f1.value'],
      limit: 100,
    });
  });

  it('gives up the limit for a pattern SQLite would fold differently', async () => {
    // SQLite folds case for ASCII only. 'CAFÉ' would match in the view and
    // not in SQL, so the whole set has to come back and be filtered here.
    expect(
      await askedFor((q, nodes) =>
        q
          .from({ nodes })
          .where(({ nodes: n }: Rows) =>
            and(eq(n.type, 'record'), ilike(n.name, '%CAFÉ%'))
          )
          .orderBy(({ nodes: n }: Rows) => n.name, 'asc')
          .limit(100)
      )
    ).toEqual({ filters: ['type eq'], sorts: ['name'], limit: undefined });
  });
});

describe('a field name that is not a plain name', () => {
  // A field id arrives by sync. Quoting keeps it out of the statement, and
  // this keeps it from pointing at some other place in the attributes: a
  // filter believed complete takes the page limit with it, and a limit over
  // the wrong rows hides the right ones.
  it('gives up the limit rather than send a path it cannot vouch for', async () => {
    expect(
      await askedFor((q, nodes) =>
        q
          .from({ nodes })
          .where(({ nodes: n }: Rows) =>
            eq(n.fields["x' OR 1=1 --"]?.value, 'a')
          )
          .orderBy(({ nodes: n }: Rows) => n.name, 'asc')
          .limit(100)
      )
    ).toEqual({ filters: [], sorts: ['name'], limit: undefined });
  });

  it('gives up the limit when the sort points somewhere odd', async () => {
    expect(
      await askedFor((q, nodes) =>
        q
          .from({ nodes })
          .where(({ nodes: n }: Rows) => eq(n.type, 'record'))
          .orderBy(({ nodes: n }: Rows) => n.fields['a.b']?.value, 'asc')
          .limit(100)
      )
    ).toEqual({ filters: ['type eq'], sorts: [], limit: undefined });
  });
});
