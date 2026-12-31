import {
  BODY_FORM,
  Block,
  BlockLeaf,
  databaseModel,
  DatabaseViewAttributes,
  databaseViewModel,
  documentContentSchema,
  FieldAttributes,
  FieldValue,
  generateFractionalIndex,
  generateId,
  IdType,
  Mutation,
  NodeAttributes,
  NodeModel,
  pageModel,
  recordModel,
  spaceModel,
  SpecialId,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';

import type { User } from '../types';
import type { BlockSpec, Inline } from './blocks';

const DAY = 86_400_000;

export type FieldSpec =
  | { type: 'select' | 'multi_select'; options: Record<string, string> }
  | { type: 'relation'; database: string }
  | {
      type: 'text' | 'number' | 'boolean' | 'date' | 'url' | 'collaborator';
    };

/**
 * A value as the content files write it: option names for a select, record
 * keys for a relation, person keys for a person, and for a date the number of
 * days from today.
 */
export type ValueSpec = string | number | boolean | string[];

export type RowSpec = {
  key: string;
  name: string;
  values: Record<string, ValueSpec>;
  body?: BlockSpec[];
  /** Who wrote the row. The main account when left out. */
  by?: string;
};

export type ViewSpec = {
  name: string;
  layout: DatabaseViewAttributes['layout'];
  /** The only fields to show, by name. All of them when left out. */
  show?: string[];
  groupBy?: string;
  filters?: { field: string; operator: string; value?: ValueSpec }[];
  /** Field names, or "name" for the title. A leading "-" sorts downwards. */
  sorts?: string[];
  timeline?: { start: string; end: string; scale: 'day' | 'week' | 'month' };
  nameWidth?: number;
  /** Only for a block on a page: the database does not list it as a tab. */
  inline?: boolean;
  /** What the tab says, when `name` is only a key. */
  label?: string;
};

export type DatabaseSpec = {
  key: string;
  name: string;
  /** What the title column is called. */
  title: string;
  icon: string;
  parent: string;
  fields: Record<string, FieldSpec>;
  views: ViewSpec[];
  rows: RowSpec[];
};

export type PageSpec = {
  key: string;
  name: string;
  icon: string;
  parent: string;
  body: BlockSpec[];
};

export type SpaceSpec = {
  key: string;
  name: string;
  description: string;
  icon: string;
  /** The pages directly in the space, from top to bottom. */
  children: string[];
};

export type StudioContent = {
  space: SpaceSpec;
  pages: PageSpec[];
  databases: DatabaseSpec[];
};

const indexes = (count: number) => {
  const result: string[] = [];
  for (let i = 0; i < count; i++) {
    result.push(generateFractionalIndex(result[i - 1] ?? null, null));
  }
  return result;
};

const encode = (
  schema: Parameters<YDoc['update']>[0],
  value: Parameters<YDoc['update']>[1]
) => {
  const update = new YDoc().update(schema, value);
  if (!update) throw new Error('A sample node came out empty.');
  return encodeState(update);
};

/** Turns the content files into the mutations each sample account sends. */
export class StudioBuilder {
  private readonly ids = new Map<string, string>();
  private readonly created = new Set<string>();
  private readonly today: number;

  constructor(
    private readonly workspaceId: string,
    /** The accounts by person key. The first one owns the workspace. */
    private readonly people: Map<string, User>,
    now = new Date()
  ) {
    this.today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  }

  public build(content: StudioContent) {
    this.register(content.space.key, IdType.Space);
    content.pages.forEach(({ key }) => this.register(key, IdType.Page));
    content.databases.forEach(({ key }) => this.register(key, IdType.Database));

    this.buildSpace(content.space);
    // Every node first, parents before children, and only then the bodies,
    // so that a body can point at any page or database.
    const bodies: (() => void)[] = [];

    const waiting = [
      ...content.pages.map((page) => ({
        key: page.key,
        parent: page.parent,
        build: () => bodies.push(this.buildPage(page)),
      })),
      ...content.databases.map((database) => ({
        key: database.key,
        parent: database.parent,
        build: () => bodies.push(...this.buildDatabase(database)),
      })),
    ];
    while (waiting.length > 0) {
      const next = waiting.findIndex(({ parent }) =>
        this.created.has(this.nodeId(parent))
      );
      if (next < 0) {
        throw new Error(
          `No parent for: ${waiting.map(({ key }) => key).join(', ')}`
        );
      }
      waiting.splice(next, 1)[0]!.build();
    }
    bodies.forEach((body) => body());

    const missing = [...this.ids].filter(([, id]) => !this.created.has(id));
    if (missing.length > 0) {
      throw new Error(
        `The sample points at things it never creates: ${missing.map(([key]) => key).join(', ')}`
      );
    }
  }

  private id(key: string, type: IdType) {
    let id = this.ids.get(key);
    if (!id) {
      id = generateId(type);
      this.ids.set(key, id);
    }
    return id;
  }

  private register(key: string, type: IdType) {
    if (this.ids.has(`node:${key}`)) throw new Error(`Used twice: ${key}`);
    this.ids.set(`node:${key}`, generateId(type));
  }

  /** The id of the space, page or database with this key. */
  private nodeId(key: string) {
    const id = this.ids.get(`node:${key}`);
    if (!id) throw new Error(`No page or database: ${key}`);
    return id;
  }

  private rowId = (database: string, key: string) =>
    this.id(`row:${database}/${key}`, IdType.Record);
  private viewId = (database: string, name: string) =>
    this.id(`view:${database}/${name}`, IdType.DatabaseView);

  private person(key?: string) {
    const user =
      key === undefined
        ? this.people.values().next().value
        : this.people.get(key);
    if (!user) throw new Error(`Unknown person: ${key}`);
    return user;
  }

  private createNode(
    id: string,
    attributes: NodeAttributes,
    model: NodeModel,
    by?: string
  ) {
    if (this.created.has(id)) throw new Error(`Created twice: ${id}`);
    this.created.add(id);
    const createdAt = new Date().toISOString();
    this.person(by).mutations.push({
      id: generateId(IdType.Mutation),
      type: 'node.create',
      createdAt,
      data: {
        nodeId: id,
        updateId: generateId(IdType.Update),
        createdAt,
        data: encode(model.attributesSchema, attributes),
      },
    } satisfies Mutation);
  }

  private createBody(id: string, body: BlockSpec[], by?: string) {
    const blocks: Record<string, Block> = {};
    this.addBlocks(body, id, blocks);
    const createdAt = new Date().toISOString();
    this.person(by).mutations.push({
      id: generateId(IdType.Mutation),
      type: 'document.update',
      createdAt,
      data: {
        documentId: id,
        updateId: generateId(IdType.Update),
        createdAt,
        data: encode(documentContentSchema, { type: 'rich_text', blocks }),
        form: BODY_FORM,
      },
    } satisfies Mutation);
  }

  private buildSpace(space: SpaceSpec) {
    const order = indexes(space.children.length);
    this.createNode(
      this.nodeId(space.key),
      {
        type: 'space',
        name: space.name,
        description: space.description,
        avatar: space.icon,
        visibility: 'private',
        collaborators: Object.fromEntries(
          [...this.people.values()].map(({ userId }) => [userId, 'admin'])
        ),
        children: Object.fromEntries(
          space.children.map((key, position) => {
            const id = this.nodeId(key);
            return [id, { id, index: order[position] }];
          })
        ),
      },
      spaceModel
    );
  }

  private buildPage(page: PageSpec) {
    const id = this.nodeId(page.key);
    this.createNode(
      id,
      {
        type: 'page',
        name: page.name,
        avatar: page.icon,
        parentId: this.nodeId(page.parent),
      },
      pageModel
    );
    return () => this.createBody(id, page.body);
  }

  private buildDatabase(database: DatabaseSpec) {
    const id = this.nodeId(database.key);
    const names = Object.keys(database.fields);
    const order = indexes(names.length);
    const fields = new Map<string, FieldAttributes>();
    names.forEach((name, position) => {
      const spec = database.fields[name]!;
      const common = {
        id: generateId(IdType.Field),
        name,
        index: order[position]!,
      };
      if (spec.type === 'relation') {
        fields.set(name, {
          ...common,
          type: spec.type,
          databaseId: this.nodeId(spec.database),
        });
      } else if (spec.type === 'select' || spec.type === 'multi_select') {
        const options = Object.entries(spec.options);
        const optionOrder = indexes(options.length);
        fields.set(name, {
          ...common,
          type: spec.type,
          options: Object.fromEntries(
            options.map(([option, color], index) => {
              const optionId = generateId(IdType.SelectOption);
              return [
                optionId,
                {
                  id: optionId,
                  name: option,
                  color,
                  index: optionOrder[index]!,
                },
              ];
            })
          ),
        });
      } else {
        fields.set(name, { ...common, type: spec.type });
      }
    });

    this.createNode(
      id,
      {
        type: 'database',
        name: database.name,
        avatar: database.icon,
        parentId: this.nodeId(database.parent),
        nameField: { name: database.title },
        fields: Object.fromEntries(
          [...fields.values()].map((field) => [field.id, field])
        ),
      },
      databaseModel
    );

    const viewOrder = indexes(database.views.length);
    database.views.forEach((view, position) =>
      this.createNode(
        this.viewId(database.key, view.name),
        this.viewAttributes(view, id, viewOrder[position]!, fields),
        databaseViewModel
      )
    );

    const bodies: (() => void)[] = [];
    for (const row of database.rows) {
      const rowId = this.rowId(database.key, row.key);
      const values: Record<string, FieldValue> = {};
      for (const [name, value] of Object.entries(row.values)) {
        const field = this.field(fields, name);
        values[field.id] = this.fieldValue(field, value);
      }
      this.createNode(
        rowId,
        {
          type: 'record',
          name: row.name,
          parentId: id,
          databaseId: id,
          fields: values,
        },
        recordModel,
        row.by
      );
      const { body } = row;
      if (body) bodies.push(() => this.createBody(rowId, body, row.by));
    }
    return bodies;
  }

  private field(fields: Map<string, FieldAttributes>, name: string) {
    const field = fields.get(name);
    if (!field) throw new Error(`Unknown field: ${name}`);
    return field;
  }

  private viewAttributes(
    view: ViewSpec,
    parentId: string,
    index: string,
    fields: Map<string, FieldAttributes>
  ): DatabaseViewAttributes {
    const fieldId = (name: string) =>
      name === 'name' ? SpecialId.Name : this.field(fields, name).id;
    view.show?.forEach(fieldId);
    return {
      type: 'database_view',
      name: view.label ?? view.name,
      layout: view.layout,
      parentId,
      index,
      // The sample has no pictures, so its cards are text only.
      ...(view.layout === 'gallery' && { galleryCover: 'none' as const }),
      ...(view.inline && { inline: true }),
      ...(view.nameWidth && { nameWidth: view.nameWidth }),
      ...(view.groupBy && { groupBy: fieldId(view.groupBy) }),
      ...(view.timeline && {
        timeline: {
          startFieldId: fieldId(view.timeline.start),
          endFieldId: fieldId(view.timeline.end),
          scale: view.timeline.scale,
        },
      }),
      ...(view.show && {
        fields: Object.fromEntries(
          [...fields].map(([name, { id }]) => [
            id,
            { id, display: view.show!.includes(name) },
          ])
        ),
      }),
      ...(view.filters && {
        filters: Object.fromEntries(
          view.filters.map(({ field: name, operator, value }) => {
            const field = this.field(fields, name);
            const id = generateId(IdType.ViewFilter);
            return [
              id,
              {
                id,
                type: 'field' as const,
                fieldId: field.id,
                operator,
                value: this.filterValue(field, value),
              },
            ];
          })
        ),
      }),
      ...(view.sorts && {
        sorts: Object.fromEntries(
          view.sorts.map((sort) => {
            const id = generateId(IdType.ViewSort);
            return [
              id,
              {
                id,
                fieldId: fieldId(sort.replace(/^-/, '')),
                direction: sort.startsWith('-')
                  ? ('desc' as const)
                  : ('asc' as const),
              },
            ];
          })
        ),
      }),
    };
  }

  private filterValue(field: FieldAttributes, value?: ValueSpec) {
    if (value === undefined) return null;
    if (field.type === 'select' || field.type === 'multi_select') {
      return [value].flat().map((name) => this.option(field, String(name)));
    }
    if (field.type === 'relation') {
      return [value].flat().map((key) => this.linkedRow(field, String(key)));
    }
    if (field.type === 'date') return this.date(Number(value));
    if (field.type === 'collaborator') {
      return [value].flat().map((key) => this.person(String(key)).userId);
    }
    return value;
  }

  private option(
    field: Extract<FieldAttributes, { type: 'select' | 'multi_select' }>,
    name: string
  ) {
    const option = Object.values(field.options ?? {}).find(
      (candidate) => candidate.name === name
    );
    if (!option) throw new Error(`${field.name} has no option "${name}"`);
    return option.id;
  }

  private linkedRow(
    field: Extract<FieldAttributes, { type: 'relation' }>,
    key: string
  ) {
    const [database] = [...this.ids].find(([, id]) => id === field.databaseId)!;
    return this.rowId(database.replace(/^node:/, ''), key);
  }

  /** Days from today. A day on a weekend becomes the Monday after it. */
  private date(days: number) {
    const date = new Date(this.today + days * DAY);
    const weekday = date.getUTCDay();
    const shift = weekday === 6 ? 2 : weekday === 0 ? 1 : 0;
    return new Date(date.getTime() + shift * DAY).toISOString();
  }

  private fieldValue(field: FieldAttributes, value: ValueSpec): FieldValue {
    const list = () => [value].flat().map(String);
    if (field.type === 'select') {
      return { type: 'string', value: this.option(field, String(value)) };
    }
    if (field.type === 'multi_select') {
      return {
        type: 'string_array',
        value: list().map((name) => this.option(field, name)),
      };
    }
    if (field.type === 'relation') {
      return {
        type: 'string_array',
        value: list().map((key) => this.linkedRow(field, key)),
      };
    }
    if (field.type === 'collaborator') {
      return {
        type: 'string_array',
        value: list().map((key) => this.person(key).userId),
      };
    }
    if (field.type === 'date') {
      return { type: 'string', value: this.date(Number(value)) };
    }
    if (field.type === 'number') {
      return { type: 'number', value: Number(value) };
    }
    if (field.type === 'boolean') {
      return { type: 'boolean', value: Boolean(value) };
    }
    if (field.type === 'text') return { type: 'text', value: String(value) };
    return { type: 'string', value: String(value) };
  }

  private addBlocks(
    specs: BlockSpec[],
    parentId: string,
    blocks: Record<string, Block>
  ) {
    const order = indexes(specs.length);
    specs.forEach((spec, position) => {
      const id = spec.node ? this.nodeId(spec.node) : generateId(IdType.Block);
      const attrs = {
        ...spec.attrs,
        ...(spec.source && {
          sourceDatabaseId: this.nodeId(spec.source.database),
          sourceViewId: this.viewId(spec.source.database, spec.source.view),
        }),
      };
      blocks[id] = {
        id,
        type: spec.type,
        parentId,
        index: order[position]!,
        ...(Object.keys(attrs).length > 0 && { attrs }),
        ...(spec.text?.length && {
          content: spec.text.map((text) => this.leaf(text)),
        }),
      };
      if (spec.children) this.addBlocks(spec.children, id, blocks);
    });
  }

  private leaf(inline: Inline): BlockLeaf {
    if (typeof inline === 'string') return { type: 'text', text: inline };
    const marks = [
      ...(inline.page
        ? [
            {
              type: 'link',
              attrs: {
                href: `/${this.workspaceId}/${this.nodeId(inline.page)}`,
              },
            },
          ]
        : []),
      ...(inline.bold ? [{ type: 'bold' }] : []),
      ...(inline.color
        ? [{ type: 'color', attrs: { color: inline.color } }]
        : []),
    ];
    return {
      type: 'text',
      text: inline.text,
      ...(marks.length > 0 && { marks }),
    };
  }
}
