import { Readable } from 'node:stream';

import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';

import {
  FileStatus,
  generateId,
  IdType,
  type FileReadPurpose,
  type NodeAttributes,
  type NodeRole,
  type SpaceDownloads,
  type WorkspaceRole,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { setTransactionActor } from '@colanode/server/lib/change-actor';
import { createDocument } from '@colanode/server/lib/documents';
import { createNode, updateNode } from '@colanode/server/lib/nodes';
import { storage } from '@colanode/server/lib/storage';
import { passViewableFile } from '@colanode/server/lib/storage/viewable-files';

import {
  createRequest,
  createTeam,
  recordedBy,
  signIn,
} from '../helpers/access';
import { buildTestApp } from '../helpers/app';
import { buildAuthHeader, createAccount, createUser } from '../helpers/seed';

const mayDownload = vi.hoisted(() => vi.fn<() => boolean | undefined>());
vi.mock('@colanode/server/lib/file-downloads', async (original) => {
  const actual =
    await original<typeof import('@colanode/server/lib/file-downloads')>();
  return {
    ...actual,
    allowsDownload: (...input: Parameters<typeof actual.allowsDownload>) =>
      mayDownload() ?? actual.allowsDownload(...input),
  };
});

const app = buildTestApp();
const request = createRequest(app, '10.90');
beforeAll(async () => {
  await app.ready();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
afterAll(async () => {
  await app.close();
});

const png = Buffer.concat([
  Buffer.from('89504e470d0a1a0a', 'hex'),
  Buffer.alloc(9000, 7),
]);
const zip = Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.alloc(50, 1)]);

// The type an app gave at the upload, and the bytes that arrived.
const kinds = {
  picture: { mimeType: 'image/png', bytes: png, viewable: true },
  zip: { mimeType: 'application/zip', bytes: zip, viewable: false },
  photoshop: {
    mimeType: 'image/vnd.adobe.photoshop',
    bytes: Buffer.from('8BPS\0\x01rest of the file'),
    viewable: false,
  },
  pdf: {
    mimeType: 'application/pdf',
    bytes: Buffer.from('%PDF-1.7 text'),
    viewable: false,
  },
  'zip uploaded as a picture': {
    mimeType: 'image/png',
    bytes: zip,
    viewable: false,
  },
} as const;
type Kind = keyof typeof kinds;
const kindNames = Object.keys(kinds) as Kind[];

type Person = {
  workspace: WorkspaceRole;
  space?: NodeRole;
  group?: 'viewer' | 'editor';
  page?: 'viewer' | 'editor';
  pageGroup?: 'viewer' | 'editor';
  uploads?: true;
  /** Whether they may download with "editors" and with "admins". */
  may: [editors: boolean, admins: boolean];
};
const people = {
  administrator: {
    workspace: 'collaborator',
    space: 'admin',
    may: [true, true],
  },
  editor: { workspace: 'collaborator', space: 'editor', may: [true, false] },
  commenter: {
    workspace: 'collaborator',
    space: 'collaborator',
    may: [false, false],
  },
  viewer: { workspace: 'collaborator', space: 'viewer', may: [false, false] },
  // Administering the workspace says nothing about a space.
  'workspace administrator who views': {
    workspace: 'admin',
    space: 'viewer',
    may: [false, false],
  },
  'guest who edits': {
    workspace: 'guest',
    space: 'editor',
    may: [true, false],
  },
  'guest who views': {
    workspace: 'guest',
    space: 'viewer',
    may: [false, false],
  },
  // A group cannot administer a space.
  'editor through a group': {
    workspace: 'collaborator',
    group: 'editor',
    may: [true, false],
  },
  'viewer through a group': {
    workspace: 'collaborator',
    group: 'viewer',
    may: [false, false],
  },
  'guest who can edit the page': {
    workspace: 'guest',
    page: 'editor',
    may: [true, false],
  },
  'guest who can view the page': {
    workspace: 'guest',
    page: 'viewer',
    may: [false, false],
  },
  'group that can edit the page': {
    workspace: 'collaborator',
    pageGroup: 'editor',
    may: [true, false],
  },
  'viewer who can edit the page': {
    workspace: 'collaborator',
    space: 'viewer',
    page: 'editor',
    may: [true, false],
  },
  'viewer who attached the files': {
    workspace: 'collaborator',
    space: 'viewer',
    uploads: true,
    may: [true, true],
  },
} satisfies Record<string, Person>;
type Name = keyof typeof people;
const names = Object.keys(people) as Name[];

const setup = async (wanted: readonly Name[]) => {
  const team = await createTeam(['owner']);
  const { workspaceId } = team;
  const owner = team.people.owner;
  const scope = { workspaceId, userId: owner.userId };
  const base = `/client/v1/workspaces/${workspaceId}`;

  const members = new Map<
    Name,
    { id: string; accountId: string; headers: Record<string, string> }
  >();
  for (const name of wanted) {
    const account = await createAccount({ name });
    const user = await createUser({
      workspaceId,
      account,
      role: people[name].workspace as 'owner',
    });
    members.set(name, {
      id: user.id,
      accountId: account.id,
      headers: await signIn(account.id),
    });
  }
  const add = async (
    type: IdType,
    attributes: NodeAttributes,
    rootId: string | null,
    userId = owner.userId
  ) => {
    const nodeId = generateId(type);
    expect(
      await createNode({
        workspaceId,
        userId,
        nodeId,
        rootId: rootId ?? nodeId,
        attributes,
      })
    ).toBe(true);
    return nodeId;
  };
  const addSpace = (collaborators: Record<string, NodeRole>) =>
    add(
      IdType.Space,
      {
        type: 'space',
        name: 'Space',
        visibility: 'private',
        collaborators,
      } as NodeAttributes,
      null
    );
  const spaceId = await addSpace({
    [owner.userId]: 'admin',
    ...Object.fromEntries(
      wanted.flatMap((name) => {
        const { space } = people[name] as Person;
        return space ? [[members.get(name)!.id, space]] : [];
      })
    ),
  });
  const pageId = await add(
    IdType.Page,
    { type: 'page', name: 'Page', parentId: spaceId },
    spaceId
  );

  /** Attaches a file. Its attributes may say something else than the upload. */
  const attach = async (
    kind: Kind,
    userId = owner.userId,
    attributes: Partial<{ mimeType: string; subtype: 'image' }> = {},
    parentId = pageId
  ) => {
    const { mimeType, bytes } = kinds[kind];
    const version = generateId(IdType.Version);
    const id = await add(
      IdType.File,
      {
        type: 'file',
        subtype: mimeType.startsWith('image/') ? 'image' : 'other',
        parentId,
        name: `${kind}.bin`,
        originalName: `${kind}.bin`,
        mimeType,
        extension: '.bin',
        size: bytes.length,
        version,
        status: FileStatus.Ready,
        ...attributes,
      },
      spaceId,
      userId
    );
    const path = `files/${workspaceId}/${id}_${version}.bin`;
    await storage.upload(path, bytes, mimeType);
    await database
      .insertInto('uploads')
      .values({
        file_id: id,
        upload_id: generateId(IdType.Upload),
        workspace_id: workspaceId,
        root_id: spaceId,
        mime_type: mimeType,
        size: bytes.length,
        path,
        version_id: version,
        created_at: new Date(),
        created_by: userId,
        uploaded_at: new Date(),
      })
      .execute();
    return id;
  };

  const files = {} as Record<Kind, string>;
  const ownFiles = {} as Record<Kind, string>;
  const uploader = wanted.find((name) => 'uploads' in people[name]);
  for (const kind of kindNames) {
    files[kind] = await attach(kind);
    if (uploader)
      ownFiles[kind] = await attach(kind, members.get(uploader)!.id);
  }
  const shown = [...Object.values(files), ...Object.values(ownFiles)];
  await createDocument({
    ...scope,
    nodeId: pageId,
    content: {
      type: 'rich_text',
      blocks: Object.fromEntries(
        shown.map((id, position) => [
          id,
          {
            id,
            type: 'file',
            parentId: pageId,
            index: `a${String(position).padStart(3, '0')}`,
          },
        ])
      ),
    },
  });

  for (const name of wanted) {
    const person: Person = people[name];
    const userId = members.get(name)!.id;
    if (person.page)
      await database
        .insertInto('page_shares')
        .values({ page_id: pageId, viewer_id: userId, role: person.page })
        .execute();
    const role = person.group ?? person.pageGroup;
    if (!role) continue;
    const groupId = generateId(IdType.Space);
    const place = { workspace_id: workspaceId, created_by: owner.userId };
    await database
      .insertInto('workspace_groups')
      .values({
        ...place,
        id: groupId,
        name,
        description: '',
        updated_by: owner.userId,
      })
      .execute();
    await database
      .insertInto('workspace_group_members')
      .values({ ...place, group_id: groupId, user_id: userId })
      .execute();
    await database
      .insertInto('workspace_group_grants')
      .values({
        ...place,
        group_id: groupId,
        target_id: person.group ? spaceId : pageId,
        role,
      })
      .execute();
  }

  const limit = (downloads: SpaceDownloads, target = spaceId) =>
    database.transaction().execute(async (trx) => {
      await setTransactionActor(trx, { type: 'user', userId: owner.userId });
      if (downloads === 'everyone') {
        await trx
          .deleteFrom('space_download_limits')
          .where('space_id', '=', target)
          .execute();
        return;
      }
      const values = { downloads, updated_by: owner.userId };
      await trx
        .insertInto('space_download_limits')
        .values({ space_id: target, workspace_id: workspaceId, ...values })
        .onConflict((conflict) =>
          conflict.column('space_id').doUpdateSet(values)
        )
        .execute();
    });

  const read = async (
    headers: Record<string, string>,
    id: string,
    purpose?: FileReadPurpose | 'unheard-of'
  ) =>
    app.inject({
      url: `${base}/files/${id}${purpose ? `?purpose=${purpose}` : ''}`,
      headers,
      remoteAddress: `10.91.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250) + 1}`,
    });
  return {
    ...scope,
    base,
    owner,
    members,
    spaceId,
    pageId,
    files,
    ownFiles,
    add,
    addSpace,
    attach,
    limit,
    read,
  };
};

const refusal = { code: 'file_download_not_allowed' };

it('gives each person what the level, their role and the kind of file allow', async () => {
  const s = await setup(names);
  for (const downloads of ['everyone', 'editors', 'admins'] as const) {
    await s.limit(downloads);
    for (const name of names) {
      // One device may only send so many requests in a minute.
      const headers = await signIn(s.members.get(name)!.accountId);
      const person: Person = people[name];
      const [editors, admins] = person.may;
      const may =
        downloads === 'everyone' ||
        (downloads === 'editors' ? editors : admins);
      for (const kind of kindNames) {
        const id = (person.uploads ? s.ownFiles : s.files)[kind];
        const { bytes, viewable } = kinds[kind];
        const seen = `${downloads}, ${name}, ${kind}`;
        const permission = await request(
          headers,
          'GET',
          `${s.base}/files/${id}/download-permission`
        );
        expect(permission.json(), seen).toEqual({ canDownload: may });

        for (const purpose of [
          // Older apps do not say what they want.
          undefined,
          'unheard-of',
          'view',
          'copy-in-space',
          'save',
          'export',
          'copy',
        ] as const) {
          const viewing =
            purpose === undefined ||
            ['unheard-of', 'view', 'copy-in-space'].includes(purpose);
          const response = await s.read(headers, id, purpose);
          const detail = `${seen}, ${purpose}`;
          if (may || (viewing && viewable)) {
            expect(response.statusCode, detail).toBe(200);
            expect(response.rawPayload.equals(bytes), detail).toBe(true);
          } else {
            expect(response.statusCode, detail).toBe(403);
            expect(response.json(), detail).toMatchObject(refusal);
          }
        }
      }
    }
  }
}, 120_000);

it('lets somebody download their own files only while they can see them', async () => {
  const s = await setup(['viewer who attached the files']);
  const { id, headers } = s.members.get('viewer who attached the files')!;
  await s.limit('admins');
  expect((await s.read(headers, s.ownFiles.zip, 'save')).statusCode).toBe(200);
  expect((await s.read(headers, s.files.zip, 'save')).statusCode).toBe(403);
  await updateNode({
    nodeId: s.spaceId,
    userId: s.userId,
    workspaceId: s.workspaceId,
    updater: (attributes) => {
      if (attributes.type === 'space') delete attributes.collaborators[id];
      return attributes;
    },
  });
  const gone = await s.read(headers, s.ownFiles.zip, 'save');
  expect(gone.statusCode).toBe(403);
  expect(gone.json()).toMatchObject({ code: 'file_no_access' });
  await request(
    headers,
    'GET',
    `${s.base}/files/${s.ownFiles.zip}/download-permission`,
    undefined,
    403
  );
});

it('lets "Can edit" on a page download from the rows of its databases', async () => {
  const s = await setup([
    'guest who can edit the page',
    'guest who can view the page',
    'group that can edit the page',
  ]);
  const databaseId = await s.add(
    IdType.Database,
    { type: 'database', name: 'List', parentId: s.pageId, fields: {} },
    s.spaceId
  );
  const rowId = await s.add(
    IdType.Record,
    {
      type: 'record',
      name: 'Row',
      parentId: databaseId,
      databaseId,
      fields: {},
    },
    s.spaceId
  );
  const id = await s.attach('pdf', undefined, {}, rowId);
  await createDocument({
    workspaceId: s.workspaceId,
    userId: s.userId,
    nodeId: rowId,
    content: {
      type: 'rich_text',
      blocks: { [id]: { id, type: 'file', parentId: rowId, index: 'a0' } },
    },
  });

  const saves = async () =>
    Object.fromEntries(
      await Promise.all(
        [...s.members].map(async ([name, { headers }]) => [
          name,
          (await s.read(headers, id, 'save')).statusCode,
        ])
      )
    );
  await s.limit('editors');
  expect(await saves()).toEqual({
    'guest who can edit the page': 200,
    'guest who can view the page': 403,
    'group that can edit the page': 200,
  });
  await s.limit('admins');
  expect(Object.values(await saves())).toEqual([403, 403, 403]);
});

it('goes by what was uploaded, not by what the file is called now', async () => {
  const s = await setup(['editor']);
  await s.limit('admins');
  const disguised = await s.attach('zip', s.userId, {
    mimeType: 'image/png',
    subtype: 'image',
  });
  const { headers } = s.members.get('editor')!;
  const response = await s.read(headers, disguised, 'view');
  expect(response.statusCode).toBe(403);
  expect(response.json()).toMatchObject(refusal);
});

it('applies a change at once, and only to its own space', async () => {
  const s = await setup(['viewer']);
  const { id, headers } = s.members.get('viewer')!;
  const other = await s.addSpace({ [s.userId]: 'admin', [id]: 'viewer' });
  const hidden = await s.addSpace({ [s.userId]: 'admin' });
  const save = async () =>
    (await s.read(headers, s.files.zip, 'save')).statusCode;
  const limits = async () =>
    (await request(headers, 'GET', `${s.base}/files/download-limits`)).json();

  await s.limit('admins', other);
  await s.limit('admins', hidden);
  expect(await save()).toBe(200);
  await s.limit('editors');
  expect(await save()).toBe(403);
  // A space that they cannot open is not mentioned.
  const { spaces } = await limits();
  expect(spaces).toHaveLength(2);
  expect(spaces).toEqual(
    expect.arrayContaining([
      { spaceId: other, downloads: 'admins' },
      { spaceId: s.spaceId, downloads: 'editors' },
    ])
  );
  await s.limit('everyone');
  await s.limit('everyone', other);
  expect(await save()).toBe(200);
  expect(await limits()).toEqual({ spaces: [] });
});

it('does not open the storage for somebody who may not download', async () => {
  const s = await setup(['viewer']);
  await s.limit('editors');
  const { headers } = s.members.get('viewer')!;
  const download = vi.spyOn(storage, 'download');
  await s.read(headers, s.files.picture, 'save');
  await s.read(headers, s.files.zip, 'export');
  await s.read(headers, s.files.zip, 'view');
  expect(download).not.toHaveBeenCalled();
});

it('tells a reader of a shared page which files they may download', async () => {
  const s = await setup([
    'guest who can edit the page',
    'guest who can view the page',
  ]);
  const shown = async (name: Name) => {
    const { headers } = s.members.get(name)!;
    const page = await request(
      headers,
      'GET',
      `${s.base}/page-shares/${s.pageId}`
    );
    const files = page.json().files as { canDownload: boolean }[];
    expect(files).toHaveLength(kindNames.length);
    return [...new Set(files.map((file) => file.canDownload))];
  };
  expect(await shown('guest who can view the page')).toEqual([true]);
  await s.limit('editors');
  expect(await shown('guest who can view the page')).toEqual([false]);
  expect(await shown('guest who can edit the page')).toEqual([true]);
  await s.limit('admins');
  expect(await shown('guest who can edit the page')).toEqual([false]);
});

it('refuses an Agent key everything its owner may not download', async () => {
  const s = await setup(['administrator', 'editor', 'viewer']);
  const ask = async (name: Name) => {
    const { headers } = s.members.get(name)!;
    const key = await request(
      headers,
      'POST',
      '/client/v1/accounts/agent-keys',
      {
        workspaceId: s.workspaceId,
        name: 'test',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        scopes: { [s.spaceId]: 'read' },
        allowWorkspaceCreation: false,
        allowSpaceCreation: false,
      }
    );
    return async (kind: Kind) => {
      const response = await app.inject({
        url: `/agent/v1/workspaces/${s.workspaceId}/files/${s.files[kind]}`,
        headers: buildAuthHeader(key.json().token),
      });
      if (response.statusCode === 403)
        expect(response.json()).toMatchObject(refusal);
      return response.statusCode;
    };
  };
  const keys = [
    await ask('administrator'),
    await ask('editor'),
    await ask('viewer'),
  ];
  const statuses = (kind: Kind) => Promise.all(keys.map((read) => read(kind)));
  for (const kind of ['picture', 'zip'] as const) {
    await s.limit('everyone');
    expect(await statuses(kind)).toEqual([200, 200, 200]);
    await s.limit('editors');
    expect(await statuses(kind)).toEqual([200, 200, 403]);
    await s.limit('admins');
    expect(await statuses(kind)).toEqual([200, 403, 403]);
  }
});

it('sends a page to Notion without the files that may not be downloaded', async () => {
  const s = await setup(['viewer']);
  const { headers } = s.members.get('viewer')!;
  const sent = vi.fn();
  vi.stubGlobal('fetch', async (url: string, init: { body: string }) => {
    if (url.endsWith('/file_uploads')) sent(JSON.parse(init.body).filename);
    return Response.json({
      id: 'made',
      url: 'https://example.com/made',
      status: 'uploaded',
      results: [{ id: 'block' }],
    });
  });
  const send = async () => {
    const response = await request(
      headers,
      'POST',
      `${s.base}/page-shares/${s.pageId}/notion`,
      { token: 'a-made-up-token', parent: 'a'.repeat(32) }
    );
    return response.json() as { complete: boolean; warnings: string[] };
  };
  const left = (warnings: string[]) =>
    warnings.filter((warning) => warning.startsWith('Not transferred'));

  const open = await send();
  expect(open.complete).toBe(true);
  expect(sent).toHaveBeenCalledTimes(kindNames.length);
  expect(left(open.warnings)).toEqual([]);

  sent.mockClear();
  await s.limit('editors');
  const limited = await send();
  expect(limited.complete).toBe(true);
  // Pictures too: what is sent there has left the app.
  expect(sent).not.toHaveBeenCalled();
  expect(left(limited.warnings)).toHaveLength(kindNames.length);
}, 60_000);

it('writes into static web pages only what may be downloaded', async () => {
  const s = await setup([
    'viewer',
    'guest who can edit the page',
    'viewer who attached the files',
  ]);
  const url = `${s.base}/page-shares/${s.pageId}/static-site`;
  const written = async (name: Name) => {
    const { headers } = s.members.get(name)!;
    const { id, ticket } = (await request(headers, 'POST', url, {})).json();
    const sent = await app.inject({ url: `/client/v1/static-sites/${ticket}` });
    expect(sent.statusCode, name).toBe(200);
    const progress = (await request(headers, 'GET', `${url}/${id}`)).json();
    const reasons = new Set(
      progress.problems.map(({ reason }: { reason: string }) => reason)
    );
    if (progress.problemCount)
      expect([...reasons]).toEqual(['Downloading it is not allowed']);
    return [progress.summary.files, progress.problemCount];
  };
  const all = [2 * kindNames.length, 0];
  const none = [0, 2 * kindNames.length];
  const own = [kindNames.length, kindNames.length];

  expect(await written('viewer')).toEqual(all);
  await s.limit('editors');
  expect(await written('viewer')).toEqual(none);
  expect(await written('guest who can edit the page')).toEqual(all);
  expect(await written('viewer who attached the files')).toEqual(own);
  await s.limit('admins');
  expect(await written('guest who can edit the page')).toEqual(none);
}, 60_000);

it('does not hand out static web pages that were written before the limit', async () => {
  const s = await setup(['editor', 'viewer']);
  const url = `${s.base}/page-shares/${s.pageId}/static-site`;
  const prepare = async (name: Name) => {
    const { headers } = s.members.get(name)!;
    const { id } = (await request(headers, 'POST', url, { keep: true })).json();
    await vi.waitFor(
      async () =>
        expect(
          (await request(headers, 'GET', url)).json().exports
        ).toMatchObject([{ id, progress: { state: 'done' } }]),
      { timeout: 10_000 }
    );
    return async (status: number) => {
      const asked = await request(
        headers,
        'POST',
        `${url}/${id}/ticket`,
        undefined,
        status
      );
      return `/client/v1/static-sites/${asked.json().ticket}`;
    };
  };
  const forEditor = await prepare('editor');
  const forViewer = await prepare('viewer');
  const early = await forViewer(200);
  await s.limit('editors');
  await forViewer(403);
  // The ticket was given out before, and is checked again.
  expect((await app.inject({ url: early })).statusCode).toBe(404);
  const file = await app.inject({ url: await forEditor(200) });
  expect(file.statusCode).toBe(200);
}, 60_000);

it('keeps static web pages for an Agent key to what its owner may download', async () => {
  const s = await setup(['editor', 'viewer']);
  const ask = async (name: Name) => {
    const { headers } = s.members.get(name)!;
    const key = await request(
      headers,
      'POST',
      '/client/v1/accounts/agent-keys',
      {
        workspaceId: s.workspaceId,
        name: 'test',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        scopes: { [s.spaceId]: 'read' },
        allowWorkspaceCreation: false,
        allowSpaceCreation: false,
      }
    );
    const auth = buildAuthHeader(key.json().token);
    const base = `/agent/v1/workspaces/${s.workspaceId}`;
    const made = await app.inject({
      method: 'POST',
      url: `${base}/nodes/${s.pageId}/static-site`,
      headers: auth,
      payload: { wait: 30 },
    });
    expect(made.statusCode, made.body).toBe(200);
    const { id, contents } = made.json();
    return {
      attachments: contents.attachments,
      fetch: async () =>
        (
          await app.inject({
            url: `${base}/static-sites/${id}/file`,
            headers: auth,
          })
        ).statusCode,
    };
  };
  const before = await ask('viewer');
  expect(before.attachments).toBe(kindNames.length);
  expect(await before.fetch()).toBe(200);
  await s.limit('editors');
  expect(await before.fetch()).toBe(403);
  const after = await ask('viewer');
  expect(after.attachments).toBe(0);
  expect(await after.fetch()).toBe(200);
  expect((await ask('editor')).attachments).toBe(kindNames.length);
}, 60_000);

it('lets a manager of both spaces move files out of a limited one, and nobody else', async () => {
  const s = await setup(['administrator', 'editor']);
  await s.limit('admins');
  const manager = s.members.get('administrator')!;
  const editor = s.members.get('editor')!;
  const to = await s.addSpace({
    [s.userId]: 'admin',
    [manager.id]: 'admin',
    [editor.id]: 'admin',
  });
  const candidate = {
    nodeId: s.pageId,
    originalParentId: s.spaceId,
    parentId: to,
  };
  const url = `${s.base}/space-moves`;
  await request(editor.headers, 'POST', `${url}/preview`, candidate, 403);
  const preview = await request(
    manager.headers,
    'POST',
    `${url}/preview`,
    candidate
  );
  await request(manager.headers, 'POST', `${url}/apply`, {
    candidate,
    shares: 'keep',
    approval: preview.json().approval,
  });
  // From here on, the space that it is in decides.
  expect((await s.read(editor.headers, s.files.zip, 'save')).statusCode).toBe(
    200
  );
  await s.limit('editors', to);
  expect((await s.read(manager.headers, s.files.zip, 'save')).statusCode).toBe(
    200
  );
});

it('asks who may download for every move to another space, and for none within one', async () => {
  const s = await setup(['administrator']);
  const { id, headers } = s.members.get('administrator')!;
  const to = await s.addSpace({ [s.userId]: 'admin', [id]: 'admin' });
  const page = (name: string, parentId: string, rootId: string) =>
    s.add(IdType.Page, { type: 'page', name, parentId }, rootId);
  const beside = await page('Beside', s.spaceId, s.spaceId);
  const there = await page('There', to, to);
  const preview = (parentId: string, status: number) =>
    request(
      headers,
      'POST',
      `${s.base}/space-moves/preview`,
      { nodeId: s.pageId, originalParentId: s.spaceId, parentId },
      status
    );
  // Whoever manages a space may download, so the answer is changed here.
  mayDownload.mockReturnValue(false);
  await preview(to, 403);
  await preview(there, 403);
  expect((await preview(beside, 200)).json().status).toBe('ready');
  mayDownload.mockReset();
  expect((await preview(there, 200)).json().status).toBe('ready');
});

it('lets only administrators of the space choose who may download', async () => {
  const s = await setup(names);
  const url = `${s.base}/space-downloads/${s.spaceId}`;
  for (const [name, { headers }] of s.members) {
    const status = name === 'administrator' ? undefined : 403;
    await request(headers, 'GET', url, undefined, status);
    await request(headers, 'PUT', url, { downloads: 'admins' }, status ?? 204);
  }
  await request(s.owner.headers, 'PUT', url, { downloads: 'nobody' }, 400);
  const other = await setup(['administrator']);
  await request(other.owner.headers, 'GET', url, undefined, 403);

  const { headers } = s.members.get('viewer')!;
  expect((await s.read(headers, s.files.zip, 'save')).statusCode).toBe(403);
  const changes = await recordedBy(async () => {
    for (const downloads of ['editors', 'editors', 'everyone', 'everyone'])
      await request(s.owner.headers, 'PUT', url, { downloads }, 204);
  });
  expect(changes).toMatchObject([
    {
      actor_account_id: s.owner.account.id,
      before: { downloads: 'admins' },
      after: { downloads: 'editors' },
    },
    { after: { downloads: 'everyone' } },
  ]);
  expect(changes).toHaveLength(2);
  expect((await s.read(headers, s.files.zip, 'save')).statusCode).toBe(200);
});

it('counts the people that each level lets download', async () => {
  const s = await setup(names);
  const count = async () => {
    const url = `${s.base}/space-downloads/${s.spaceId}`;
    return (await request(s.owner.headers, 'GET', url)).json().people;
  };
  // The 14 people and the owner. Three of them only hold the page.
  expect(await count()).toEqual({
    everyone: { total: 15, throughPages: 3 },
    // A viewer of the space who can edit the page is let in by the page.
    editors: { total: 8, throughPages: 3 },
    admins: { total: 2, throughPages: 0 },
  });

  // Somebody who left the workspace is not counted.
  await database
    .updateTable('users')
    .set({ role: 'none' })
    .where('id', '=', s.members.get('editor')!.id)
    .execute();
  expect(await count()).toMatchObject({
    everyone: { total: 14 },
    editors: { total: 7 },
  });
});

it('records who changed the level, and nothing when the space is deleted', async () => {
  const s = await setup([]);
  const changes = await recordedBy(async () => {
    await s.limit('editors');
    await s.limit('editors');
    await s.limit('admins');
    await s.limit('everyone');
  });
  expect(changes).toMatchObject(
    [
      ['everyone', 'editors'],
      ['editors', 'admins'],
      ['admins', 'everyone'],
    ].map(([before, after]) => ({
      kind: 'download_limit',
      action: 'changed',
      workspace_id: s.workspaceId,
      actor_type: 'user',
      actor_account_id: s.owner.account.id,
      target_type: 'space',
      target_id: s.spaceId,
      before: { downloads: before },
      after: { downloads: after },
    }))
  );
  expect(changes).toHaveLength(3);
  const listed = await request(
    s.owner.headers,
    'GET',
    `${s.base}/access/history?kind=download_limit`
  );
  expect(listed.body).toContain('"downloads":"admins"');

  const emptyId = await s.addSpace({ [s.userId]: 'admin' });
  await s.limit('admins', emptyId);
  const deleted = await recordedBy(() =>
    database.deleteFrom('nodes').where('id', '=', emptyId).execute()
  );
  expect(deleted.map((row) => row.kind)).not.toContain('download_limit');
  expect(
    await database
      .selectFrom('space_download_limits')
      .select('space_id')
      .where('space_id', '=', emptyId)
      .execute()
  ).toEqual([]);
});

const ftyp = (brand: string) =>
  Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from(`ftyp${brand}`)]);

