import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { FieldAttributes } from '@colanode/core';
import { RecordAttributes } from '@colanode/ui/components/records/record-attributes';
import { RecordProvider } from '@colanode/ui/components/records/record-provider';
import { getSelectOptionColorClass } from '@colanode/ui/lib/databases';
import { buildPageExport } from '@colanode/ui/lib/page-export';

import {
  mountDatabase,
  testRecord,
  testView,
  unmountDatabase,
} from '../helpers/database';

vi.mock('@colanode/ui/hooks/use-metadata', () => ({
  useMetadata: () => [undefined, vi.fn()],
}));
vi.mock('@colanode/ui/components/avatars/avatar', () => ({
  Avatar: () => null,
}));

afterEach(unmountDatabase);

const option = (id: string, name: string) => ({
  id,
  name,
  color: 'gray',
  index: id,
});
const status: FieldAttributes = {
  id: 'status',
  type: 'select',
  name: 'Status',
  index: 'a0',
  options: { doing: option('doing', 'In progress') },
};
const tags: FieldAttributes = {
  id: 'tags',
  type: 'multi_select',
  name: 'Tags',
  index: 'a1',
  options: { one: option('one', 'Layout'), two: option('two', 'Colour') },
};
const owner: FieldAttributes = {
  id: 'owner',
  type: 'collaborator',
  name: 'Owner',
  index: 'a2',
};
const parent: FieldAttributes = {
  id: 'parent',
  type: 'relation',
  name: 'Parent',
  index: 'a3',
  databaseId: 'db',
};
const by: FieldAttributes = {
  id: 'by',
  type: 'created_by',
  name: 'Created by',
  index: 'a4',
};
const updated: FieldAttributes = {
  id: 'updated',
  type: 'updated_at',
  name: 'Updated',
  index: 'a5',
};
const card = (id: string) =>
  document.querySelector<HTMLElement>(`[data-record-id="${id}"]`)!;

describe('a canvas card', () => {
  const show = async (fields: FieldAttributes[]) => {
    const view = testView({ layout: 'canvas' });
    await mountDatabase({
      fields,
      views: [view],
      records: [
        testRecord(
          'full',
          'Shot 1',
          {
            status: { type: 'string', value: 'doing' },
            tags: { type: 'string_array', value: ['one', 'two'] },
            owner: { type: 'string_array', value: ['other'] },
            parent: { type: 'string_array', value: ['bare'] },
          },
          { updatedAt: '2026-02-03T04:05:06.000Z', updatedBy: 'other' }
        ),
        testRecord('bare', 'Shot 2'),
      ],
    });
    await screen.findByRole('link', { name: 'Shot 1' });
  };

  it('names the chosen options, not their ids', async () => {
    await show([status, tags]);
    expect(card('full')).toHaveTextContent('StatusIn progressTagsLayoutColour');
  });

  it('names people and related records', async () => {
    await show([owner, parent]);
    await waitFor(() =>
      expect(card('full')).toHaveTextContent('OwnerBobParentShot 2')
    );
  });

  it('shows who made the record and when it changed', async () => {
    await show([by, updated]);
    const time = new Date('2026-02-03T04:05:06.000Z');
    await waitFor(() =>
      expect(card('full')).toHaveTextContent(
        `Created byAliceUpdated${time.toLocaleDateString()} ${time.toLocaleTimeString()}`
      )
    );
  });

  it('leaves out a field with no value', async () => {
    await show([status, tags]);
    expect(within(card('bare')).queryByText('Status')).toBeNull();
    expect(within(card('bare')).queryByText('Tags')).toBeNull();
  });
});

const typed: FieldAttributes[] = [
  { id: 'note', type: 'text', name: 'Note', index: 'b0' },
  { id: 'count', type: 'number', name: 'Count', index: 'b1' },
  { id: 'link', type: 'url', name: 'Link', index: 'b2' },
  { id: 'mail', type: 'email', name: 'Mail', index: 'b3' },
  { id: 'phone', type: 'phone', name: 'Phone', index: 'b4' },
];
const typedValues = {
  note: { type: 'text', value: 'A short note' },
  count: { type: 'number', value: 0 },
  link: { type: 'string', value: 'https://example.com' },
  mail: { type: 'string', value: 'a@example.com' },
  phone: { type: 'string', value: '000-1111' },
} as const;
const all = [status, tags, owner, parent, ...typed];

