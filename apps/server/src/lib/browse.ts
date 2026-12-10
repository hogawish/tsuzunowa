import { createHash } from 'node:crypto';

import { sql, type RawBuilder, type Transaction } from 'kysely';

import {
  boardColumnOrderKey,
  browseBoardColumnIdSchema,
  compareString,
  type BrowseBoardColumns,
  type BrowseTablePage,
  type BrowseViewList,
  type DatabaseViewLayout,
  type DatabaseViewSortAttributes,
  databaseAttributesSchema,
  databaseViewAttributesSchema,
  hasNodeRole,
  type RichTextContent,
  type FieldAttributes,
  type FieldValue,
  type NodeRole,
  type NodeType,
  type NodeAttributes,
  UserStatus,
  WorkspaceStatus,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { buildBrowseTableFilterPredicate } from '@colanode/server/lib/browse-table-filters';
import { updateDocument } from '@colanode/server/lib/documents';
import { getUserGroupGrants } from '@colanode/server/lib/groups';
import { createNode } from '@colanode/server/lib/nodes';
import { mergeSharedPageBody } from '@colanode/server/lib/page-shares';
import type { WorkspaceContext } from '@colanode/server/types/api';

export const browseKinds = [
  'space',
  'page',
  'folder',
  'database',
  'record',
] as const;
type BrowseKind = (typeof browseKinds)[number];
type BrowseChildKind = 'page' | 'record';
type BrowseItem = { id: string; kind: BrowseKind; name: string };
type BrowseNode = {
  id: string;
  type: NodeType;
  parent_id: string | null;
  root_id: string;
  role: NodeRole | null;
  database_id: string | null;
  created_by: string;
  published: boolean;
};

const pageSize = 40;
const containerKinds: readonly NodeType[] = [
  'space',
  'page',
  'folder',
  'database',
];
const ownedKinds: readonly NodeType[] = ['page', 'folder', 'database'];
const itemName = sql<string>`coalesce(nullif(n.attributes->>'name', ''), 'Untitled')`;

type BrowseAccess = {
  workspaceId: string;
  userId: string;
  spaceGrants: Set<string>;
  spaceEditors: Set<string>;
  pageGrants: Set<string>;
};

const getBrowseAccess = async (
  workspace: WorkspaceContext,
  trx: Transaction<DatabaseSchema>
): Promise<BrowseAccess | null> => {
  const { id: workspaceId, user } = workspace;
  const member = await trx
    .selectFrom('users')
    .innerJoin('workspaces', 'workspaces.id', 'users.workspace_id')
    .select('users.id')
    .where('users.id', '=', user.id)
    .where('users.account_id', '=', user.accountId)
    .where('users.workspace_id', '=', workspaceId)
    .where('users.role', '!=', 'none')
    .where('users.status', '=', UserStatus.Active)
    .where('workspaces.status', '=', WorkspaceStatus.Active)
    .executeTakeFirst();
  if (!member) return null;

  const spaceGrants = new Set<string>();
  const spaceEditors = new Set<string>();
  const pageGrants = new Set<string>();
  for (const grant of await getUserGroupGrants(workspaceId, user.id, trx)) {
    if (grant.type === 'space') {
      spaceGrants.add(grant.target_id);
      if (grant.role === 'editor') spaceEditors.add(grant.target_id);
    }
    if (grant.type === 'page') pageGrants.add(grant.target_id);
  }
  return {
    workspaceId,
    userId: user.id,
    spaceGrants,
    spaceEditors,
    pageGrants,
  };
};

const withBrowseRead = <T>(
  workspace: WorkspaceContext,
  read: (trx: Transaction<DatabaseSchema>, access: BrowseAccess) => Promise<T>
) =>
  database
    .transaction()
    .setIsolationLevel('repeatable read')
    .setAccessMode('read only')
    .execute(async (trx) => {
      await sql`set local statement_timeout = '2s'`.execute(trx);
      const access = await getBrowseAccess(workspace, trx);
      return access ? read(trx, access) : null;
    });

const paginate = (rows: BrowseItem[]) => ({
  items: rows.slice(0, pageSize),
  nextCursor: rows.length > pageSize ? rows[pageSize - 1]!.id : null,
});

export const browseRootsQuery = (
  trx: Transaction<DatabaseSchema>,
  access: Pick<
    BrowseAccess,
    'workspaceId' | 'userId' | 'spaceGrants' | 'pageGrants'
  >,
  cursor?: string
) => {
  const candidates = trx
    .selectFrom('nodes as n')
    .select(['n.id', 'n.type as kind', itemName.as('name')])
    .where('n.workspace_id', '=', access.workspaceId)
    .where('n.id', '>', cursor ?? '')
    .orderBy('n.id')
    .limit(pageSize + 1)
    .$narrowType<{ kind: 'space' | 'page' }>();

  const spaces = candidates
    .where('n.type', '=', 'space')
    .where('n.parent_id', 'is', null)
    .whereRef('n.id', '=', 'n.root_id').where(sql<boolean>`(
      (n.attributes->'collaborators'->>${access.userId}::text)
        in ('viewer', 'collaborator', 'editor', 'admin')
      or n.id = any(${[...access.spaceGrants]}::varchar[])
    )`);
  const directPages = candidates
    .innerJoin('page_shares as share', 'share.page_id', 'n.id')
    .where('n.type', '=', 'page')
    .where('share.viewer_id', '=', access.userId)
    .where('share.role', 'in', ['viewer', 'editor']);

  // Each source contributes a bounded cursor window. UNION removes pages
  // shared directly and through a group before applying the final limit.
  const roots = trx
    .selectFrom(spaces.as('visible_spaces'))
    .selectAll()
    .union(trx.selectFrom(directPages.as('direct_pages')).selectAll());
  if (access.pageGrants.size === 0)
    return roots.orderBy('id').limit(pageSize + 1);

  const groupPages = candidates
    .where('n.type', '=', 'page')
    .where(sql<boolean>`n.id = any(${[...access.pageGrants]}::varchar[])`);
  return roots
    .union(trx.selectFrom(groupPages.as('group_pages')).selectAll())
    .orderBy('id')
    .limit(pageSize + 1);
};

export const readBrowseRoots = (workspace: WorkspaceContext, cursor?: string) =>
  withBrowseRead(workspace, async (trx, access) =>
    paginate(await browseRootsQuery(trx, access, cursor).execute())
  );

const resolveBrowseNode = async (
  trx: Transaction<DatabaseSchema>,
  access: BrowseAccess,
  nodeId: string
) => {
  // Follow current parent edges by primary key. Stored root IDs and transitive
  // path rows can lag a move, so neither is an authorization source.
  const { rows } = await sql<BrowseNode>`
    with recursive ancestry as (
      select id, type, parent_id, root_id,
        attributes->'collaborators'->>${access.userId}::text as role,
        attributes->>'databaseId' as database_id, created_by,
        coalesce(attributes->>'publicationId' <> '', false) as published
      from nodes where id = ${nodeId} and workspace_id = ${access.workspaceId}
      union
      select parent.id, parent.type, parent.parent_id, parent.root_id,
        parent.attributes->'collaborators'->>${access.userId}::text,
        parent.attributes->>'databaseId', parent.created_by,
        coalesce(parent.attributes->>'publicationId' <> '', false)
      from nodes parent join ancestry child on parent.id = child.parent_id
      where parent.workspace_id = ${access.workspaceId}
    )
    select * from ancestry
  `.execute(trx);

  const ancestors = new Map(rows.map((row) => [row.id, row]));
  const node = ancestors.get(nodeId);
  if (!node || !browseKinds.some((kind) => kind === node.type)) return null;
  if (
    node.type === 'space' &&
    (node.parent_id !== null || node.root_id !== node.id)
  )
    return null;
  const parent = (row: BrowseNode) =>
    row.parent_id ? ancestors.get(row.parent_id) : undefined;
  const owningDatabase = parent(node);
  if (
    node.type === 'record' &&
    (owningDatabase?.type !== 'database' ||
      node.database_id !== owningDatabase.id)
  ) {
    return null;
  }

  const space = rows.find(
    (row) =>
      row.type === 'space' && row.parent_id === null && row.id === row.root_id
  );
  if (
    space &&
    ((space.role && hasNodeRole(space.role, 'viewer')) ||
      access.spaceGrants.has(space.id))
  ) {
    const writableBranch =
      node.root_id === space.id &&
      rows.every(
        (row) =>
          !row.published &&
          row.type !== 'channel' &&
          row.type !== 'chat' &&
          row.type !== 'message'
      );
    const editor =
      (space.role !== null && hasNodeRole(space.role, 'editor')) ||
      access.spaceEditors.has(space.id);
    const canEdit =
      writableBranch &&
      (node.type === 'page' || node.type === 'record') &&
      (editor || (node.type === 'record' && node.created_by === access.userId));
    let createChild: BrowseChildKind | undefined;
    if (writableBranch) {
      if (
        node.type === 'database' &&
        (editor ||
          (space.role !== null && hasNodeRole(space.role, 'collaborator')))
      ) {
        createChild = 'record';
      } else if (
        editor &&
        (node.type === 'space' ||
          node.type === 'page' ||
          node.type === 'folder')
      ) {
        createChild = 'page';
      }
    }
    return { node, scope: 'space' as const, canEdit, createChild };
  }

  // Match shared-page reads. Only a Page's own Page/Database children and an
  // owned Database's Records inherit the grant. A Folder cannot bridge it.
  let page =
    node.type === 'record' && owningDatabase
      ? parent(owningDatabase)
      : node.type === 'database'
        ? parent(node)
        : node;
  const sharedAncestors = new Set<string>();
  while (page?.type === 'page' && !sharedAncestors.has(page.id)) {
    sharedAncestors.add(page.id);
    page = parent(page);
  }
  if (!sharedAncestors.size) return null;
  const hasShare =
    [...sharedAncestors].some((id) => access.pageGrants.has(id)) ||
    (await trx
      .selectFrom('page_shares')
      .select('page_id')
      .where('viewer_id', '=', access.userId)
      .where('role', 'in', ['viewer', 'editor'])
      .where('page_id', 'in', [...sharedAncestors])
      .executeTakeFirst());
  return hasShare
    ? { node, scope: 'page' as const, canEdit: false, createChild: undefined }
    : null;
};

export const readBrowseNode = (workspace: WorkspaceContext, nodeId: string) =>
  withBrowseRead(workspace, async (trx, access) => {
    const resolved = await resolveBrowseNode(trx, access, nodeId);
    if (!resolved) return null;
    const item = await trx
      .selectFrom('nodes as n')
      .select(['n.id', 'n.type as kind', itemName.as('name')])
      .where('n.id', '=', nodeId)
      .where('n.workspace_id', '=', access.workspaceId)
      .$narrowType<{ kind: BrowseKind }>()
      .executeTakeFirstOrThrow();
    return {
      ...item,
      ...(resolved.canEdit && { canEdit: true }),
      ...(resolved.createChild && { createChild: resolved.createChild }),
    };
  });

export const createBrowseChild = async (
  workspace: WorkspaceContext,
  parentId: string,
  input: { nodeId: string; kind: BrowseChildKind; name: string }
) => {
  const inspect = () =>
    withBrowseRead(workspace, async (trx, access) => {
      const parent = await resolveBrowseNode(trx, access, parentId);
      if (parent?.createChild !== input.kind) return null;

      const rootId = parent.node.root_id;
      const previous = await trx
        .selectFrom('nodes')
        .select(['created_by', 'type', 'parent_id', 'root_id', 'attributes'])
        .where('id', '=', input.nodeId)
        .where('workspace_id', '=', workspace.id)
        .executeTakeFirst();
      if (!previous) return { status: 'available', rootId } as const;
      if (
        previous.created_by === workspace.user.id &&
        previous.type === input.kind &&
        previous.parent_id === parentId &&
        previous.root_id === rootId &&
        'name' in previous.attributes &&
        previous.attributes.name === input.name
      ) {
        return { status: 'created' } as const;
      }
      return { status: 'conflict' } as const;
    });

  const plan = await inspect();
  if (!plan) return { status: 'unavailable' } as const;
  if (plan.status !== 'available') return plan;

  const attributes: NodeAttributes =
    input.kind === 'page'
      ? { type: 'page', name: input.name, parentId }
      : {
          type: 'record',
          name: input.name,
          parentId,
          databaseId: parentId,
          fields: {},
        };
  const created = await createNode({
    nodeId: input.nodeId,
    rootId: plan.rootId,
    userId: workspace.user.id,
    workspaceId: workspace.id,
    attributes,
    authorize: async (trx) => {
      // Hold the parent stable through the insert. Recheck the current grants
      // and parent ancestry after taking the lock.
      const locked = await trx
        .selectFrom('nodes')
        .select('id')
        .where('id', '=', parentId)
        .where('workspace_id', '=', workspace.id)
        .forShare()
        .executeTakeFirst();
      if (!locked) return false;
      const access = await getBrowseAccess(workspace, trx);
      if (!access) return false;
      const current = await resolveBrowseNode(trx, access, parentId);
      return (
        current?.createChild === input.kind &&
        current.node.root_id === plan.rootId
      );
    },
  });
  if (created) return { status: 'created' } as const;

  // A concurrent retry can win the insert. Look it up under current access.
  const confirmed = await inspect();
  if (!confirmed) return { status: 'unavailable' } as const;
  return confirmed.status === 'available'
    ? ({ status: 'retry' } as const)
    : confirmed;
};

export const saveBrowseDocument = async (
  workspace: WorkspaceContext,
  documentId: string,
  operationId: string,
  expectedRevision: string | null,
  content: RichTextContent
) => {
  const requestHash = createHash('sha256')
    .update(JSON.stringify([documentId, expectedRevision, content]))
    .digest('hex');
  const findReceipt = (trx: Transaction<DatabaseSchema>) =>
    trx
      .selectFrom('browse_save_receipts')
      .select(['request_hash', 'revision'])
      .where('workspace_id', '=', workspace.id)
      .where('user_id', '=', workspace.user.id)
      .where('operation_id', '=', operationId)
      .executeTakeFirst();
  const readReceipt = () =>
    withBrowseRead(workspace, async (trx, access) => {
      const current = await resolveBrowseNode(trx, access, documentId);
      if (!current?.canEdit) return { status: 'unavailable' } as const;
      const receipt = await findReceipt(trx);
      if (!receipt) return { status: 'missing' } as const;
      return receipt.request_hash === requestHash
        ? ({ status: 'saved', revision: receipt.revision } as const)
        : ({ status: 'conflict' } as const);
    });

  const previous = await readReceipt();
  if (!previous) return { status: 'unavailable' } as const;
  if (previous.status !== 'missing') return previous;

  const revision = await updateDocument({
    documentId,
    workspaceId: workspace.id,
    userId: workspace.user.id,
    expectedRevision,
    updater: (current) => mergeSharedPageBody(documentId, current, content),
    authorize: async (trx, updateRootId) => {
      const access = await getBrowseAccess(workspace, trx);
      if (!access) return false;
      const current = await resolveBrowseNode(trx, access, documentId);
      return (
        current?.canEdit === true &&
        current.node.root_id === updateRootId &&
        !(await findReceipt(trx))
      );
    },
    recordSave: async (trx, savedRevision) => {
      await trx
        .insertInto('browse_save_receipts')
        .values({
          workspace_id: workspace.id,
          user_id: workspace.user.id,
          document_id: documentId,
          operation_id: operationId,
          request_hash: requestHash,
          revision: savedRevision,
        })
        .execute();
    },
  });
  if (revision !== null) return { status: 'saved', revision } as const;

  // Another attempt may have committed while this one was checking the revision.
  const confirmed = await readReceipt();
  if (!confirmed) return { status: 'unavailable' } as const;
  return confirmed.status === 'missing'
    ? ({ status: 'conflict' } as const)
    : confirmed;
};

export const browseChildrenQuery = (
  trx: Transaction<DatabaseSchema>,
  workspaceId: string,
  parentId: string,
  parentKind: NodeType,
  scope: 'space' | 'page',
  cursor?: string
) => {
  // Page the authoritative parent edge. A stored path can still point to the
  // previous parent after a move and can lack the new parent entirely.
  const query = trx
    .selectFrom('nodes as n')
    .select(['n.id', 'n.type as kind', itemName.as('name')])
    .where('n.workspace_id', '=', workspaceId)
    .where('n.parent_id', '=', parentId)
    .where('n.id', '>', cursor ?? '')
    .orderBy('n.id')
    .limit(pageSize + 1)
    .$narrowType<{ kind: BrowseKind }>();

  return parentKind === 'database'
    ? query
        .where('n.type', '=', 'record')
        .where(sql<boolean>`n.attributes->>'databaseId' = ${parentId}`)
    : query.where(
        'n.type',
        'in',
        scope === 'page' ? ['page', 'database'] : ownedKinds
      );
};

export const readBrowseChildren = (
  workspace: WorkspaceContext,
  nodeId: string,
  cursor?: string
) =>
  withBrowseRead(workspace, async (trx, access) => {
    const resolved = await resolveBrowseNode(trx, access, nodeId);
    if (!resolved || !containerKinds.includes(resolved.node.type)) return null;
    const rows = await browseChildrenQuery(
      trx,
      access.workspaceId,
      nodeId,
      resolved.node.type,
      resolved.scope,
      cursor
    ).execute();
    return paginate(rows);
  });

export const browseViewsQuery = (
  trx: Transaction<DatabaseSchema>,
  workspaceId: string,
  databaseId: string,
  cursor?: string
) => {
  const layout = sql<DatabaseViewLayout>`n.attributes->>'layout'`;
  return trx
    .selectFrom('nodes as n')
    .select(['n.id', itemName.as('name'), layout.as('layout')])
    .where('n.workspace_id', '=', workspaceId)
    .where('n.parent_id', '=', databaseId)
    .where('n.type', '=', 'database_view')
    .where(layout, 'in', ['table', 'board', 'calendar', 'canvas'])
    .where('n.id', '>', cursor ?? '')
    .orderBy('n.id')
    .limit(pageSize + 1);
};

export const readBrowseViews = (
  workspace: WorkspaceContext,
  databaseId: string,
  cursor?: string
) =>
  withBrowseRead(
    workspace,
    async (trx, access): Promise<BrowseViewList | null> => {
      const resolved = await resolveBrowseNode(trx, access, databaseId);
      if (resolved?.node.type !== 'database') return null;

      const rows = await browseViewsQuery(
        trx,
        access.workspaceId,
        databaseId,
        cursor
      ).execute();
      return {
        items: rows.slice(0, pageSize),
        nextCursor: rows.length > pageSize ? rows[pageSize - 1]!.id : null,
      };
    }
  );

const tableMetadataBytes = 64 * 1024;
const tableRowBytes = 16 * 1024;
const tableFieldTypes = new Set<FieldAttributes['type']>([
  'boolean',
  'date',
  'email',
  'multi_select',
  'number',
  'phone',
  'select',
  'text',
  'url',
]);

type TableRow = {
  id: string;
  name: string;
  fields: Record<string, FieldValue>;
};

type TableOrder = {
  term: RawBuilder<unknown>;
  direction: 'asc' | 'desc';
};

const tablePropertyOrder = (
  sort: DatabaseViewSortAttributes,
  field?: FieldAttributes
): TableOrder | null => {
  const value = sql`n.attributes->'fields'->${sort.fieldId}::text->'value'`;
  switch (field?.type) {
    case 'number':
      return {
        term: sql`case when jsonb_typeof(${value}) = 'number' then (${value} #>> '{}')::double precision end`,
        direction: sort.direction,
      };
    case 'boolean':
      return {
        term: sql`case when jsonb_typeof(${value}) = 'boolean' then (${value} #>> '{}')::boolean end`,
        direction: sort.direction,
      };
    default:
      return null;
  }
};

const afterTableKey = (
  orders: TableOrder[],
  values: (number | boolean | null)[],
  id: string
) =>
  orders.reduceRight<RawBuilder<boolean>>(
    (remaining, { term, direction }, index) => {
      const value = values[index];
      if (value === null) {
        return sql<boolean>`(${term} is not null or (${term} is null and ${remaining}))`;
      }
      const compare = direction === 'asc' ? sql`>` : sql`<`;
      return sql<boolean>`(${term} ${compare} ${value} or (${term} = ${value} and ${remaining}))`;
    },
    sql<boolean>`n.id > ${id}`
  );

export type BrowseViewReadFailure =
  | 'unsupported'
  | 'too-large'
  | 'view-changed'
  | null;

const readSavedView = async (
  trx: Transaction<DatabaseSchema>,
  access: BrowseAccess,
  databaseId: string,
  viewId: string
) => {
  const resolved = await resolveBrowseNode(trx, access, databaseId);
  if (resolved?.node.type !== 'database') return null;

  const metadata = trx
    .selectFrom('nodes')
    .select([
      'revision',
      sql<unknown>`case when octet_length(attributes::text) <= ${tableMetadataBytes}
      then attributes end`.as('attributes'),
    ])
    .where('workspace_id', '=', access.workspaceId);
  const viewRow = await metadata
    .where('id', '=', viewId)
    .where('parent_id', '=', databaseId)
    .where('type', '=', 'database_view')
    .executeTakeFirst();
  if (!viewRow) return null;
  const databaseRow = await metadata
    .where('id', '=', databaseId)
    .executeTakeFirstOrThrow();
  if (databaseRow.attributes === null || viewRow.attributes === null)
    return 'too-large' as const;

  const db = databaseAttributesSchema.safeParse(databaseRow.attributes);
  const view = databaseViewAttributesSchema.safeParse(viewRow.attributes);
  if (!db.success || !view.success) return 'unsupported' as const;
  return { resolved, db, view, databaseRow, viewRow };
};

const boardGroupField = (
  fields: Record<string, FieldAttributes>,
  groupBy?: string | null
) => {
  const field = groupBy ? fields[groupBy] : undefined;
  return field?.type === 'select' || field?.type === 'multi_select'
    ? field
    : null;
};

const boardColumnsPerPage = 12;

export const readBrowseBoardColumns = (
  workspace: WorkspaceContext,
  databaseId: string,
  viewId: string,
  cursor?: string
) =>
  withBrowseRead(
    workspace,
    async (
      trx,
      access
    ): Promise<BrowseBoardColumns | BrowseViewReadFailure> => {
      const saved = await readSavedView(trx, access, databaseId, viewId);
      if (saved === null || typeof saved === 'string') return saved;
      const { db, view, databaseRow, viewRow } = saved;
      if (view.data.layout !== 'board') return 'unsupported';
      const field = boardGroupField(db.data.fields, view.data.groupBy);
      if (!field) return 'unsupported';
      const version = `${databaseRow.revision}.${viewRow.revision}`;
      if (cursor && !cursor.startsWith(version + '.')) return 'view-changed';
      const offset = cursor ? Number(cursor.split('.')[2]) : 0;
      const options = Object.values(field.options ?? {});
      if (
        options.some(
          ({ id }) => !id || !browseBoardColumnIdSchema.safeParse(id).success
        ) ||
        new Set(options.map(({ id }) => id)).size !== options.length
      )
        return 'unsupported';
      const columns = options
        .sort(
          (a, b) => compareString(a.index, b.index) || compareString(a.id, b.id)
        )
        .map(({ id, name }): BrowseBoardColumns['columns'][number] => ({
          id,
          name,
        }));
      columns.push({ id: null, name: `No ${field.name}` });
      const end = offset + boardColumnsPerPage;
      if (offset >= columns.length) return 'view-changed';
      return {
        version,
        columns: columns.slice(offset, end),
        nextCursor: end < columns.length ? `${version}.${end}` : null,
      };
    }
  );

type RowsView =
  | { layout: 'table' }
  | {
      layout: 'board';
      version: string;
      column: string | null;
    };

export const readBrowseRowsPage = (
  workspace: WorkspaceContext,
  databaseId: string,
  viewId: string,
  selection: RowsView,
  cursor?: string
) =>
  withBrowseRead(
    workspace,
    async (trx, access): Promise<BrowseTablePage | BrowseViewReadFailure> => {
      const saved = await readSavedView(trx, access, databaseId, viewId);
      if (saved === null || typeof saved === 'string') return saved;
      const { resolved, db, view, databaseRow, viewRow } = saved;
      if (view.data.layout !== selection.layout) return 'unsupported';
      const rowLimit = selection.layout === 'board' ? 20 : pageSize;
      const filters = Object.values(view.data.filters ?? {});
      let columnHash: string | undefined;
      let manualOrder: readonly string[] | undefined;
      if (selection.layout === 'board') {
        if (selection.version !== `${databaseRow.revision}.${viewRow.revision}`)
          return 'view-changed';
        const field = boardGroupField(db.data.fields, view.data.groupBy);
        if (!field) return 'unsupported';
        const { column } = selection;
        if (
          column !== null &&
          !Object.values(field.options ?? {}).some(({ id }) => id === column)
        )
          return 'view-changed';
        const orderKey = boardColumnOrderKey(field.id, column);
        manualOrder = view.data.boardCardOrder?.[orderKey];
        columnHash = createHash('sha256').update(orderKey).digest('hex');
        filters.push({
          id: 'board-column',
          type: 'field',
          fieldId: field.id,
          operator: column === null ? 'is_empty' : 'is_in',
          value: column === null ? undefined : [column],
        });
      } else {
        manualOrder = view.data.manualSort
          ? view.data.manualRowOrder
          : undefined;
      }
      const [
        cursorDatabase,
        cursorView,
        databaseRevision,
        viewRevision,
        after,
        afterRevision,
        cursorColumn,
      ] = cursor?.split('.') ?? [];
      if (
        cursor &&
        (cursorDatabase !== databaseId ||
          cursorView !== viewId ||
          databaseRevision !== databaseRow.revision ||
          viewRevision !== viewRow.revision ||
          cursorColumn !== columnHash)
      )
        return 'view-changed';
      const filter = buildBrowseTableFilterPredicate(filters, db.data.fields);
      if (filter.kind === 'unsupported') return 'unsupported';
      const sorts = Object.values(view.data.sorts ?? {});
      const sort = sorts[0];
      const propertyOrder =
        sort && tablePropertyOrder(sort, db.data.fields[sort.fieldId]);
      // The projected JSON cannot preserve the priority of several sort keys
      // from the saved CRDT map. A single key keeps the same precedence.
      if (sorts.length > 1 || (sort && !propertyOrder)) return 'unsupported';

      const columns = Object.values(db.data.fields)
        .filter((field) => view.data.fields?.[field.id]?.display !== false)
        .map((field) => ({
          field,
          index: view.data.fields?.[field.id]?.index ?? field.index,
          width: view.data.fields?.[field.id]?.width ?? null,
        }))
        .sort((a, b) => compareString(a.index, b.index));
      if (
        columns.some(({ field }) => !tableFieldTypes.has(field.type)) ||
        new Set(columns.map(({ index }) => index)).size !== columns.length
      )
        return 'unsupported' as const;

      // The same scoped record query supplies the cursor anchor and each result.
      const recordQuery = browseChildrenQuery(
        trx,
        access.workspaceId,
        databaseId,
        'database',
        resolved.scope
      )
        .clearSelect()
        .clearOrderBy()
        .select(['n.id', 'n.revision']);
      const records = filter.predicate
        ? recordQuery.where(filter.predicate)
        : recordQuery;
      const rank = manualOrder?.length
        ? sql<number>`coalesce(array_position(${manualOrder}::varchar[], n.id), ${manualOrder.length + 1})`
        : null;
      const orders: TableOrder[] = [];
      if (rank) orders.push({ term: rank, direction: 'asc' });
      if (propertyOrder) orders.push(propertyOrder);
      let keysQuery = records;
      for (const { term, direction } of orders) {
        keysQuery = keysQuery.orderBy(term, (order) =>
          order[direction]().nullsFirst()
        );
      }
      if (after) {
        const anchor = await records
          .where('n.id', '=', after)
          .select(
            sql<(number | boolean | null)[]>`json_build_array(${sql.join(
              orders.map(({ term }) => term)
            )})`.as('order_keys')
          )
          .executeTakeFirst();
        if (!anchor || anchor.revision !== afterRevision) return 'view-changed';
        keysQuery = keysQuery.where(
          afterTableKey(orders, anchor.order_keys, anchor.id)
        );
      }
      const keys = await keysQuery
        .orderBy('n.id')
        .limit(rowLimit + 1)
        .execute();
      const visible = keys.slice(0, rowLimit);
      const rowIds = visible.map(({ id }) => id);
      const fieldIds = columns.map(({ field }) => field.id);
      const page =
        rowIds.length === 0
          ? []
          : await trx
              .selectFrom('nodes as n')
              .select(
                sql<TableRow | null>`(
        select case when octet_length(projected.value::text) <= ${tableRowBytes}
          then projected.value end
        from (select jsonb_build_object(
          'id', n.id,
          'name', ${itemName},
          'fields', coalesce((
            select jsonb_object_agg(f.id, n.attributes->'fields'->f.id)
            from unnest(${fieldIds}::text[]) f(id)
            where jsonb_typeof(n.attributes->'fields'->f.id) = 'object'
          ), '{}'::jsonb)
        ) as value) projected
      )`.as('row')
              )
              .where('n.workspace_id', '=', access.workspaceId)
              .where('n.id', 'in', rowIds)
              .execute();
      if (page.some(({ row }) => row === null)) return 'too-large' as const;

      const rows = new Map(
        page.flatMap(({ row }) => (row ? [[row.id, row]] : []))
      );
      const last = visible.at(-1);
      return {
        nameField: db.data.nameField?.name ?? 'Name',
        nameWidth: view.data.nameWidth ?? null,
        columns: columns.map(({ field, width }) => ({ field, width })),
        rows: rowIds.map((id) => rows.get(id)!),
        nextCursor:
          last && keys.length > rowLimit
            ? [
                databaseId,
                viewId,
                databaseRow.revision,
                viewRow.revision,
                last.id,
                last.revision,
                ...(columnHash ? [columnHash] : []),
              ].join('.')
            : null,
      };
    }
  );
