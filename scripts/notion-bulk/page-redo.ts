import { isDeepStrictEqual } from 'node:util';

import {
  generateId,
  getNodeModel,
  IdType,
  type Block,
  type FieldAttributes,
  type FieldValue,
  type Mutation,
  type NodeAttributes,
  type PageExportSnapshot,
  type RichTextContent,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';

import { attributes, type PlannedFile, type PlannedNode } from './checkpoint';
import { bindParentId, PLACEHOLDER_PARENT_ID } from './destination';
import { bodyLines, embedded, nameOf, type Plan } from './page-check';
import {
  isAddedRow,
  isRowWithoutPage,
  pagesForRow,
  rowsForPage,
} from './page-check-pairs';
import {
  bodyDigest,
  digest,
  redoneBody,
  type BodyLinks,
} from './page-redo-body';

export type LiveBody = {
  revision: string | null;
  content: RichTextContent | null;
  state: string | null;
  mode: 'crdt' | 'shared';
};

/** What this needs to read from Tsuzunowa. */
export type RedoReader = {
  /** Attributes as saved now, or undefined when gone or not shown to us. */
  node(id: string): Promise<{ state: string } | undefined>;
  body(id: string): Promise<LiveBody>;
  snapshot(id: string, offset?: number): Promise<PageExportSnapshot>;
  awaitsContents(id: string): Promise<boolean>;
};

/**
 * What earlier runs wrote. Without it a second run would take our own writing
 * for somebody's edit, and make what it added once more.
 */
export type RedoMemory = {
  /** IDs given to what the import did not have. */
  ids: Record<string, string>;
  /**
   * Which of those Tsuzunowa has had. One that is not shown any more was
   * removed by a person, while one that is not here was never finished.
   */
  created?: Record<string, true>;
  written: Record<
    string,
    {
      body?: string;
      name?: string;
      parentId?: string;
      fields?: Record<string, unknown>;
    }
  >;
};

export const emptyMemory = (): RedoMemory => ({ ids: {}, written: {} });

type Text = { title: string; id: string };
export type Edit = Text & {
  what: 'body' | 'title' | 'values' | 'place';
  now: string[];
  source: string[];
};

export type RedoPlan = {
  target: Text;
  /** The page the text of a row was on. It stays as it is. */
  copiedFrom?: Text;
  creates: {
    id: string;
    /** What the memory finds it by, also in another plan of the page. */
    keys: string[];
    parentId: string;
    kind: string;
    title: string;
    attributes: NodeAttributes;
  }[];
  moves: (Text & { from: string; to: string; toTitle: string })[];
  uploads: { id: string; name: string; path: string; size: number }[];
  bodies: (Text & {
    revision: string | null;
    blocks: Record<string, Block>;
    digest: string;
    now: string[];
    next: string[];
    created: boolean;
  })[];
  values: (Text & {
    name?: string;
    fields: Record<string, FieldValue>;
    /** What these columns hold now. */
    before: Record<string, unknown>;
    lines: { column: string; now: string; next: string }[];
  })[];
  /** Somebody changed these since. They are left alone. */
  edited: Edit[];
  /** What this cannot bring over, and where. */
  left: (Text & {
    why:
      | 'column'
      | 'option'
      | 'relation'
      | 'reference'
      | 'gone'
      | 'same-name'
      | 'rows-not-checked'
      | 'other-database'
      | 'image-icon'
      | 'place';
    names: string[];
  })[];
};

/** The attributes in a saved node state. */
export const readState = (state: string) =>
  new YDoc(state).getObject<NodeAttributes>();

export const written = (value: FieldValue | undefined) =>
  value?.value === null || value?.value === '' ? undefined : value?.value;

const calculated = new Set([
  'formula',
  'rollup',
  'created_at',
  'created_by',
  'updated_at',
  'updated_by',
  'button',
]);

const shortened = (text: string) =>
  text.length > 200 ? text.slice(0, 200) + '…' : text;

export type RedoChoice =
  | { status: 'choose'; candidates: PlannedNode[]; of: 'row' | 'page' }
  | { status: 'ready'; target: PlannedNode; source: PlannedNode };

export class PageRedo {
  private readonly same: boolean;
  private readonly ids = new Map<string, string>();
  private readonly fieldIds = new Map<string, string>();
  private readonly adding = new Set<string>();
  private readonly live = new Map<string, NodeAttributes | undefined>();
  private oldByNotion?: Map<string, PlannedNode[]>;
  private sourceByNotion?: Map<string, PlannedNode[]>;

  constructor(
    private readonly old: Plan,
    /** Where the contents come from: a later plan, or the import itself. */
    private readonly source: Plan,
    private readonly reader: RedoReader,
    private readonly memory: RedoMemory,
    /** Pages whose edits a person decided to replace. */
    private readonly overwrite: ReadonlySet<string> = new Set()
  ) {
    this.same = old.sha256 === source.sha256;
  }

  private index(plan: Plan) {
    const found = new Map<string, PlannedNode[]>();
    for (const row of plan.db
      .prepare(
        `SELECT * FROM nodes
         WHERE json_extract(attrs, '$.type') IN ('page', 'database', 'record')`
      )
      .iterate() as Iterable<unknown> as Iterable<PlannedNode>) {
      const id = plan.notionId(row);
      if (!id) continue;
      const rows = found.get(id);
      if (rows) rows.push(row);
      else found.set(id, [row]);
    }
    return found;
  }

  private inOld(notion: string) {
    this.oldByNotion ??= this.index(this.old);
    return this.oldByNotion.get(notion) ?? [];
  }

  private inSource(notion: string) {
    this.sourceByNotion ??= this.index(this.source);
    return this.sourceByNotion.get(notion) ?? [];
  }

  /** What to redo a page from, once a person has said which row is meant. */
  choose(row: PlannedNode, other?: PlannedNode): RedoChoice {
    const kind = attributes(row).type;
    if (kind !== 'page' && kind !== 'record')
      throw new Error('Give the address of a page or a row.');
    const newer = this.same ? this.source : undefined;
    const from = (page: PlannedNode) => {
      const planned = this.same ? this.source.byPath(page.path) : undefined;
      if (planned) return planned;
      const id = this.old.notionId(page);
      const found = (id ? this.inSource(id) : []).filter((node) =>
        ['page', 'record'].includes(attributes(node).type)
      );
      if (found.length === 1) return found[0]!;
      throw new Error(
        found.length
          ? 'The export has that page more than once.'
          : 'The export given as the source does not have that page.'
      );
    };
    if (other) {
      const pair = [row, other];
      const record = pair.find((node) => attributes(node).type === 'record');
      const page = pair.find((node) => attributes(node).type === 'page');
      if (!record || !page)
        throw new Error(
          '--with joins a page and a row: one address of each kind.'
        );
      return { status: 'ready', target: record, source: from(page) };
    }
    if (kind === 'record') {
      if (!isRowWithoutPage(row))
        return { status: 'ready', target: row, source: from(row) };
      const { decided, candidates } = pagesForRow(this.old, row, newer);
      if (decided)
        return { status: 'ready', target: row, source: from(decided) };
      if (candidates.length)
        return { status: 'choose', candidates, of: 'page' };
      return { status: 'ready', target: row, source: from(row) };
    }
    const source = from(row);
    if (attributes(source).type !== 'record' || !this.same)
      return { status: 'ready', target: row, source };
    const { decided, candidates } = rowsForPage(this.old, row, newer);
    return decided
      ? { status: 'ready', target: decided, source }
      : { status: 'choose', candidates, of: 'row' };
  }

  private key(node: PlannedNode) {
    return this.source.sha256 + ':' + node.path;
  }

  /** Given an ID by an earlier run that may have stopped before adding it. */
  private unfinished(id: string) {
    return (
      !this.memory.created?.[id] && Object.values(this.memory.ids).includes(id)
    );
  }

  private notionKey(node: PlannedNode) {
    // A copy of a table has the Notion ID of the table it was copied from.
    const id = node.path.includes('#') ? undefined : this.source.notionId(node);
    return id && attributes(node).type + ':' + id;
  }

  /** Where a node of the source is in Tsuzunowa, whether or not it is ours. */
  private at(id: string): string | undefined {
    const known = this.ids.get(id);
    if (known) return known;
    const node = this.source.byId(id);
    if (!node) return undefined;
    const notionKey = this.notionKey(node);
    const found =
      this.memory.ids[this.key(node)] ??
      (notionKey && this.memory.ids[notionKey]) ??
      this.imported(node)?.id;
    if (found) this.ids.set(id, found);
    return found;
  }

  private imported(node: PlannedNode): PlannedNode | undefined {
    if (this.source === this.old) return node;
    const { type } = attributes(node);
    if (this.same) {
      const old = this.old.byPath(node.path);
      if (old && attributes(old).type === type) return old;
      if (old && type === 'record')
        return isAddedRow(this.source, node.path)
          ? undefined
          : rowsForPage(this.old, old, this.source).decided;
      if (/^#|#(?:row|inline-db|linked-view|view)/.test(node.path))
        return undefined;
    }
    const notion = this.source.notionId(node);
    if (!notion) return undefined;
    const found = this.inOld(notion).filter(
      (old) => attributes(old).type === type
    );
    return found.length === 1 ? found[0] : undefined;
  }

  private async read(id: string) {
    if (!this.live.has(id)) {
      const found = await this.reader.node(id);
      this.live.set(id, found && readState(found.state));
    }
    return this.live.get(id);
  }

  private links(): BodyLinks {
    const notionUrl = (id: string) => {
      const node = this.source.byId(id);
      const notion = node && this.source.notionId(node);
      return notion && 'https://www.notion.so/' + notion;
    };
    return {
      node: (id) => this.at(id),
      notion: (id) => {
        const found = this.inOld(id).filter(({ created }) => created === 1);
        if (found.length) return found.length === 1 ? found[0]!.id : undefined;
        // Added by this run or an earlier one.
        const added = new Set(
          [
            ...['page', 'database', 'record'].map(
              (type) => this.memory.ids[type + ':' + id]
            ),
            ...this.inSource(id).map((node) => this.at(node.id)),
          ].filter((node) => node !== undefined)
        );
        return added.size === 1 ? [...added][0] : undefined;
      },
      notionUrl,
      name: (id) => this.source.fileName(id),
      workspaceId: this.old.target!.workspaceId,
    };
  }

  /** Every ID in planned attributes, as it is or will be in Tsuzunowa. */
  private bind(value: unknown): unknown {
    if (typeof value === 'string') {
      if (!/^[a-z0-9]{28}$/.test(value)) return value;
      return this.fieldIds.get(value) ?? this.at(value) ?? value;
    }
    if (Array.isArray(value)) return value.map((item) => this.bind(item));
    if (value && typeof value === 'object')
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          this.fieldIds.get(key) ?? key,
          this.bind(item),
        ])
      );
    return value;
  }

  private async fieldsOf(database: string) {
    const attrs = await this.read(database);
    return attrs?.type === 'database' ? attrs.fields : {};
  }

  /** Columns of a database that is already there keep the IDs they have. */
  private async joinColumns(sourceDatabase: string, database: string) {
    const planned = this.source.byId(sourceDatabase);
    const attrs = planned && attributes(planned);
    if (attrs?.type !== 'database') return;
    const fields = Object.values(await this.fieldsOf(database));
    for (const field of Object.values(attrs.fields)) {
      const same = fields.filter(
        ({ name, type }) => name === field.name && type === field.type
      );
      if (same.length === 1) this.fieldIds.set(field.id, same[0]!.id);
    }
  }

  async plan(choice: { target: PlannedNode; source: PlannedNode }) {
    const { target, source } = choice;
    if (target.created !== 1)
      throw new Error('The import has not created this page yet.');
    const now = await this.read(target.id);
    if (!now)
      throw new Error(
        'Tsuzunowa does not have this page any more, or does not show it to this account.'
      );
    const oldPage =
      this.same && attributes(target).type === 'record'
        ? this.old.byPath(source.path)
        : undefined;
    const plan: RedoPlan = {
      target: { id: target.id, title: nameOf(now) },
      ...(oldPage &&
        oldPage.id !== target.id && {
          copiedFrom: { id: oldPage.id, title: nameOf(attributes(oldPage)) },
        }),
      creates: [],
      moves: [],
      uploads: [],
      bodies: [],
      values: [],
      edited: [],
      left: [],
    };
    this.ids.set(source.id, target.id);
    const pages: { source: PlannedNode; id: string; created: boolean }[] = [];
    await this.place(plan, source, target.id, true);
    await this.walk(plan, pages, source, target.id, false);

    // Everything has its ID now, so what refers to it can be written.
    const planned = plan.creates.map(({ id }) => id);
    for (const create of plan.creates) {
      const attrs = create.attributes;
      if (attrs.type === 'database')
        for (const field of Object.values(attrs.fields)) {
          const related =
            'databaseId' in field ? String(field.databaseId) : undefined;
          const at = related && this.at(related);
          if (at && !planned.includes(at)) await this.joinColumns(related, at);
        }
    }
    for (const create of plan.creates)
      create.attributes = {
        ...(this.bind(create.attributes) as object),
        parentId: create.parentId,
      } as NodeAttributes;
    for (const page of pages) {
      await this.body(plan, page);
      if (!page.created) await this.attributes(plan, page);
    }
    // Text that is left alone does not show an attachment added now.
    const kept = new Set(
      plan.edited.flatMap(({ id, what }) => (what === 'body' ? [id] : []))
    );
    const shown = JSON.stringify([plan.bodies, plan.values]);
    const unseen = new Set(
      plan.creates.flatMap(({ id, kind, parentId }) =>
        kind === 'file' && kept.has(parentId) && !shown.includes(id) ? [id] : []
      )
    );
    plan.creates = plan.creates.filter(({ id }) => !unseen.has(id));
    plan.uploads = plan.uploads.filter(({ id }) => !unseen.has(id));
    return plan;
  }

  private async walk(
    plan: RedoPlan,
    pages: { source: PlannedNode; id: string; created: boolean }[],
    source: PlannedNode,
    id: string,
    created: boolean
  ) {
    const { type } = attributes(source);
    if (type === 'page' || type === 'record')
      pages.push({ source, id, created });
    if (type === 'page' || type === 'record')
      await this.files(plan, source, id, created);
    let present: Set<string> | undefined;
    for (const child of this.source.children(source.id)) {
      const attrs = attributes(child);
      if (attrs.type === 'file') continue;
      const known = this.at(child.id);
      if (known && !this.adding.has(known)) {
        const resumed = this.unfinished(known);
        const ours = Object.values(this.memory.ids).includes(known);
        const now = await this.read(known);
        if (now) {
          await this.place(plan, child, known, false);
          if (attrs.type === 'page')
            await this.walk(plan, pages, child, known, false);
          else if (attrs.type === 'database') {
            if (ours) await this.walk(plan, pages, child, known, false);
            else
              plan.left.push({
                id: known,
                title: nameOf(attrs),
                why: 'rows-not-checked',
                names: [],
              });
          } else if (attrs.type === 'record' && ours)
            await this.walk(plan, pages, child, known, false);
          continue;
        }
        if (!resumed) {
          plan.left.push({
            id: known,
            title: nameOf(attrs),
            why: 'gone',
            names: [],
          });
          continue;
        }
      }
      if (!created && !known) {
        // Somebody may have put the page back by hand.
        present ??= await this.unknownChildren(id);
        if (present.has(attrs.type + ':' + nameOf(attrs))) {
          plan.left.push({
            id,
            title: nameOf(attrs),
            why: 'same-name',
            names: [],
          });
          continue;
        }
      }
      const next = known ?? child.id;
      this.ids.set(child.id, next);
      this.adding.add(next);
      plan.creates.push({
        id: next,
        keys: [this.key(child), this.notionKey(child)].filter(
          (key) => key !== undefined
        ),
        parentId: id,
        kind: attrs.type,
        title: nameOf(attrs),
        attributes: attrs,
      });
      this.icon(plan, child, next);
      await this.walk(plan, pages, child, next, true);
    }
  }

  private icon(plan: RedoPlan, node: PlannedNode, id: string) {
    const image = this.source.db
      .prepare('SELECT 1 FROM icons WHERE node_id=?')
      .get(node.id);
    if (image && !('avatar' in attributes(node)))
      plan.left.push({
        id,
        title: nameOf(attributes(node)),
        why: 'image-icon',
        names: [],
      });
  }

  /** What is in a page that neither the import nor an earlier run made. */
  private async unknownChildren(id: string) {
    const found = new Set<string>();
    const ours = new Set(Object.values(this.memory.ids));
    let offset: number | null = 0;
    while (offset !== null) {
      const page: PageExportSnapshot = await this.reader.snapshot(id, offset);
      for (const child of page.children)
        if (!ours.has(child.id) && !this.old.byId(child.id))
          found.add(child.kind + ':' + (child.name ?? ''));
      offset = page.nextOffset;
    }
    return found;
  }

  private async place(
    plan: RedoPlan,
    source: PlannedNode,
    id: string,
    root: boolean
  ) {
    // An export of one page does not say where the page belongs.
    if (root && (!this.same || this.source === this.old)) return;
    const { type } = attributes(source);
    if (type !== 'page' && type !== 'database') return;
    const planned = this.source.byId(source.parent_id);
    const now = (await this.read(id))!;
    const at = 'parentId' in now ? (now.parentId ?? '') : '';
    const was =
      this.memory.written[id]?.parentId ??
      bindParentId(
        this.old.byId(id)?.parent_id ?? at,
        this.old.target!.parentId
      );
    const want = planned
      ? this.at(planned.id)
      : [PLACEHOLDER_PARENT_ID, this.source.target?.parentId].includes(
            source.parent_id
          )
        ? this.old.target!.parentId
        : undefined;
    const title = nameOf(now);
    const removed =
      want &&
      want !== at &&
      planned &&
      !this.adding.has(want) &&
      !(await this.read(want));
    if (!want || removed) {
      plan.left.push({
        id,
        title,
        why: 'place',
        names: [planned ? nameOf(attributes(planned)) : ''],
      });
      return;
    }
    if (want === at) return;
    const name = (node: string) =>
      this.old.name(node) ??
      plan.creates.find((create) => create.id === node)?.title ??
      '';
    if (at !== was && !this.overwrite.has(id))
      plan.edited.push({
        id,
        title,
        what: 'place',
        now: [name(at)],
        source: [name(want)],
      });
    else
      plan.moves.push({
        id,
        title,
        from: at,
        to: want,
        toTitle: name(want),
      });
  }

  private async files(
    plan: RedoPlan,
    source: PlannedNode,
    id: string,
    created: boolean
  ) {
    const list = (from: Plan, owner: string) =>
      from.db
        .prepare('SELECT * FROM files WHERE owner=? ORDER BY rowid')
        .all(owner) as unknown as PlannedFile[];
    const base = (path: string) => path.split('/').at(-1)!;
    const free = created ? [] : list(this.old, id);
    const seen = new Map<string, number>();
    for (const file of list(this.source, source.id)) {
      const name = this.source.fileName(file.id) ?? base(file.path);
      const label = base(file.path) + ':' + file.size;
      const nth = seen.get(label) ?? 0;
      seen.set(label, nth + 1);
      const key = 'file:' + id + ':' + label + ':' + nth;
      const match = free.findIndex(
        (old) => base(old.path) === base(file.path) && old.size === file.size
      );
      const old = match < 0 ? undefined : free.splice(match, 1)[0];
      const known = this.memory.ids[key] ?? old?.id;
      const next = known ?? file.id;
      this.ids.set(file.id, next);
      const upload = { id: next, name, path: file.path, size: file.size };
      if (known && (await this.read(known))) {
        if (await this.reader.awaitsContents(known)) plan.uploads.push(upload);
        continue;
      }
      if (known && !this.unfinished(known)) {
        plan.left.push({ id: known, title: name, why: 'gone', names: [] });
        continue;
      }
      const node = this.source.byId(file.id);
      if (!node) continue;
      this.adding.add(next);
      plan.creates.push({
        id: next,
        keys: [key],
        parentId: id,
        kind: 'file',
        title: name,
        attributes: attributes(node),
      });
      plan.uploads.push(upload);
    }
  }

  /**
   * The body of a source page without the pages, databases and attachments a
   * person removed. One the text in Tsuzunowa still has a place for keeps it, so
   * that it shows again when it is taken out of the trash.
   */
  private async withoutRemoved(
    plan: RedoPlan,
    source: PlannedNode,
    now: RichTextContent | null
  ) {
    const body = this.source.body(source.id);
    if (!body) return body;
    const shown = ({ id, attrs }: Block) =>
      String(attrs?.sourceDatabaseId ?? attrs?.id ?? id);
    const kept = new Set(
      Object.values(now?.blocks ?? {}).flatMap((block) =>
        embedded.has(block.type) ? [shown(block)] : []
      )
    );
    const blocks = { ...body.blocks };
    for (const [key, block] of Object.entries(body.blocks)) {
      if (!embedded.has(block.type)) continue;
      const id = this.at(shown(block));
      if (!id || this.adding.has(id) || (await this.read(id))) continue;
      if (!plan.left.some((left) => left.why === 'gone' && left.id === id))
        plan.left.push({
          id,
          title: this.source.fileName(shown(block)) ?? '',
          why: 'gone',
          names: [],
        });
      if (kept.has(id)) continue;
      // Its block has the ID of the node, and is put back here on a restore.
      delete blocks[key];
      if (
        block.parentId === source.id ||
        Object.values(blocks).some(
          ({ parentId }) => parentId === block.parentId
        )
      )
        continue;
      // A column or list item has to hold something.
      const empty = generateId(IdType.Block);
      blocks[empty] = {
        id: empty,
        type: 'paragraph',
        parentId: block.parentId,
        index: block.index,
        content: [],
      };
    }
    return { ...body, blocks };
  }

  private async body(
    plan: RedoPlan,
    page: { source: PlannedNode; id: string; created: boolean }
  ) {
    const { id, created } = page;
    const now: LiveBody = created
      ? { revision: null, content: null, state: null, mode: 'crdt' }
      : await this.reader.body(id);
    const body = await this.withoutRemoved(plan, page.source, now.content);
    if (now.mode !== 'crdt')
      throw new Error(
        'This account cannot edit the space of the page. Use the account of the import.'
      );
    // Shown there now, but not put there by the import: a page somebody added
    // must not drop out of sight.
    const keep = Object.values(now.content?.blocks ?? {}).filter(
      (block) =>
        ['page', 'database', 'folder', 'file'].includes(block.type) &&
        !block.attrs?.sourceDatabaseId &&
        !this.old.byId(String(block.attrs?.id ?? block.id)) &&
        !Object.values(this.memory.ids).includes(
          String(block.attrs?.id ?? block.id)
        )
    );
    const { blocks, missing } = redoneBody(
      { id: page.source.id, body },
      { id, body: now.content },
      this.links(),
      keep
    );
    const title =
      created || !this.live.get(id)
        ? nameOf(attributes(page.source))
        : nameOf(this.live.get(id)!);
    const next: RichTextContent = { type: 'rich_text', blocks };
    const wanted = bodyDigest(id, next);
    const present = bodyDigest(id, now.content);
    if (missing.length)
      plan.left.push({ id, title, why: 'reference', names: missing });
    if (wanted === present) return;
    // What somebody added has no name in the plans.
    for (const { id: block, type, attrs } of Object.values(
      now.content?.blocks ?? {}
    )) {
      const shown = String(attrs?.id ?? block);
      if (embedded.has(type) && !this.old.byId(shown)) await this.read(shown);
    }
    const name = (node: string) => {
      const live = this.live.get(node);
      return (
        (live && nameOf(live)) ||
        this.old.fileName(node) ||
        plan.creates.find((create) => create.id === node)?.title
      );
    };
    const lines = {
      now: bodyLines(id, now.content, name),
      next: bodyLines(id, next, name),
    };
    const was =
      this.memory.written[id]?.body ??
      bodyDigest(id, this.old.byId(id) ? this.old.body(id) : undefined);
    if (present !== was && !this.overwrite.has(id)) {
      plan.edited.push({
        id,
        title,
        what: 'body',
        now: lines.now,
        source: lines.next,
      });
      return;
    }
    plan.bodies.push({
      id,
      title,
      revision: now.revision,
      blocks,
      digest: wanted,
      ...lines,
      created,
    });
  }

  private async attributes(
    plan: RedoPlan,
    { source, id }: { source: PlannedNode; id: string }
  ) {
    const now = (await this.read(id))!;
    const planned = attributes(source);
    const imported = this.old.byId(id);
    const was = imported && attributes(imported);
    const memory = this.memory.written[id];
    const title = nameOf(now);
    const change: RedoPlan['values'][number] = {
      id,
      title,
      fields: {},
      before: {},
      lines: [],
    };
    const replace = this.overwrite.has(id);
    const name = nameOf(planned);
    // The row a page was joined to has its title from the table.
    if (planned.type === now.type && name && name !== title) {
      if (replace || title === (memory?.name ?? (was && nameOf(was)) ?? name))
        change.name = name;
      else
        plan.edited.push({
          id,
          title,
          what: 'title',
          now: [title],
          source: [name],
        });
    }
    if (
      planned.type === 'record' &&
      now.type === 'record' &&
      !(this.same && isAddedRow(this.source, source.path))
    ) {
      const database = this.source.byId(source.parent_id);
      const at = database && this.at(database.id);
      if (at !== now.databaseId)
        plan.left.push({
          id,
          title,
          why: 'other-database',
          names: [database ? nameOf(attributes(database)) : ''],
        });
      else
        await this.values(
          plan,
          change,
          planned.fields,
          this.source.fields(source),
          now.fields,
          (was?.type === 'record' ? was.fields : {}) as Record<
            string,
            FieldValue
          >,
          await this.fieldsOf(at),
          replace
        );
    }
    if (change.name !== undefined || Object.keys(change.fields).length)
      plan.values.push(change);
  }

  private async values(
    plan: RedoPlan,
    change: RedoPlan['values'][number],
    planned: Record<string, FieldValue>,
    columns: Record<string, FieldAttributes>,
    now: Record<string, FieldValue>,
    was: Record<string, FieldValue>,
    present: Record<string, FieldAttributes>,
    replace: boolean
  ) {
    const { id, title } = change;
    const memory = this.memory.written[id]?.fields ?? {};
    const left = { column: [], option: [], relation: [] } as Record<
      'column' | 'option' | 'relation',
      string[]
    >;
    const edited: { now: string[]; source: string[] } = { now: [], source: [] };
    for (const [key, value] of Object.entries(planned)) {
      const column = columns[key];
      if (!column || written(value) === undefined) continue;
      if (calculated.has(column.type)) continue;
      const same = Object.values(present).filter(
        (field) => field.name === column.name && field.type === column.type
      );
      if (same.length !== 1) {
        left.column.push(column.name);
        continue;
      }
      const field = same[0]!;
      const options = (from: FieldAttributes) =>
        ('options' in from && from.options ? from.options : {}) as Record<
          string,
          { id: string; name: string }
        >;
      const translate = (item: string): string | undefined => {
        if (field.type === 'relation') {
          const record = this.at(item);
          if (!record) left.relation.push(this.source.name(item) ?? item);
          return record;
        }
        if (field.type === 'select' || field.type === 'multi_select') {
          const option = options(column)[item];
          const match = Object.entries(options(field)).find(
            ([, { name }]) => name === option?.name
          );
          if (!match)
            left.option.push(column.name + ': ' + (option?.name ?? ''));
          return match?.[0];
        }
        return this.ids.get(item) ?? item;
      };
      const raw = value.value;
      let next = raw as unknown;
      if (Array.isArray(raw)) {
        const items = raw.map((item) => translate(String(item)));
        // A shorter list would look like the whole one.
        if (items.some((item) => item === undefined)) continue;
        next = items;
      } else if (field.type === 'select') {
        next = translate(String(raw));
        if (next === undefined) continue;
      }
      const current = written(now[field.id]);
      if (isDeepStrictEqual(current, next)) continue;
      const say = (item: unknown): string =>
        Array.isArray(item)
          ? item.map(say).join(', ')
          : item === undefined
            ? ''
            : (options(field)[String(item)]?.name ??
              (field.type === 'relation'
                ? this.old.name(String(item))
                : undefined) ??
              shortened(String(item)));
      const before =
        field.id in memory ? memory[field.id] : written(was[field.id]);
      if (!replace && !isDeepStrictEqual(current, before)) {
        edited.now.push(column.name + ': ' + say(current));
        edited.source.push(column.name + ': ' + say(next));
        continue;
      }
      change.fields[field.id] = { ...value, value: next } as FieldValue;
      change.before[field.id] = current ?? null;
      change.lines.push({
        column: column.name,
        now: say(current),
        next: say(next),
      });
    }
    for (const why of ['column', 'option', 'relation'] as const)
      if (left[why].length)
        plan.left.push({ id, title, why, names: [...new Set(left[why])] });
    if (edited.now.length)
      plan.edited.push({ id, title, what: 'values', ...edited });
  }
}

export const changesAnything = (plan: RedoPlan) =>
  plan.creates.length +
    plan.moves.length +
    plan.uploads.length +
    plan.bodies.length +
    plan.values.length >
  0;

/** Names exactly this plan, made of what Tsuzunowa holds right now. */
export const approvalOf = (plan: RedoPlan) =>
  digest([
    'notion-page-redo-v1',
    plan.target.id,
    plan.creates.map(({ id, parentId, attributes }) => [
      id,
      parentId,
      attributes,
    ]),
    plan.moves,
    plan.uploads,
    plan.bodies.map(({ id, revision, digest }) => [id, revision, digest]),
    plan.values,
  ]);

export function nodeUpdate(
  id: string,
  state: string,
  change: (attrs: NodeAttributes) => NodeAttributes
): Mutation | null {
  const doc = new YDoc(state);
  const next = change(doc.getObject<NodeAttributes>());
  const update = doc.update(getNodeModel(next.type).attributesSchema, next);
  if (!update) return null;
  const createdAt = new Date().toISOString();
  return {
    type: 'node.update',
    id: generateId(IdType.Mutation),
    createdAt,
    data: {
      nodeId: id,
      updateId: generateId(IdType.Update),
      createdAt,
      data: encodeState(update),
    },
  };
}