describe.each(['list', 'board', 'gallery', 'calendar'])(
  'a record in the %s layout',
  (layout) => {
    const due: FieldAttributes = {
      id: 'due',
      type: 'date',
      name: 'Due',
      index: 'c0',
    };
    const now = new Date();
    const today = {
      due: {
        type: 'string' as const,
        value: new Date(
          Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
        ).toISOString(),
      },
    };
    const show = async () => {
      await mountDatabase({
        fields: [...all, due],
        views: [
          testView({
            layout,
            groupBy:
              layout === 'board'
                ? 'status'
                : layout === 'calendar'
                  ? 'due'
                  : undefined,
            fields: Object.fromEntries(
              all.map(({ id }) => [id, { id, display: true }])
            ),
          }),
        ],
        records: [
          testRecord('full', 'Shot 1', { ...typedValues, ...today }),
          testRecord('bare', 'Shot 2', today),
        ],
      });
      const at = async (name: string) => {
        const title = await screen.findByText(name);
        return (title.closest('li') ??
          title.closest('.database-gallery-card') ??
          title.closest('a'))!;
      };
      return { full: await at('Shot 1'), bare: await at('Shot 2') };
    };

    it('shows typed values as text, not as boxes to type in', async () => {
      const { full } = await show();
      for (const text of [
        'A short note',
        '0',
        'https://example.com',
        'a@example.com',
        '000-1111',
      ])
        expect(within(full as HTMLElement).getByText(text)).toBeVisible();
      expect(full.querySelector('input')).toBeNull();
    });

    it('leaves nothing where a value is missing', async () => {
      const { bare } = await show();
      expect(bare.querySelector('input')).toBeNull();
      for (const { name } of all)
        expect(bare.querySelector(`[title="${name}"]`)).toBeNull();
    });
  }
);

describe('a table cell', () => {
  it('is typed in by someone who can edit, and only read by someone who cannot', async () => {
    const records = [
      testRecord('full', 'Shot 1', typedValues, { createdBy: 'other' }),
    ];
    await mountDatabase({ fields: typed, records });
    expect(await screen.findByDisplayValue('A short note')).toBeVisible();
    await unmountDatabase();

    await mountDatabase({ fields: typed, records, role: 'viewer' });
    expect(await screen.findByText('A short note')).toBeVisible();
    expect(screen.queryByDisplayValue('A short note')).toBeNull();
    expect(screen.getByText('https://example.com')).toBeVisible();
  });
});

const showPage = async (
  record: ReturnType<typeof testRecord>,
  fields: FieldAttributes[],
  role: 'admin' | 'viewer' = 'admin'
) => {
  const mounted = await mountDatabase({
    children: (
      <RecordProvider record={record as never} role={role}>
        <RecordAttributes />
      </RecordProvider>
    ),
    fields,
    records: [record, testRecord('other-row', 'Shot 2')],
    role,
  });
  await screen.findByText(fields[0]!.name);
  return mounted;
};

describe('a record page', () => {
  const due: FieldAttributes = {
    id: 'due',
    type: 'date',
    name: 'Due',
    index: 'c0',
  };
  const done: FieldAttributes = {
    id: 'done',
    type: 'boolean',
    name: 'Done',
    index: 'c1',
  };

  it.each(['admin', 'viewer'] as const)(
    'marks every kind of field with no value as empty for a role of %s',
    async (role) => {
      const fields = [...all, due];
      await showPage(
        testRecord('bare', 'Shot 1', {}, { createdBy: 'other' }),
        fields,
        role
      );
      expect(screen.getAllByText('Empty')).toHaveLength(fields.length);
      // An exported page has the values only.
      for (const mark of screen.getAllByText('Empty'))
        expect(mark).toHaveAttribute('data-export-exclude');
    }
  );

  it('does not mark a zero, a checkbox or the time of a change as empty', async () => {
    await showPage(testRecord('full', 'Shot 1', typedValues), [
      ...typed,
      done,
      by,
      updated,
    ]);
    expect(screen.queryByText('Empty')).toBeNull();
  });
});

describe('a long text on a record page', () => {
  const text = 'First line\nSecond line\n\nLast line';
  const [note] = typed;
  const record = testRecord(
    'full',
    'Shot 1',
    { note: { type: 'text', value: text } },
    { createdBy: 'other' }
  );
  const exported = () =>
    buildPageExport(document.querySelector('body > div')!, 'Shot 1');

  it('keeps its lines and can be typed in', async () => {
    const { nodes, mutate } = await showPage(record, [note!]);
    const box = screen.getByRole('textbox', { name: 'Note' });
    expect(box).toHaveValue(text);
    box.focus();
    fireEvent.change(box, { target: { value: text + '\nMore' } });
    expect(nodes.get('full')).toMatchObject({
      fields: { note: { type: 'text', value: text + '\nMore' } },
    });
    // It is saved once typing stops, which is not left for the next test.
    await waitFor(() => expect(mutate).toHaveBeenCalledOnce());
  });

  it('keeps its lines for someone who cannot edit', async () => {
    await showPage(record, [note!], 'viewer');
    expect(screen.queryByRole('textbox', { name: 'Note' })).toBeNull();
    const shown = screen.getByText(/First line/);
    expect(shown.textContent).toBe(text);
    expect(shown).toHaveClass('whitespace-pre-wrap');
  });

  it.each(['admin', 'viewer'] as const)(
    'is in the exported page once for a role of %s',
    async (role) => {
      await showPage(record, [note!], role);
      expect((await exported()).split(text)).toHaveLength(2);
    }
  );
});

it('keeps the dark colours of a cell and a grey option neutral', async () => {
  await mountDatabase({
    fields: typed,
    records: [testRecord('full', 'Shot 1', typedValues)],
  });
  const cell = await screen.findByDisplayValue('A short note');
  expect(cell.className).not.toContain('dark:bg-input');
  expect(getSelectOptionColorClass('gray')).not.toContain('dark:bg-gray');
});