it.each<[string, Buffer, boolean]>([
  ['image/jpeg', Buffer.from('ffd8ffe000', 'hex'), true],
  // A picture under the name of another format is still shown.
  ['image/jpeg', png, true],
  ['IMAGE/PNG; charset=binary', png, true],
  ['image/gif', Buffer.from('GIF89a..'), true],
  ['image/webp', Buffer.from('RIFF\0\0\0\0WEBPVP8 '), true],
  ['image/avif', ftyp('avif'), true],
  ['image/bmp', Buffer.from('BM......'), true],
  [
    'image/svg+xml',
    Buffer.from('\uFEFF<?xml version="1.0"?><!-- made --><svg xmlns="x"/>'),
    true,
  ],
  ['image/svg+xml', Buffer.from('<html><body>no</body></html>'), false],
  ['video/mp4', ftyp('isom'), true],
  ['video/quicktime', ftyp('qt  '), true],
  ['video/quicktime', Buffer.from('\0\0\0\x08wide\0\0\0\0mdat'), true],
  ['video/webm', Buffer.from('1a45dfa3010000', 'hex'), true],
  ['audio/mpeg', Buffer.from('ID3\x04...'), true],
  ['audio/mpeg', Buffer.from('fffb9064', 'hex'), true],
  ['audio/wav', Buffer.from('RIFF\0\0\0\0WAVEfmt '), true],
  ['audio/mp4', ftyp('M4A '), true],
  ['audio/ogg', Buffer.from('OggS\0'), true],
  ['image/tiff', Buffer.from('II*\0'), false],
  ['image/png', Buffer.from('II*\0'), false],
  ['image/heic', ftyp('heic'), false],
  ['video/mp4', ftyp('heic'), false],
  ['image/png', ftyp('isom'), false],
  ['video/mp4', png, false],
  ['image/x-canon-cr2', Buffer.from('II*\0'), false],
  ['text/html', Buffer.from('<svg/>'), false],
  ['application/octet-stream', png, false],
  ['image/png', Buffer.alloc(0), false],
])('%s with these bytes can be viewed or not (%#)', async (type, bytes, ok) => {
  for (const step of [1, 5, bytes.length || 1]) {
    const pieces = Array.from(
      { length: Math.ceil(bytes.length / step) },
      (_, i) => bytes.subarray(i * step, (i + 1) * step)
    );
    const source = Readable.from(pieces, { objectMode: false });
    const passed = await passViewableFile(source, type);
    expect(passed !== null).toBe(ok);
    if (passed) {
      const read: Buffer[] = [];
      for await (const chunk of passed) read.push(chunk);
      expect(Buffer.concat(read).equals(bytes)).toBe(true);
    }
    await vi.waitFor(() => expect(source.destroyed).toBe(true));
  }
});

it('closes the stored file when somebody stops reading, even before the start', async () => {
  for (const readFirst of [true, false]) {
    const source = Readable.from(
      (function* () {
        yield png;
        for (;;) yield Buffer.alloc(1000);
      })(),
      { objectMode: false }
    );
    const passed = (await passViewableFile(source, 'image/png'))!;
    if (readFirst) await passed[Symbol.asyncIterator]().next();
    passed.destroy();
    await vi.waitFor(() => expect(source.destroyed).toBe(true));
  }
});
