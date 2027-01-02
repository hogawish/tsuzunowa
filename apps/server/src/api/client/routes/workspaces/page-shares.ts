import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import {
  AccountStatus,
  ApiErrorCode,
  type Block,
  canSeeEmailAddresses,
  extractNodeName,
  extractNodeRole,
  FileStatus,
  fieldValueSchema,
  type FileSubtype,
  getBlockIndent,
  hasNodeRole,
  hasWorkspaceRole,
  hideContactDetails,
  type Node,
  richTextContentSchema,
  SITE_LIST_LIMIT,
  UserStatus,
  pageShareSubjectSchema,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { SelectNode } from '@colanode/server/data/schema';
import { canReadChatNode } from '@colanode/server/lib/chat-policy';
import { config } from '@colanode/server/lib/config';
import {
  allowsWorkspaceInvitations,
  directGuestUnavailable,
} from '@colanode/server/lib/creation-policy';
import { updateDocument } from '@colanode/server/lib/documents';
import { eventBus } from '@colanode/server/lib/event-bus';
import {
  allowsDownload,
  authorizeFileRead,
  readSpaceDownloads,
} from '@colanode/server/lib/file-downloads';
import { getUserGroupGrants } from '@colanode/server/lib/groups';
import { fetchNode, fetchNodeTree, mapNode } from '@colanode/server/lib/nodes';
import { transferToNotion } from '@colanode/server/lib/notion-transfer';
import { getPageTree, readPageAccess } from '@colanode/server/lib/page-access';
import {
  canReadExportNode,
  canReadExportTree,
  readPageExport,
} from '@colanode/server/lib/page-export';
import { inviteToPage } from '@colanode/server/lib/page-invitations';
import {
  readFolderScopePages,
  previewPageFolderScope,
  setPageFolderScope,
  PageShareScopeError,
} from '@colanode/server/lib/page-share-folder-scope';
import {
  canReachEverything,
  readPartialShareRoot,
  reachRefusals,
  readSpaceReaders,
  setPageReach,
} from '@colanode/server/lib/page-share-reach';
import {
  getPageAncestors,
  getSharedPageRole,
  isInSharedPageBody,
  isSharedFileBlock,
  mergeSharedPageBody,
  sharedPageBody,
} from '@colanode/server/lib/page-shares';
import {
  createPartialChild,
  savePartialPageBody,
  savePartialRecord,
} from '@colanode/server/lib/partial-share-edits';
import { findSharedRecordChoices } from '@colanode/server/lib/partial-share-references';
import { getPartialSyncScope } from '@colanode/server/lib/partial-sync';
import { readResults } from '@colanode/server/lib/record-results';
import { readAsPerson } from '@colanode/server/lib/static-site/access';
import {
  createSiteTicket,
  createTicket,
  readSiteProgress,
} from '@colanode/server/lib/static-site/download';
import {
  deleteKeptSite,
  listKeptSites,
  openKeptSite,
  readKeptSite,
  startKeptSite,
} from '@colanode/server/lib/static-site/kept';
import { SiteRefusedError } from '@colanode/server/lib/static-site/run';
import { FileDownloadNotAllowedError } from '@colanode/server/lib/storage/read-failure';
import { readStoredFile } from '@colanode/server/lib/storage/stored-files';
import { includesSuspendedMember } from '@colanode/server/lib/suspended-members';

const params = z.object({ workspaceId: z.string(), pageId: z.string() });

const partialFolderTargets = (
  nodes: { id: string; parent_id: string | null; type: string }[],
  pageId: string,
  kind: 'database' | 'folder' = 'database'
) => {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  return nodes
    .filter(({ type, parent_id }) => {
      if (type !== kind) return false;
      let parent = parent_id ? byId.get(parent_id) : undefined;
      while (parent?.type === 'folder') {
        parent = parent.parent_id ? byId.get(parent.parent_id) : undefined;
      }
      return parent?.id === pageId;
    })
    .map(({ id }) => id);
};

const getPageLocation = (
  tree: Node[],
  userId: string,
  shares: readonly { page_id: string }[] = [],
  groupRoles?: Record<string, import('@colanode/core').NodeRole>
) => {
  const space = tree.find((node) => node.type === 'space');
  const sharedIds = new Set(shares.map(({ page_id }) => page_id));
  let sharedAncestor = false;
  const ancestorNames = tree.slice(0, -1).flatMap((node, index) => {
    if (sharedIds.has(node.id)) sharedAncestor = true;
    if (
      (node.type !== 'page' && node.type !== 'folder') ||
      (!sharedAncestor &&
        !extractNodeRole(tree.slice(0, index + 1), userId, groupRoles))
    ) {
      return [];
    }
    const name = extractNodeName(node);
    return name ? [name] : [];
  });
  return {
    spaceName:
      space && extractNodeRole(space, userId, groupRoles) ? space.name : null,
    ancestorNames,
  };
};

const linkedDatabaseId = (block?: Block) =>
  block?.type === 'database' &&
  typeof block.attrs?.sourceDatabaseId === 'string'
    ? block.attrs.sourceDatabaseId
    : null;

const placeBlock = (id: string, block: Block) => {
  const indent = getBlockIndent(block.attrs);
  return {
    id,
    parentId: block.parentId,
    index: block.index,
    ...(indent && { indent }),
  };
};

const placeFile = (id: string, block: Block) => {
  const { imageAlign, imageWidth } = block.attrs ?? {};
  return {
    ...placeBlock(id, block),
    ...(typeof imageAlign === 'string' && { imageAlign }),
    ...(typeof imageWidth === 'string' && { imageWidth }),
  };
};

const readDatabase = async (
  db: SelectNode,
  userId: string,
  partialIds?: Set<string>
) => {
  const children = await database
    .selectFrom('nodes')
    .selectAll()
    .where('workspace_id', '=', db.workspace_id)
    .where('parent_id', '=', db.id)
    .where('type', 'in', ['database_view', 'record'])
    .execute();
  const nodes = children
    .filter(({ id }) => !partialIds || partialIds.has(id))
    .filter(
      ({ attributes }) =>
        attributes.type === 'database_view' ||
        (attributes.type === 'record' && attributes.databaseId === db.id)
    )
    .map(mapNode);
  const needsCovers = nodes.some(
    (node) =>
      node.type === 'database_view' &&
      node.layout === 'gallery' &&
      node.galleryCover === 'page-cover'
  );
  const covers = needsCovers
    ? nodes.flatMap((node) =>
        node.type === 'record' && node.coverFileId
          ? [{ recordId: node.id, fileId: node.coverFileId }]
          : []
      )
    : [];
  const selectedFiles: Node[] = [];
  // Only explicitly selected covers are disclosed. Ordinary attachments keep
  // the document-reference access rule and are not exposed by this snapshot.
  for (let offset = 0; offset < covers.length; offset += 500) {
    const batch = covers.slice(offset, offset + 500);
    const rows = await database
      .selectFrom('nodes')
      .selectAll()
      .where('workspace_id', '=', db.workspace_id)
      .where(
        'id',
        'in',
        batch.map(({ fileId }) => fileId)
      )
      .where('type', '=', 'file')
      .execute();
    const owners = new Map(
      batch.map(({ fileId, recordId }) => [fileId, recordId])
    );
    for (const row of rows) {
      const file = mapNode(row);
      if (
        (!partialIds || partialIds.has(file.id)) &&
        file.type === 'file' &&
        file.subtype === 'image' &&
        file.status === FileStatus.Ready &&
        file.rootId === db.root_id &&
        file.parentId === owners.get(file.id)
      )
        selectedFiles.push(file);
    }
  }
  const node = mapNode(db);
  const items = [...nodes, ...selectedFiles];
  if (partialIds || node.type !== 'database')
    return {
      database: node,
      nodes: items,
      recordRevisions: Object.fromEntries(
        children
          .filter(({ id, type }) => type === 'record' && partialIds?.has(id))
          .map(({ id, revision }) => [id, revision])
      ),
    };
  const { fields, results } = await readResults(
    database,
    node,
    nodes.filter((child) => child.type === 'record'),
    (id) => canReadExportNode(db.workspace_id, userId, id)
  );
  return { database: { ...node, fields }, nodes: items, rollups: results };
};

export const pageSharesRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.get(
    '/space-references/:spaceId',
    {
      schema: {
        params: z.object({ workspaceId: z.string(), spaceId: z.string() }),
      },
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const { id: workspaceId, user } = request.workspace;
      const row = await fetchNode(request.params.spaceId);
      const space = row?.workspace_id === workspaceId ? mapNode(row) : null;
      if (
        space?.type !== 'space' ||
        !extractNodeRole(space, user.id, user.groupRoles)
      ) {
        return reply.code(404).send({
          code: ApiErrorCode.NotFound,
          message: 'Space is unavailable.',
        });
      }
      const pages = [];
      for (const pageId of Object.keys(space.pageReferences ?? {})) {
        const tree = await getPageTree(workspaceId, pageId);
        const page = tree.at(-1);
        if (
          page?.type === 'page' &&
          (extractNodeRole(tree, user.id, user.groupRoles) ||
            (await getSharedPageRole(tree, user.id)))
        ) {
          pages.push({ id: page.id, name: page.name });
        }
      }
      return { pages };
    }
  );

  instance.get('/mine', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const { id: workspaceId, user } = request.workspace;
    const grants = await database
      .selectFrom('page_shares')
      .innerJoin('nodes', 'nodes.id', 'page_shares.page_id')
      .select(['nodes.id', 'nodes.attributes'])
      .where('page_shares.viewer_id', '=', user.id)
      .where('nodes.workspace_id', '=', workspaceId)
      .where('nodes.type', '=', 'page')
      .execute();

    const groupGrants = await getUserGroupGrants(workspaceId, user.id);
    for (const grant of groupGrants) {
      if (
        grant.type !== 'page' ||
        grants.some((row) => row.id === grant.target_id)
      )
        continue;
      const row = await database
        .selectFrom('nodes')
        .select(['id', 'attributes'])
        .where('id', '=', grant.target_id)
        .where('workspace_id', '=', workspaceId)
        .executeTakeFirst();
      if (row) grants.push(row);
    }
    const sharedIds = new Set(grants.map(({ id }) => id));
    const pages = [];
    for (const { id, attributes } of grants) {
      if (attributes.type !== 'page') continue;
      const ancestors = getPageAncestors(await getPageTree(workspaceId, id));
      if (
        !ancestors.length ||
        ancestors.slice(1).some((ancestor) => sharedIds.has(ancestor))
      ) {
        continue;
      }
      pages.push({
        id,
        name: attributes.name,
        ...(config.partialPageSync && { partialSync: true as const }),
      });
    }
    pages.sort(
      (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)
    );
    return { pages };
  });

  instance.get(
    '/by-user/:viewerId',
    {
      schema: {
        params: z.object({ workspaceId: z.string(), viewerId: z.string() }),
      },
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const { id: workspaceId, user } = request.workspace;
      if (!hasWorkspaceRole(user.role, 'admin')) {
        return reply.code(404).send({
          code: ApiErrorCode.NotFound,
          message: 'Page sharing is unavailable.',
        });
      }
      const grants = await database
        .selectFrom('page_shares')
        .innerJoin('nodes', 'nodes.id', 'page_shares.page_id')
        .innerJoin('users', 'users.id', 'page_shares.viewer_id')
        .select(['nodes.id', 'page_shares.role'])
        .where('users.id', '=', request.params.viewerId)
        .where('users.workspace_id', '=', workspaceId)
        .where('nodes.workspace_id', '=', workspaceId)
        .where('nodes.type', '=', 'page')
        .execute();

      const pages = [];
      for (const grant of grants) {
        const tree = await getPageTree(workspaceId, grant.id);
        const page = tree.at(-1);
        if (
          page?.type !== 'page' ||
          extractNodeRole(tree, user.id, user.groupRoles) !== 'admin'
        ) {
          continue;
        }
        pages.push({
          id: page.id,
          name: page.name,
          role: grant.role,
          location: getPageLocation(tree, user.id, [], user.groupRoles),
        });
      }
      pages.sort(
        (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)
      );
      return { pages };
    }
  );

  instance.get('/:pageId', { schema: { params } }, async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const { pageId } = request.params;
    const { id: workspaceId, user } = request.workspace;
    const tree = await getPageTree(workspaceId, pageId);
    const page = tree.at(-1);
    const { role, directShares, folderShares, shareRole } =
      await readPageAccess(tree, user.id, user.groupRoles);
    const shares = [...directShares, ...folderShares];
    const unavailable = () =>
      reply
        .code(404)
        .send({ code: ApiErrorCode.NotFound, message: 'Page is unavailable.' });
    if (page?.type !== 'page') return unavailable();
    const scope = role
      ? null
      : await getPartialSyncScope(request.workspace, page.rootId);
    const partial = scope?.nodes.some(({ id }) => id === pageId) ? scope : null;
    const partialIds = partial && new Set(partial.nodes.map(({ id }) => id));
    const folderOnly =
      !partial && !role && !directShares.length && folderShares.length > 0;
    if (!role && !shareRole && !partial) return unavailable();

    const [document, children] = await Promise.all([
      database
        .selectFrom('documents')
        .select(['content', 'revision'])
        .where('id', '=', pageId)
        .where('workspace_id', '=', workspaceId)
        .executeTakeFirst(),
      database
        .selectFrom('nodes')
        .select(['id', 'attributes', 'created_by'])
        .where('workspace_id', '=', workspaceId)
        .where('parent_id', '=', pageId)
        .where('root_id', '=', page.rootId)
        .where(
          'type',
          'in',
          folderOnly ? ['page', 'file'] : ['page', 'file', 'database']
        )
        .orderBy('created_at', 'asc')
        .execute(),
    ]);

    const pages: { id: string; name: string; avatar?: string }[] = [];
    const databases: typeof pages = [];
    const files: {
      id: string;
      name: string;
      mimeType: string;
      subtype: FileSubtype;
      canDownload: boolean;
    }[] = [];
    const downloads = await readSpaceDownloads(page.rootId);
    const mayDownload = [role, shareRole].some((held) =>
      allowsDownload(downloads, held)
    );
    const folderPaths: Record<string, { id: string; name: string }[]> = {};
    const content = richTextContentSchema.safeParse(document?.content);
    for (const { id, attributes, created_by } of children) {
      if (partialIds && !partialIds.has(id)) continue;
      if (attributes.type === 'page') {
        const { name, avatar } = attributes;
        pages.push({ id, name, ...(avatar ? { avatar } : {}) });
      }
      if (attributes.type === 'database') {
        const { name, avatar } = attributes;
        databases.push({ id, name, ...(avatar ? { avatar } : {}) });
      }
      if (
        attributes.type === 'file' &&
        attributes.status === FileStatus.Ready &&
        content.data &&
        isSharedFileBlock(content.data, pageId, id)
      ) {
        const { name, mimeType, subtype } = attributes;
        const canDownload = mayDownload || created_by === user.id;
        files.push({ id, name, mimeType, subtype, canDownload });
      }
    }
    if (partial || shares.some((share) => share.include_folder_descendants)) {
      const scope = await readFolderScopePages(
        workspaceId,
        pageId,
        tree[0]!.id,
        database,
        true
      );
      for (const child of scope.pages) {
        if (
          !child.path.length ||
          child.path.some((node) => node.type !== 'folder') ||
          (partialIds &&
            (!partialIds.has(child.id) ||
              child.path.some(({ id }) => !partialIds.has(id))))
        )
          continue;
        pages.push({ id: child.id, name: child.name });
        folderPaths[child.id] = child.path.map(({ id, name }) => ({
          id,
          name,
        }));
      }
    }
    if (partial) {
      const listed = new Set(databases.map(({ id }) => id));
      const ids = partialFolderTargets(partial.nodes, pageId).filter(
        (id) => !listed.has(id)
      );
      if (ids.length) {
        const additional = await database
          .selectFrom('nodes')
          .select(['id', 'attributes'])
          .where('workspace_id', '=', workspaceId)
          .where('root_id', '=', page.rootId)
          .where('id', 'in', ids)
          .where('type', '=', 'database')
          .orderBy('id')
          .execute();
        for (const { id, attributes } of additional) {
          if (attributes.type !== 'database') continue;
          const { name, avatar } = attributes;
          databases.push({ id, name, ...(avatar ? { avatar } : {}) });
        }
      }
    }
    const body = content.data ? sharedPageBody(content.data) : null;
    const pagePlacements = pages.flatMap(({ id }) => {
      const block = content.data?.blocks[id];
      if (
        !body ||
        block?.type !== 'page' ||
        block.id !== id ||
        !isInSharedPageBody(pageId, block.parentId, body)
      )
        return [];
      return [placeBlock(id, block)];
    });
    const databasePlacements = databases.flatMap(({ id }) => {
      const block = content.data?.blocks[id];
      if (
        !body ||
        block?.type !== 'database' ||
        block.id !== id ||
        linkedDatabaseId(block) ||
        !isInSharedPageBody(pageId, block.parentId, body)
      )
        return [];
      return [
        {
          ...placeBlock(id, block),
          inline: block.attrs?.inline === true,
        },
      ];
    });
    const filePlacements = files.flatMap(({ id }) => {
      const block = content.data?.blocks[id];
      return block ? [placeFile(id, block)] : [];
    });
    const linkedDatabasePlacements =
      !folderOnly && body && content.data
        ? Object.entries(content.data.blocks).flatMap(([id, block]) =>
            id === block.id &&
            linkedDatabaseId(block) &&
            isInSharedPageBody(pageId, block.parentId, body)
              ? [placeBlock(id, block)]
              : []
          )
        : [];
    const partialEditor =
      partial &&
      hasNodeRole(
        extractNodeRole(tree, user.id, partial.roles) ?? 'viewer',
        'editor'
      );
    const folderIds =
      partialEditor && partial
        ? partialFolderTargets(partial.nodes, pageId, 'folder')
        : [];
    const createFolders = folderIds.length
      ? (
          await database
            .selectFrom('nodes')
            .select(['id', 'attributes'])
            .where('workspace_id', '=', workspaceId)
            .where('root_id', '=', page.rootId)
            .where('id', 'in', folderIds)
            .where('type', '=', 'folder')
            .orderBy('id')
            .execute()
        ).flatMap(({ id, attributes }) =>
          attributes.type === 'folder' ? [{ id, name: attributes.name }] : []
        )
      : [];
    const response = {
      name: page.name,
      ...(partial && { partialSync: true as const }),
      ...(partialEditor && { editRootId: page.rootId, createFolders }),
      location: partialIds
        ? {
            spaceName: null,
            ancestorNames: tree
              .slice(0, -1)
              .flatMap((node) =>
                partialIds.has(node.id) &&
                (node.type === 'page' || node.type === 'folder')
                  ? [node.name]
                  : []
              ),
          }
        : getPageLocation(tree, user.id, shares, user.groupRoles),
      groupSources: (await getUserGroupGrants(workspaceId, user.id))
        .filter(
          (grant) =>
            (grant.type === 'space' && tree[0]?.id === grant.target_id) ||
            (grant.type === 'page' &&
              (getPageAncestors(tree).includes(grant.target_id) ||
                folderShares.some(
                  (share) =>
                    'groupId' in share &&
                    share.groupId === grant.group_id &&
                    share.page_id === grant.target_id
                )))
        )
        .map((grant) => ({
          groupId: grant.group_id,
          name: grant.name,
          role:
            grant.type === 'page' &&
            !getPageAncestors(tree).includes(grant.target_id)
              ? 'viewer'
              : grant.role,
        })),
      content: body,
      revision: document?.revision ?? null,
      canEdit:
        !page.locked &&
        (Boolean(partialEditor) ||
          shareRole === 'editor' ||
          Boolean(role && hasNodeRole(role, 'editor'))),
      ...(page.locked && { locked: true }),
      pages,
      folderPaths,
      pagePlacements,
      databases,
      databasePlacements,
      linkedDatabasePlacements,
      filePlacements,
      files,
    };
    if (
      partial &&
      (await getPartialSyncScope(request.workspace, page.rootId))
        ?.generation !== partial.generation
    ) {
      return unavailable();
    }
    return response;
  });

  instance.post(
    '/:pageId/notion',
    {
      schema: {
        params,
        body: z.object({
          token: z.string().min(10).max(512),
          parent: z.string().min(1).max(2048),
        }),
      },
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      // Authorize the root before any outbound request. Descendants are checked
      // independently by readPageExport, never supplied by the browser.
      const root = await readPageExport(
        request.workspace.id,
        request.workspace.user.id,
        request.params.pageId,
        0
      );
      if (!root)
        return reply.code(404).send({
          code: ApiErrorCode.NotFound,
          message: 'Export content is unavailable.',
        });
      try {
        return await transferToNotion({
          token: request.body.token,
          parent: request.body.parent,
          rootId: root.id,
          read: (id, offset) =>
            readPageExport(
              request.workspace.id,
              request.workspace.user.id,
              id,
              offset
            ),
          image: async (file) => {
            const tree = await fetchNodeTree(file.id);
            const node = tree.at(-1);
            if (
              node?.id !== file.id ||
              node.workspace_id !== request.workspace.id ||
              !node.parent_id
            )
              throw new Error('A body attachment is unavailable.');
            const parent = await readPageExport(
              request.workspace.id,
              request.workspace.user.id,
              node.parent_id,
              0
            );
            if (!parent?.files.some((entry) => entry.id === file.id))
              throw new Error('A body attachment is unavailable.');
            const upload = await database
              .selectFrom('uploads')
              .selectAll()
              .where('file_id', '=', file.id)
              .executeTakeFirst();
            if (!upload?.uploaded_at)
              throw new Error('A body attachment is not ready.');
            const access = await authorizeFileRead(
              {
                tree: tree.map(mapNode),
                upload,
                reader: request.workspace.user,
              },
              'notion'
            ).catch((error) => {
              if (error instanceof FileDownloadNotAllowedError) return null;
              throw error;
            });
            if (!access) return null;
            const { stream, contentType } = await readStoredFile(
              upload,
              access
            );
            const chunks: Buffer[] = [];
            let size = 0;
            try {
              for await (const chunk of stream) {
                const bytes = Buffer.isBuffer(chunk)
                  ? chunk
                  : Buffer.from(chunk);
                size += bytes.length;
                if (size > 256 * 1024 * 1024)
                  throw new Error(
                    'A body attachment exceeds the current 256 MB transfer limit.'
                  );
                chunks.push(bytes);
              }
            } finally {
              stream.destroy();
            }
            const bytes = Buffer.concat(chunks);
            const mime = bytes
              .subarray(0, 8)
              .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
              ? 'image/png'
              : bytes[0] === 255 && bytes[1] === 216
                ? 'image/jpeg'
                : bytes.subarray(0, 3).toString() === 'GIF'
                  ? 'image/gif'
                  : bytes.subarray(8, 12).toString() === 'WEBP'
                    ? 'image/webp'
                    : contentType?.startsWith('image/')
                      ? contentType
                      : file.mimeType;
            return new Blob([new Uint8Array(bytes)], {
              type: mime || 'application/octet-stream',
            });
          },
        });
      } catch {
        return reply.code(400).send({
          code: ApiErrorCode.BadRequest,
          message:
            'Could not prepare the Notion transfer. Check the destination page ID, source access and export size.',
        });
      }
    }
  );

  instance.get(
    '/:pageId/export',
    {
      schema: {
        params,
        querystring: z.object({
          offset: z.coerce
            .number()
            .int()
            .min(0)
            .max(Number.MAX_SAFE_INTEGER)
            .default(0),
        }),
      },
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const result = await readPageExport(
        request.workspace.id,
        request.workspace.user.id,
        request.params.pageId,
        request.query.offset
      );
      if (!result)
        return reply.code(404).send({
          code: ApiErrorCode.NotFound,
          message: 'Export content is unavailable.',
        });
      return result;
    }
  );

  instance.post(
    '/:pageId/static-site',
    {
      bodyLimit: SITE_LIST_LIMIT,
      schema: {
        params,
        body: z.object({
          everything: z.boolean().default(false),
          maxFileSize: z.number().int().min(0).nullable().default(null),
          /** Writes it on the server, to be downloaded later. */
          keep: z.boolean().default(false),
          /** The list of an earlier export, to get only what changed. */
          previous: z.unknown().optional(),
        }),
      },
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const { id: workspaceId, user } = request.workspace;
      const { pageId } = request.params;
      // Refused here already, where the person can still be told why.
      const rows = (await canReadChatNode(workspaceId, pageId))
        ? await fetchNodeTree(pageId)
        : [];
      if (
        rows.at(-1)?.id !== pageId ||
        rows.some((row) => row.workspace_id !== workspaceId) ||
        !(await canReadExportTree(rows.map(mapNode), user.id))
      )
        return reply.code(404).send({
          code: ApiErrorCode.NotFound,
          message: 'Export content is unavailable.',
        });
      const { keep, previous, ...options } = request.body;
      const input = {
        workspaceId,
        userId: user.id,
        rootId: pageId,
        options,
      };
      if (!keep) return createSiteTicket(input);
      try {
        const reader = await readAsPerson(workspaceId, user.id);
        return { id: await startKeptSite({ ...input, previous }, reader) };
      } catch (error) {
        if (!(error instanceof SiteRefusedError)) throw error;
        return reply.code(error.reason === 'room' ? 507 : 409).send({
          code: ApiErrorCode.BadRequest,
          message: error.message,
        });
      }
    }
  );

  instance.get(
    '/:pageId/static-site',
    { schema: { params } },
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const { id: workspaceId, user } = request.workspace;
      return {
        exports: await listKeptSites(
          { workspaceId, userId: user.id },
          request.params.pageId
        ),
      };
    }
  );

  instance.post(
    '/:pageId/static-site/:exportId/ticket',
    { schema: { params: params.extend({ exportId: z.string().max(100) }) } },
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const { pageId, exportId } = request.params;
      const owner = {
        workspaceId: request.workspace.id,
        userId: request.workspace.user.id,
      };
      const site = await readKeptSite(exportId, owner);
      if (!site?.progress.archive)
        return reply.code(404).send({
          code: ApiErrorCode.NotFound,
          message: 'This export is not here any more. Please export again.',
        });
      // The ticket is checked in full when it is used. Here the person can
      // still be told that access has changed.
      const opened = await openKeptSite(
        exportId,
        owner,
        await readAsPerson(owner.workspaceId, owner.userId)
      );
      if (!opened || opened === 'changed')
        return reply.code(403).send({
          code: ApiErrorCode.NotFound,
          message:
            'You may not open everything in this export any more. Please export again.',
        });
      await opened.close();
      return {
        ticket: await createTicket({
          ...owner,
          id: exportId,
          rootId: pageId,
          options: { everything: false, maxFileSize: null },
          isKept: true,
        }),
      };
    }
  );

  instance.delete(
    '/:pageId/static-site/:exportId',
    { schema: { params: params.extend({ exportId: z.string().max(100) }) } },
    async (request, reply) => {
      const { id: workspaceId, user } = request.workspace;
      const deleted = await deleteKeptSite(request.params.exportId, {
        workspaceId,
        userId: user.id,
      });
      return deleted
        ? { success: true }
        : reply.code(404).send({
            code: ApiErrorCode.NotFound,
            message: 'This export is not here any more.',
          });
    }
  );

  instance.get(
    '/:pageId/static-site/:exportId',
    { schema: { params: params.extend({ exportId: z.string().max(100) }) } },
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const progress = await readSiteProgress(
        request.params.exportId,
        request.workspace.id,
        request.workspace.user.id
      );
      if (!progress)
        return reply.code(404).send({
          code: ApiErrorCode.NotFound,
          message: 'This export is not known any more.',
        });
      return progress;
    }
  );

  instance.get(
    '/:pageId/databases/:databaseId',
    { schema: { params: params.extend({ databaseId: z.string() }) } },
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const { pageId, databaseId } = request.params;
      const { id: workspaceId, user } = request.workspace;
      const tree = await getPageTree(workspaceId, pageId);
      const role = extractNodeRole(tree, user.id, user.groupRoles);
      const shareRole = await getSharedPageRole(tree, user.id);
      const unavailable = () =>
        reply.code(404).send({
          code: ApiErrorCode.NotFound,
          message: 'Database is unavailable.',
        });
      const page = tree.at(-1);
      const scope =
        !role && page?.type === 'page'
          ? await getPartialSyncScope(request.workspace, page.rootId)
          : null;
      const partial = scope?.nodes.some(({ id }) => id === pageId)
        ? scope
        : null;
      const ids = partial
        ? new Set(partial.nodes.map(({ id }) => id))
        : undefined;
      if (
        (!role && !shareRole && !partial) ||
        (partial &&
          !partialFolderTargets(partial.nodes, pageId).includes(databaseId))
      )
        return unavailable();

      const ownedNodes = database
        .selectFrom('nodes')
        .selectAll()
        .where('workspace_id', '=', workspaceId);
      const db = await ownedNodes
        .where('id', '=', databaseId)
        .$if(!partial, (query) => query.where('parent_id', '=', pageId))
        .where('type', '=', 'database')
        .executeTakeFirst();
      if (!db || db.attributes.type !== 'database') return unavailable();

      const snapshot = await readDatabase(db, user.id, ids);
      const dbPath = partial
        ? (await fetchNodeTree(databaseId)).map(mapNode)
        : [];
      const partialEditor =
        partial &&
        hasNodeRole(
          extractNodeRole(dbPath, user.id, partial.roles) ?? 'viewer',
          'editor'
        );
      if (
        partial &&
        page &&
        (await getPartialSyncScope(request.workspace, page.rootId))
          ?.generation !== partial.generation
      ) {
        return unavailable();
      }
      return partial
        ? {
            ...snapshot,
            partialSync: true as const,
            ...(partialEditor && { editRootId: db.root_id }),
          }
        : snapshot;
    }
  );

  instance.get(
    '/:pageId/linked-databases/:blockId',
    { schema: { params: params.extend({ blockId: z.string() }) } },
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const { pageId, blockId } = request.params;
      const { id: workspaceId, user } = request.workspace;
      const unavailable = () =>
        reply.code(404).send({
          code: ApiErrorCode.NotFound,
          message: 'Database is unavailable.',
        });
      const destination = await getPageTree(workspaceId, pageId);
      if (
        !extractNodeRole(destination, user.id, user.groupRoles) &&
        !(await getSharedPageRole(destination, user.id))
      ) {
        return unavailable();
      }
      const document = await database
        .selectFrom('documents')
        .select('content')
        .where('id', '=', pageId)
        .where('workspace_id', '=', workspaceId)
        .executeTakeFirst();
      const { data: content } = richTextContentSchema.safeParse(
        document?.content
      );
      const block = content?.blocks[blockId];
      const sourceId = linkedDatabaseId(block);
      if (
        !sourceId ||
        !content ||
        !block ||
        block.id !== blockId ||
        !isInSharedPageBody(pageId, block.parentId, content)
      ) {
        return unavailable();
      }

      const source = (await canReadChatNode(workspaceId, sourceId))
        ? await fetchNodeTree(sourceId)
        : [];
      const db = source.at(-1);
      if (
        db?.id !== sourceId ||
        db.workspace_id !== workspaceId ||
        db.type !== 'database'
      )
        return unavailable();
      const nodes = source.map(mapNode);
      const canReadSource =
        extractNodeRole(nodes, user.id, user.groupRoles) ||
        (nodes.at(-2)?.type === 'page' &&
          (await getSharedPageRole(nodes.slice(0, -1), user.id)));
      if (!canReadSource) return unavailable();

      const initialViewId = block.attrs?.sourceViewId;
      return {
        ...(await readDatabase(db, user.id)),
        ...(typeof initialViewId === 'string' && { initialViewId }),
      };
    }
  );

  instance.get(
    '/:pageId/viewers',
    { schema: { params } },
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const { pageId } = request.params;
      const { id: workspaceId, user } = request.workspace;
      const tree = await getPageTree(workspaceId, pageId);
      const role = extractNodeRole(tree, user.id, user.groupRoles);
      if (!role || !hasNodeRole(role, 'admin')) {
        return reply.code(404).send({
          code: ApiErrorCode.NotFound,
          message: 'Page sharing is unavailable.',
        });
      }
      const showEmailAddresses = canSeeEmailAddresses(user.role);
      const viewers = await database
        .selectFrom('page_shares')
        .innerJoin('users', 'users.id', 'page_shares.viewer_id')
        .select([
          'users.id',
          'users.name',
          'users.email',
          'page_shares.role',
          'page_shares.include_folder_descendants as includeFolderDescendants',
          'page_shares.include_everything as includeEverything',
          'page_shares.partial_sync_root_id as partialSyncRootId',
        ])
        .where('page_shares.page_id', '=', pageId)
        .where('users.workspace_id', '=', workspaceId)
        .orderBy('users.name')
        .execute();
      const readers = await readSpaceReaders(workspaceId, pageId);
      const listed = viewers.map(({ partialSyncRootId, ...viewer }) => ({
        ...viewer,
        /** Only for them can a share reach everything below the page. */
        seesSpace: readers.has(viewer.id),
        ...(config.partialPageSync && {
          partialSync:
            partialSyncRootId !== null && partialSyncRootId === tree[0]?.id,
        }),
      }));
      const invitations = await database
        .selectFrom('page_invitations')
        .select(['email', 'role'])
        .where('page_id', '=', pageId)
        // Only the address identifies a pending invitation. Somebody who may
        // not see addresses still manages those they typed themselves.
        .$if(!showEmailAddresses, (query) =>
          query.where('inviter_id', '=', user.id)
        )
        .where('expires_at', '>', new Date())
        .orderBy('email')
        .execute();
      return {
        viewers: showEmailAddresses
          ? listed
          : listed.map((viewer) =>
              viewer.id === user.id ? viewer : hideContactDetails(viewer)
            ),
        invitations,
      };
    }
  );

  instance.put(
    '/:pageId/viewers',
    {
      schema: {
        params,
        body: z
          .object({
            viewerId: z.string(),
            enabled: z.boolean(),
            role: z.enum(['viewer', 'editor']).optional(),
            includeFolderDescendants: z.boolean().optional(),
            /**
             * Together with a role, or for somebody new, it applies as far as
             * it can. Alone it changes a share, or tells why it cannot.
             */
            includeEverything: z.boolean().optional(),
            confirmPartialSync: z.enum(['viewer', 'editor']).optional(),
            previewToken: z.string().min(1).max(256).optional(),
          })
          .refine(
            (input) =>
              input.includeFolderDescendants === undefined ||
              (input.enabled &&
                input.role === undefined &&
                input.includeEverything === undefined),
            'Change the role or the folder scope separately.'
          ),
      },
    },
    async (request, reply) => {
      const { pageId } = request.params;
      const { viewerId, enabled, role: pageRole } = request.body;
      const { includeEverything } = request.body;
      const { id: workspaceId, user } = request.workspace;
      const confirmedRole = request.body.confirmPartialSync;
      if (confirmedRole !== undefined) {
        const applied =
          config.partialPageSync &&
          enabled &&
          includeEverything === true &&
          request.body.includeFolderDescendants === undefined &&
          pageRole === undefined &&
          (await database.transaction().execute(async (trx) => {
            const rootId = await readPartialShareRoot(
              trx,
              workspaceId,
              request.account,
              pageId
            );
            if (!rootId) return false;
            const recipient = await trx
              .selectFrom('users')
              .innerJoin('accounts', 'accounts.id', 'users.account_id')
              .select('users.id')
              .where('users.id', '=', viewerId)
              .where('users.workspace_id', '=', workspaceId)
              .where('users.role', '!=', 'none')
              .where('users.status', '=', UserStatus.Active)
              .where('accounts.status', '=', AccountStatus.Active)
              .executeTakeFirst();
            if (!recipient) return false;
            const changed = await trx
              .updateTable('page_shares')
              .set({ partial_sync_root_id: rootId })
              .where('page_id', '=', pageId)
              .where('viewer_id', '=', viewerId)
              .where('role', '=', confirmedRole)
              .returning('page_id')
              .executeTakeFirst();
            return !!changed;
          }));
        if (!applied)
          return reply.code(404).send({
            code: ApiErrorCode.NotFound,
            message:
              'Page sharing is unavailable or the recipient’s role has changed.',
          });
        eventBus.publish({ type: 'workspace.updated', workspaceId });
        return {};
      }
      if (request.body.includeFolderDescendants !== undefined) {
        try {
          await setPageFolderScope(
            workspaceId,
            user.id,
            pageId,
            { kind: 'viewer', viewerId },
            request.body.includeFolderDescendants,
            request.body.previewToken
          );
        } catch (error) {
          if (!(error instanceof PageShareScopeError)) throw error;
          return reply.code(error.statusCode).send({
            code:
              error.statusCode === 404
                ? ApiErrorCode.NotFound
                : ApiErrorCode.ValidationError,
            message: error.message,
          });
        }
        eventBus.publish({ type: 'workspace.updated', workspaceId });
        return {};
      }
      const role = extractNodeRole(
        await getPageTree(workspaceId, pageId),
        user.id,
        user.groupRoles
      );
      if (!role || !hasNodeRole(role, 'admin')) {
        return reply.code(404).send({
          code: ApiErrorCode.NotFound,
          message: 'Page sharing is unavailable.',
        });
      }

      if (enabled) {
        const viewer = await database
          .selectFrom('users')
          .select('id')
          .where('id', '=', viewerId)
          .where('workspace_id', '=', workspaceId)
          .where('status', '=', UserStatus.Active)
          .where('role', '!=', 'none')
          .executeTakeFirst();
        if (!viewer) {
          return reply.code(404).send({
            code: ApiErrorCode.NotFound,
            message: 'Choose an active workspace member.',
          });
        }
        const outcome = await database.transaction().execute(async (trx) => {
          if (
            pageRole !== 'viewer' &&
            (await includesSuspendedMember(trx, [viewer.id]))
          )
            return 'unavailable' as const;
          if (pageRole) {
            const updated = await trx
              .updateTable('page_shares')
              .set({ role: pageRole })
              .where('page_id', '=', pageId)
              .where('viewer_id', '=', viewer.id)
              .returning('viewer_id')
              .executeTakeFirst();
            return updated ? null : ('not-shared' as const);
          }
          const subject = { kind: 'viewer', viewerId: viewer.id } as const;
          const added = await trx
            .insertInto('page_shares')
            .values({
              page_id: pageId,
              viewer_id: viewer.id,
              include_everything:
                includeEverything === true &&
                (await canReachEverything(workspaceId, pageId, subject, trx)),
            })
            .onConflict((conflict) =>
              conflict.columns(['page_id', 'viewer_id']).doNothing()
            )
            .returning('viewer_id')
            .executeTakeFirst();
          if (added || includeEverything === undefined) return null;
          const reach = await setPageReach(
            trx,
            workspaceId,
            pageId,
            subject,
            includeEverything
          );
          return reach === 'done' ? null : reach;
        });
        if (outcome === 'cannot-see-space')
          return reply.code(409).send({
            code: ApiErrorCode.ValidationError,
            message: reachRefusals[outcome],
          });
        if (outcome) {
          return reply.code(404).send({
            code: ApiErrorCode.NotFound,
            message:
              outcome === 'unavailable'
                ? 'Choose an active workspace member.'
                : 'This direct page share no longer exists.',
          });
        }
      } else {
        await database
          .transaction()
          .execute((trx) =>
            trx
              .deleteFrom('page_shares')
              .where('page_id', '=', pageId)
              .where('viewer_id', '=', viewerId)
              .execute()
          );
      }
      eventBus.publish({ type: 'workspace.updated', workspaceId });
      return {};
    }
  );

  instance.post(
    '/:pageId/folder-descendants/preview',
    {
      schema: {
        params,
        body: z.object({ subject: pageShareSubjectSchema }).strict(),
      },
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      try {
        return await previewPageFolderScope(
          request.workspace.id,
          request.workspace.user.id,
          request.params.pageId,
          request.body.subject
        );
      } catch (error) {
        if (!(error instanceof PageShareScopeError)) throw error;
        return reply
          .code(error.statusCode)
          .send({ code: ApiErrorCode.NotFound, message: error.message });
      }
    }
  );

  instance.post(
    '/:pageId/invitations',
    {
      schema: {
        params,
        body: z.object({
          email: z.string().trim().max(256).pipe(z.email()),
          role: z.enum(['viewer', 'editor']),
          direct: z.boolean().optional(),
          /** For a new share, as far as it can. */
          includeEverything: z.boolean().optional(),
        }),
      },
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const { id: workspaceId, user } = request.workspace;
      const { pageId } = request.params;
      const role = extractNodeRole(
        await getPageTree(workspaceId, pageId),
        user.id,
        user.groupRoles
      );
      if (role !== 'admin')
        return reply.code(404).send({
          code: ApiErrorCode.NotFound,
          message: 'Page sharing is unavailable.',
        });

      const result = await inviteToPage({
        pageId,
        workspaceId,
        inviterId: user.id,
        canInviteNewMember:
          hasWorkspaceRole(user.role, 'admin') &&
          allowsWorkspaceInvitations(request.workspace.kind),
        ...request.body,
      });
      if (!result)
        return reply.code(403).send({
          code: ApiErrorCode.UserInviteNoAccess,
          message: request.body.direct
            ? directGuestUnavailable
            : 'An active member is required. Workspace administrators can invite new guests.',
        });
      if (result.type === 'shared')
        eventBus.publish({ type: 'workspace.updated', workspaceId });
      return result;
    }
  );

  instance.delete(
    '/:pageId/invitations',
    {
      schema: { params, body: z.object({ email: z.email() }) },
    },
    async (request, reply) => {
      const { id: workspaceId, user } = request.workspace;
      const { pageId } = request.params;
      const role = extractNodeRole(
        await getPageTree(workspaceId, pageId),
        user.id,
        user.groupRoles
      );
      if (role !== 'admin')
        return reply.code(404).send({
          code: ApiErrorCode.NotFound,
          message: 'Page sharing is unavailable.',
        });
      await database
        .transaction()
        .execute((trx) =>
          trx
            .deleteFrom('page_invitations')
            .where('page_id', '=', pageId)
            .where('email', '=', request.body.email.toLowerCase())
            .execute()
        );
      return {};
    }
  );

  instance.put(
    '/:pageId',
    {
      schema: {
        params,
        body: z.object({
          revision: z.string().nullable(),
          content: richTextContentSchema,
          rootId: z.string().min(1).max(30).optional(),
          databaseId: z.string().min(1).max(30).optional(),
        }),
      },
    },
    async (request, reply) => {
      const { id: workspaceId, user } = request.workspace;
      const { pageId } = request.params;
      if (request.body.rootId) {
        const saved = await savePartialPageBody(
          {
            workspaceId,
            account: request.account,
            rootId: request.body.rootId,
            nodeId: pageId,
          },
          request.body.revision,
          request.body.content,
          request.body.databaseId
        );
        if (saved === 'denied')
          return reply.code(403).send({
            code: ApiErrorCode.Forbidden,
            message: 'You cannot edit this page.',
          });
        if (saved === 'conflict')
          return reply.code(409).send({
            code: ApiErrorCode.BadRequest,
            message: 'The page changed. Copy your changes and reload.',
          });
        return {
          revision: saved.revision,
          ...(saved.locked && { locked: true }),
        };
      }
      const tree = await getPageTree(workspaceId, pageId);
      const role = extractNodeRole(tree, user.id, user.groupRoles);
      const shareRole = await getSharedPageRole(tree, user.id);
      if (shareRole !== 'editor' && !(role && hasNodeRole(role, 'editor'))) {
        return reply.code(403).send({
          code: ApiErrorCode.Forbidden,
          message: 'You cannot edit this page.',
        });
      }
      const { revision, content } = request.body;
      const savedRevision = await updateDocument({
        documentId: pageId,
        userId: user.id,
        workspaceId,
        expectedRevision: revision,
        updater: (current) => mergeSharedPageBody(pageId, current, content),
      });
      if (savedRevision === null)
        return reply.code(409).send({
          code: ApiErrorCode.BadRequest,
          message:
            'Could not save this version. Copy your changes and reload the page.',
        });
      // Written before the lock was known of, so it is kept. This screen does
      // not hear of changes, and learns here that it has to stop.
      const saved = await fetchNode(pageId);
      return {
        revision: savedRevision,
        ...(saved?.attributes.type === 'page' &&
          saved.attributes.locked && { locked: true }),
      };
    }
  );

  instance.get(
    '/:pageId/shared-record',
    {
      schema: {
        params,
        querystring: z.object({
          rootId: z.string().min(1).max(30),
          databaseId: z.string().min(1).max(30),
        }),
      },
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const {
        workspace,
        params: { pageId },
        query: { rootId, databaseId },
      } = request;
      const unavailable = () =>
        reply.code(404).send({
          code: ApiErrorCode.NotFound,
          message: 'Record is unavailable.',
        });
      const scope = await getPartialSyncScope(workspace, rootId);
      if (
        !scope?.nodes.some(
          ({ id, type, parent_id }) =>
            id === pageId && type === 'record' && parent_id === databaseId
        ) ||
        !scope.nodes.some(
          ({ id, type }) => id === databaseId && type === 'database'
        )
      )
        return unavailable();
      const [row, document] = await Promise.all([
        database
          .selectFrom('nodes')
          .select('attributes')
          .where('id', '=', pageId)
          .where('workspace_id', '=', workspace.id)
          .where('root_id', '=', rootId)
          .executeTakeFirst(),
        database
          .selectFrom('documents')
          .select(['content', 'revision'])
          .where('id', '=', pageId)
          .where('workspace_id', '=', workspace.id)
          .executeTakeFirst(),
      ]);
      if (
        row?.attributes.type !== 'record' ||
        row.attributes.databaseId !== databaseId
      )
        return unavailable();
      const ids = scope.nodes
        .filter(
          ({ type, parent_id }) =>
            (type === 'page' || type === 'file') && parent_id === pageId
        )
        .map(({ id }) => id);
      const pages = ids.length
        ? await database
            .selectFrom('nodes')
            .select(['id', 'attributes'])
            .where('workspace_id', '=', workspace.id)
            .where('root_id', '=', rootId)
            .where('id', 'in', ids)
            .where('parent_id', '=', pageId)
            .execute()
        : [];
      const body = richTextContentSchema.safeParse(document?.content);
      const canDownload = allowsDownload(
        await readSpaceDownloads(rootId),
        null
      );
      const path = (await fetchNodeTree(pageId)).map(mapNode);
      const table = path.at(-2);

      const canEditBody =
        !row.attributes.locked &&
        table?.type === 'database' &&
        !table.locked &&
        table.id === databaseId &&
        hasNodeRole(
          extractNodeRole(path, workspace.user.id, scope.roles) ?? 'viewer',
          'editor'
        );
      if (
        (await getPartialSyncScope(workspace, rootId))?.generation !==
        scope.generation
      )
        return unavailable();
      return {
        content: body.success ? sharedPageBody(body.data) : null,
        revision: document?.revision ?? null,
        canEditBody,
        pages: pages.flatMap(({ id, attributes }) =>
          attributes.type === 'page' ? [{ id, name: attributes.name }] : []
        ),
        files: pages.flatMap(({ id, attributes }) =>
          attributes.type === 'file' &&
          attributes.status === FileStatus.Ready &&
          body.success &&
          isSharedFileBlock(body.data, pageId, id)
            ? [
                {
                  id,
                  name: attributes.name,
                  mimeType: attributes.mimeType,
                  subtype: attributes.subtype,
                  canDownload,
                },
              ]
            : []
        ),
      };
    }
  );

  instance.patch(
    '/:pageId/shared-record',
    {
      schema: {
        params,
        body: z.object({
          rootId: z.string().min(1).max(30),
          databaseId: z.string().min(1).max(30),
          expectedRevision: z.string().regex(/^\d{1,19}$/),
          name: z.string().max(10000).optional(),
          fields: z.record(z.string(), fieldValueSchema.nullable()),
        }),
      },
    },
    async (request, reply) => {
      const result = await savePartialRecord(
        {
          workspaceId: request.workspace.id,
          account: request.account,
          rootId: request.body.rootId,
          nodeId: request.params.pageId,
        },
        request.body
      );
      if (result === 'denied')
        return reply.code(403).send({
          code: ApiErrorCode.Forbidden,
          message: 'You cannot edit this record.',
        });
      if (
        result === 'conflict' ||
        (typeof result === 'object' && 'current' in result)
      )
        return reply.code(409).send({
          code: ApiErrorCode.BadRequest,
          message:
            'Someone else changed this row first. Your last change was not saved.',
          ...(typeof result === 'object' && { current: result.current }),
        });
      if (result === 'invalid')
        return reply.code(400).send({
          code: ApiErrorCode.BadRequest,
          message: 'Choose a supported field in this database.',
        });
      return result;
    }
  );

  instance.put(
    '/:pageId/shared-child/:childId',
    {
      schema: {
        params: params.extend({
          childId: z.string().regex(/^[0-7][0-9a-hjkmnp-tv-z]{25}(pg|rc)$/),
        }),
        body: z
          .object({
            rootId: z.string().min(1).max(30),
            kind: z.enum(['page', 'record']),
            name: z.string().trim().max(256),
          })
          .strict(),
      },
    },
    async (request, reply) => {
      const { pageId, childId } = request.params;
      const { rootId, kind, name } = request.body;
      if (!childId.endsWith(kind === 'page' ? 'pg' : 'rc'))
        return reply.code(400).send({
          code: ApiErrorCode.BadRequest,
          message: 'The child ID has the wrong type.',
        });
      const result = await createPartialChild(
        {
          workspaceId: request.workspace.id,
          account: request.account,
          rootId,
          nodeId: pageId,
        },
        { id: childId, kind, name }
      );
      if (result === 'denied')
        return reply.code(403).send({
          code: ApiErrorCode.Forbidden,
          message: 'You cannot add to this shared item.',
        });
      if (result === 'conflict')
        return reply.code(409).send({
          code: ApiErrorCode.BadRequest,
          message: 'Could not add this. Try again.',
        });
      return result;
    }
  );

  instance.get(
    '/:pageId/shared-record/choices',
    {
      schema: {
        params,
        querystring: z.object({
          rootId: z.string().min(1).max(30),
          databaseId: z.string().min(1).max(30),
          fieldId: z.string().min(1).max(100),
          search: z
            .string()
            .trim()
            .max(100)
            .refine((value) => value.isWellFormed() && !value.includes('\0'))
            .default(''),
        }),
      },
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      return {
        choices: await findSharedRecordChoices(request.workspace, {
          ...request.query,
          recordId: request.params.pageId,
        }),
      };
    }
  );

  done();
};
