/// <reference types="node" />
// Moves pages from a library to a real server, with both programs and the web
// app of that server: `node test/aside.mjs test/move.ts [folder for pictures]`, after what
// server.mjs needs. TSUZUNOWA_STACK is the `docker compose` command, with its
// files, of a server made for this test, and TSUZUNOWA_STACK_ORIGIN its
// address. It is cut off, closed, cancelled, and moved a second time. With
// TSUZUNOWA_STACK_WEB, a command that puts the web app `outdated`, `on-demand`
// or `current` in place, it is also tried where no page can be moved to. With
// WHOLE=1 it moves the library as a whole. The server then needs
// `workspace.creation` to be `managed`.
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import {
  generateId,
  IdType,
  type Block,
  type PageExportSnapshot,
  richTextContentSchema,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';

import { awake, startApp } from './screen.mjs';

const { TSUZUNOWA_STACK: stack, TSUZUNOWA_STACK_ORIGIN: origin } = process.env;
assert(stack && origin, 'Say which server to use.');
// The server takes 100 requests a minute from a device, and each row is read
// again there, so this takes a while.
const ROWS = Number(process.env.ROWS ?? 400);
const pictures = process.argv[2];
const folder = mkdtempSync(join(tmpdir(), 'tsuzunowa-move-'));
const moves = join(folder, 'data', 'moves');
const servers = join(folder, 'servers');
process.env.TSUZUNOWA_TEST_SERVER_ARGS = `--remote-debugging-port=0 ${awake}`;

const compose = (command: string) =>
  execSync(`${stack} ${command}`, { stdio: ['ignore', 'pipe', 'ignore'] })
    .toString()
    .trim();
const sql = (query: string) =>
  compose(`exec -T postgres psql -U colanode -d colanode -Atc "${query}"`);

const retry = async <T>(work: () => T | Promise<T>, seconds = 20) => {
  for (const end = Date.now() + seconds * 1000; ; await sleep(100)) {
    try {
      return await work();
    } catch (error) {
      if (Date.now() > end) throw error;
    }
  }
};

type Evaluate = <T>(expression: string) => Promise<T>;
let server = '';
/** Runs code in the page of the server, which has a browser of its own. */
const send = async <T>(method: string, params: object): Promise<T> => {
  const file = join(servers, 'data', server, 'EBWebView/DevToolsActivePort');
  const port = readFileSync(file, 'utf8').split(/\r?\n/)[0];
  const pages = (await (
    await fetch(`http://127.0.0.1:${port}/json`)
  ).json()) as { type: string; webSocketDebuggerUrl: string }[];
  const page = pages.find(({ type }) => type === 'page')!;
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((done, fail) => {
    socket.addEventListener('open', done);
    socket.addEventListener('error', fail);
  });
  const answer = new Promise<{ result: T; error?: { message: string } }>(
    (done, fail) => {
      socket.addEventListener('message', ({ data }) =>
        done(JSON.parse(data as string))
      );
      socket.addEventListener('close', () => fail(new Error('It closed.')));
    }
  );
  socket.send(JSON.stringify({ id: 1, method, params }));
  const { result, error } = await answer;
  socket.close();
  if (error) throw new Error(error.message);
  return result;
};
const there: Evaluate = async (expression) => {
  const { result, exceptionDetails } = await send<{
    result: { value: never };
    exceptionDetails?: { exception?: { description: string } };
  }>('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (exceptionDetails)
    throw new Error(exceptionDetails.exception?.description);
  return result.value;
};
const thereSays = (text: string, seconds?: number) =>
  retry(
    async () =>
      assert(
        await there(
          `document.body.innerText.includes(${JSON.stringify(text)})`
        ),
        `The server's page does not say: ${text}`
      ),
    seconds
  );
/** What is about a move. The page below may ask for a workspace of its own. */
const MOVE_THERE = `(document.querySelector('section[aria-label^="Move of "]') ?? document)`;
const clickThere = (label: string, seconds?: number) =>
  retry(
    async () =>
      assert(
        await there(`(() => {
          const button = [...${MOVE_THERE}.querySelectorAll('button')].find((item) =>
            item.textContent.trim() === ${JSON.stringify(label)} && !item.disabled);
          button?.click();
          return !!button;
        })()`),
        `No button in the server's page: ${label}`
      ),
    seconds
  );

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let app: any;
const here: Evaluate = (expression) => app.evaluate(expression);
const says = (text: string, seconds?: number) =>
  app.until(
    `document.body.innerText.includes(${JSON.stringify(text)})`,
    seconds
  );
const isEditable = (value: boolean, seconds?: number) =>
  app.until(
    `document.querySelector('.ProseMirror')?.isContentEditable === ${value}`,
    seconds
  );
const picture = (name: string) =>
  pictures && app.picture(join(pictures, `${name}.png`));
const pictureThere = async (name: string) => {
  if (!pictures) return;
  if ((await there('document.visibilityState')) !== 'visible')
    await app.evaluate(
      `window.__TAURI__.core.invoke('server_open', { id: '${server}' })`
    );
  const { data } = await send<{ data: string }>('Page.captureScreenshot', {});
  writeFileSync(join(pictures, `${name}.png`), Buffer.from(data, 'base64'));
};

// A menu that was closing when the page was covered goes only once it is seen.
const IS_SEEN = `document.visibilityState === 'visible' &&
  !document.querySelector('[data-slot=dropdown-menu-content]')`;

/** There is one window, and a click or a picture needs the page to be seen. */
const startHere = async (library: string) => {
  const app = await startApp(folder, { port: 9337 });
  const back = async () => {
    // The page behind the server may say that it is seen as well.
    const isCovered = async () =>
      (await there('document.visibilityState').catch(() => '')) === 'visible';
    if (!(await isCovered())) return;
    await retry(() => there('tsuzunowaShell.openList({ x: 0, y: 0 })'));
    // Once it was moved as a whole, one of that name is on the server instead.
    const isListed = await retry(async () => {
      const names = await app.inWindow(
        'list.html',
        `window.__TAURI__.core.invoke('list_state').then(({ libraries }) => libraries.map(({ name }) => name))`
      );
      assert(names.includes(library));
      return true;
    }, 5).catch(() => false);
    await app.pickOpen(isListed ? library : 'Manage workspaces…');
    await retry(async () => assert(!(await isCovered())));
    await app.until(IS_SEEN);
  };
  return {
    ...app,
    back,
    click: async (...args: Parameters<typeof app.click>) => {
      await back();
      return app.click(...args);
    },
    picture: async (path: string) => {
      await back();
      return app.picture(path);
    },
  };
};

const API = `
  const api = window.colanode;
  const run = async (input) => {
    const result = await api.executeMutation(input);
    if (!result.success) throw new Error(input.type + ': ' + result.error.message);
    return result.output;
  };`;

type Truth = { nodes: number; files: Map<string, string>; bodies: number };
/** Fills the open page, and gives what went in. */
const fill = async (rootId: string, userId: string): Promise<Truth> => {
  const truth: Truth = { nodes: 1, files: new Map(), bodies: 0 };
  const create = async (items: { id: string; attributes: object }[]) => {
    truth.nodes += items.filter(
      ({ attributes }) =>
        !('type' in attributes) || attributes.type !== 'database_view'
    ).length;
    for (let start = 0; start < items.length; start += 100)
      await here(`(async () => {${API}
        for (const { id, attributes } of ${JSON.stringify(items.slice(start, start + 100))})
          await run({ type: 'node.create', userId: '${userId}', nodeId: id, attributes });
      })()`);
  };
  const addFile = async (parentId: string, name: string, bytes: Buffer) => {
    truth.files.set(name, createHash('sha256').update(bytes).digest('hex'));
    return here<string>(`(async () => {${API}
      const text = atob('${bytes.toString('base64')}');
      const bytes = Uint8Array.from(text, (letter) => letter.charCodeAt(0));
      const temp = await api.saveTempFile(new File([bytes], ${JSON.stringify(name)},
        { type: ${JSON.stringify(name.endsWith('.txt') ? 'text/plain' : 'application/octet-stream')} }));
      const { id } = await run({ type: 'file.create', userId: '${userId}',
        parentId: '${parentId}', tempFileId: temp.id });
      return id;
    })()`);
  };
  type Line = Partial<Block> & { type: string };
  const write = async (id: string, lines: Line[]) => {
    truth.bodies++;
    const blocks: Record<string, Block> = {};
    lines.forEach((line, position) => {
      const blockId = line.id ?? generateId(IdType.Block);
      blocks[blockId] = {
        parentId: id,
        index: `a${position.toString(36).padStart(2, '0')}z`,
        ...line,
        id: blockId,
      };
    });
    const update = new YDoc().update(richTextContentSchema, {
      type: 'rich_text',
      blocks,
    });
    await here(`(async () => {${API}
      await run({ type: 'document.update', userId: '${userId}',
        documentId: '${id}', update: '${encodeState(update!)}' });
    })()`);
  };
  const text = (value: string, ...marks: Block['content'] & object) => ({
    type: 'text',
    text: value,
    ...(marks.length && { marks: marks as never }),
  });

  const pages = ['第1章', '第2章 & <記号>', '空のページ', '絵文字 😀'].map(
    (name) => ({ name, id: generateId(IdType.Page) })
  );
  const folderId = generateId(IdType.Folder);
  const databaseId = generateId(IdType.Database);
  const [status, tags, amount, done, day, memo, link] = Array.from(
    { length: 7 },
    () => generateId(IdType.Field)
  ) as [string, string, string, string, string, string, string];
  const options = (names: string[]) =>
    Object.fromEntries(
      names.map((name, position) => {
        const id = generateId(IdType.SelectOption);
        return [id, { id, name, color: 'blue', index: `a${position}` }];
      })
    );
  const states = options(['未着手', '進行中', '完了']);
  const labels = options(['急ぎ', '確認', '保留']);
  await create([
    ...pages.map(({ id, name }, position) => ({
      id,
      attributes: {
        type: 'page',
        // One inside the other, and the rest next to each other.
        parentId: position === 1 ? pages[0]!.id : rootId,
        name,
      },
    })),
    {
      id: folderId,
      attributes: { type: 'folder', parentId: rootId, name: 'まとめ' },
    },
    {
      id: databaseId,
      attributes: {
        type: 'database',
        parentId: rootId,
        name: '作業の一覧',
        nameField: { name: '作業' },
        fields: Object.fromEntries(
          [
            { id: status, type: 'select', name: '状態', options: states },
            { id: tags, type: 'multi_select', name: '印', options: labels },
            { id: amount, type: 'number', name: '数' },
            { id: done, type: 'boolean', name: '済み' },
            { id: day, type: 'date', name: '日付' },
            { id: memo, type: 'text', name: 'メモ' },
            { id: link, type: 'relation', name: '前の作業', databaseId },
          ].map((field, position) => [
            field.id,
            { ...field, index: `a${position}` },
          ])
        ),
      },
    },
    ...(['table', 'board'] as const).map((layout, position) => ({
      id: generateId(IdType.DatabaseView),
      attributes: {
        type: 'database_view',
        parentId: databaseId,
        name: `${layout}の表示`,
        layout,
        index: `a${position}`,
        ...(layout === 'board' && { groupBy: status }),
      },
    })),
  ]);
  const rows = Array.from({ length: ROWS }, () => generateId(IdType.Record));
  const pick = (from: object, at: number) =>
    Object.keys(from)[at % Object.keys(from).length]!;
  await create(
    rows.map((id, at) => ({
      id,
      attributes: {
        type: 'record',
        parentId: databaseId,
        databaseId,
        name: `行 ${at}`,
        fields: {
          [status]: { type: 'string', value: pick(states, at) },
          [amount]: { type: 'number', value: at / 4 },
          [done]: { type: 'boolean', value: at % 2 === 0 },
          [day]: { type: 'string', value: '2027-01-13T00:00:00.000Z' },
          [memo]: { type: 'text', value: `${at}行目の\nメモ "引用" 😀` },
          ...(at % 3 === 0 && {
            [tags]: {
              type: 'string_array',
              value: [pick(labels, at), pick(labels, at + 1)],
            },
          }),
          ...(at > 0 &&
            at % 10 === 0 && {
              [link]: { type: 'string_array', value: [rows[at - 1]] },
            }),
        },
      },
    }))
  );

  const inBody: Line[] = [];
  for (let at = 0; at < 20; at++) {
    const id = await addFile(rootId, `資料 ${at}.bin`, randomBytes(9_000 + at));
    inBody.push({ id, type: 'file' });
  }
  const large = await addFile(rootId, '大きい.bin', randomBytes(20_000_000));
  for (let at = 0; at < 5; at++)
    await addFile(folderId, `まとめ ${at}.txt`, Buffer.from(`中身 ${at}`));
  await write(rootId, [
    { type: 'heading1', content: [text('見出し')] },
    {
      type: 'paragraph',
      content: [
        text('太字', { type: 'bold' }),
        text(' と '),
        text('リンク', {
          type: 'link',
          attrs: { href: 'https://example.com/?a=1&b=2' },
        }),
      ],
    },
    { type: 'codeBlock', content: [text('const a = "<b>";\n\tb();')] },
    ...inBody,
    { id: large, type: 'file' },
  ]);
  for (const { id, name } of pages)
    if (name !== '空のページ')
      await write(
        id,
        Array.from({ length: 30 }, (_, at) => ({
          type: 'paragraph',
          content: [text(`${name} の ${at} 行目`)],
        }))
      );
  for (let at = 0; at < ROWS; at += 20) {
    const file = await addFile(
      rows[at]!,
      `行 ${at} の添付.bin`,
      randomBytes(500 + at)
    );
    await write(rows[at]!, [
      { type: 'paragraph', content: [text(`行 ${at} の本文`)] },
      { id: file, type: 'file' },
    ]);
  }
  return truth;
};

/** Reads everything under a page, from the server or from the library. */
const readAll = async (evaluate: Evaluate, userId: string, rootId: string) => {
  const nodes: PageExportSnapshot[] = [];
  const hashes: Record<string, string> = {};
  for (let ids = [rootId]; ids.length > 0; ) {
    const read = await evaluate<PageExportSnapshot[]>(`(async () => {
      const read = async (id) => {
        let whole;
        for (let offset = 0; offset !== null; ) {
          const result = await window.colanode.executeMutation({ type: 'page.share',
            action: 'read-export', pageId: id, offset, reportLimit: true, userId: '${userId}' });
          if (result.error?.code === 'too_many_requests') {
            await new Promise((done) => setTimeout(done, result.error.retryAfter ?? 10_000));
            continue;
          }
          if (!result.success) throw new Error(result.error.message);
          const { snapshot } = result.output;
          if (whole) whole.children.push(...snapshot.children);
          else whole = snapshot;
          offset = snapshot.nextOffset;
        }
        return whole;
      };
      const all = [];
      for (const id of ${JSON.stringify(ids.splice(0, 50))}) all.push(await read(id));
      return all;
    })()`);
    nodes.push(...read);
    ids.push(...read.flatMap(({ children }) => children.map(({ id }) => id)));
  }
  const files = nodes.flatMap(({ transfer }) => transfer?.files ?? []);
  for (const { id } of files)
    hashes[id] = await evaluate<string>(`(async () => {
      const request = await window.colanode.executeQuery({ type: 'file.download.request.get',
        id: '${id}', purpose: 'export', userId: '${userId}' });
      let response;
      while (!response || response.status === 429) {
        if (response) await new Promise((done) => setTimeout(done, 10_000));
        response = await fetch(request.url, { headers: request.headers, cache: 'no-store' });
      }
      if (!response.ok) throw new Error('A file answered ' + response.status);
      const hash = await crypto.subtle.digest('SHA-256', await response.arrayBuffer());
      return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    })()`);
  return { nodes, hashes, files };
};

/** The same text for the same content, whatever the ids are. */
const describeAll = ({
  nodes,
  hashes,
}: Awaited<ReturnType<typeof readAll>>) => {
  const names = new Map<string, string>();
  for (const { id, kind, name, transfer, fields } of nodes) {
    names.set(id, `${kind}:${name}`);
    for (const file of transfer?.files ?? [])
      names.set(file.id, `file:${file.name}`);
    for (const view of transfer?.views ?? [])
      names.set(view.id, `view:${view.name}`);
    for (const field of Object.values(fields ?? {})) {
      names.set(field.id, `field:${field.name}`);
      if ('options' in field)
        for (const option of Object.values(field.options ?? {}))
          names.set(option.id, `option:${option.name}`);
    }
  }
  const named = (value: unknown): unknown => {
    if (typeof value === 'string') return names.get(value) ?? value;
    if (Array.isArray(value)) return value.map(named);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined && item !== null)
        .map(([key, item]) => [names.get(key) ?? key, named(item)] as const)
        .sort(([a], [b]) => (a < b ? -1 : 1))
    );
  };
  return new Map(
    nodes.map((node) => [
      `${node.kind}:${node.name}`,
      named({
        nameField: node.nameField,
        fields: node.fields,
        values: node.values,
        children: node.children.map(({ id }) => id).sort(),
        body: Object.values(node.content?.blocks ?? {})
          .sort((a, b) => (a.index < b.index ? -1 : 1))
          .map(({ id, type, content, attrs }) => ({
            type,
            content,
            attrs,
            file: names.get(id),
          })),
        // They are shown by their index, and read in any order.
        views: node.transfer?.views
          ?.map((view) => ({
            id: view.id,
            name: view.name,
            layout: view.layout,
            groupBy: view.groupBy,
            index: view.index,
          }))
          .sort((a, b) => (a.index < b.index ? -1 : 1)),
        files: (node.transfer?.files ?? [])
          .map(({ id, name, size, mimeType }) => ({
            name,
            size,
            mimeType,
            hash: hashes[id],
          }))
          .sort((a, b) => (a.name < b.name ? -1 : 1)),
      }),
    ])
  );
};

const waiting = () => (existsSync(moves) ? readdirSync(moves) : []);
const begun = (id: string): number => {
  const path = join(moves, id, 'progress.json');
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).begun : 0;
};
const reach = (id: string, count: number) =>
  retry(() => assert(begun(id) >= count, `It is at ${begun(id)}.`), 180);
/** Hands the open page over, and begins with it on the server. */
const move = async () => {
  await app.click('.sidebar-row a, .sidebar-row, a', '引っ越す資料');
  await isEditable(true);
  await app.click('button', 'Page settings');
  await app.click('[role=menuitem]', 'Move to…');
  await app.click('[role=dialog] button', 'Server workspace…');
  await says('1 database', 60);
  await app.click('[role=dialog] button', 'Continue');
  await says('is being moved to a server workspace', 120);
  await isEditable(false);
  await retry(async () => {
    await thereSays('Who will be able to read it', 1);
    await thereSays('Only you.', 1);
  }, 180);
  const [id] = waiting();
  assert(id);
  return id;
};
/** Closes the page of the server at once, and not the library. */
const closeServer = async () => {
  await app.evaluate(
    `window.__TAURI__.core.invoke('test_close_server', { id: '${server}' })`
  );
  await app.until(IS_SEEN);
};
const count = () =>
  Number(sql(`select count(*) from nodes where type <> 'space'`));

const run = async () => {
  app = await startHere('試しの書庫');
  await app.click('input', 'Name of the new workspace');
  await app.type('試しの書庫');
  await app.click('button', 'Create');
  await app.click('button', 'Home options');
  await app.click('[role=menuitem]', 'Add page');
  await app.click('[role=dialog] input');
  await app.type('引っ越す資料');
  await app.click('[role=dialog] button[type=submit]');
  await app.until(`!document.querySelector('[role=dialog]')`);
  await isEditable(true);
  const { rootId, userId } = await here<{ rootId: string; userId: string }>(
    `(async () => {
      const [{ userId }] = await window.colanode.executeQuery({ type: 'workspace.list' });
      const [page] = await window.colanode.executeQuery({ type: 'node.list', userId, sorts: [],
        filters: [{ field: ['name'], operator: 'eq', value: '引っ越す資料' }] });
      return { rootId: page.id, userId };
    })()`
  );

  // Without a server that takes pages, nothing in the library changes.
  await app.click('button', 'Page settings');
  await app.click('[role=menuitem]', 'Move to…');
  await app.click('[role=dialog] button', 'Server workspace…');
  await says('Open the server in this app and sign in first.');
  await picture('move-unopened');
  await app.click('[role=dialog] button', 'Open the list of servers');
  await retry(async () =>
    assert(
      await app.inWindow(
        'servers/index.html',
        `!!window.show && document.querySelector('form').checkVisibility()`
      )
    )
  );
  await app.inWindow(
    'servers/index.html',
    `document.querySelector('#address').value = '${origin}';
     document.querySelector('form button').click()`
  );
  const known = () =>
    JSON.parse(readFileSync(join(servers, 'servers.json'), 'utf8')).servers[0];
  server = await retry(() => known().id as string);
  await retry(async () => assert.equal(await there('location.origin'), origin));
  await retry(async () => assert(await there('!!window.colanode?.init')));
  await sleep(2000);
  assert.equal(known().receives, undefined);
  await says('Open the server in this app and sign in first.');

  const email = `person-${Date.now()}@example.com`;
  const shared = await there<{ userId: string; workspaceId: string }>(
    `(async () => {${API}
      const servers = await api.executeQuery({ type: 'server.list' });
      const server = servers.find((item) => location.host === item.domain)
        ?? (await run({ type: 'server.create', url: '${origin}/config' })).server;
      await fetch('/client/v1/auth/email/register', { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
          name: 'Test Person', email: '${email}', password: 'only-for-this-test' }) });
      const login = await run({ type: 'email.login', server: server.domain,
        email: '${email}', password: 'only-for-this-test' });
      const made = await run({ type: 'workspace.create', name: 'Shared', description: '',
        accountId: login.account.id, avatar: null });
      return { userId: made.userId, workspaceId: made.id };
    })()`
  );
  await there(`void (location.href = '/${shared.workspaceId}')`).catch(
    () => {}
  );
  await retry(() => assert.equal(known().receives, 'yes'), 60);
  // The library notices by itself, and goes on with what it would move.
  await says('1 page');
  await app.press('Escape', 'Escape', 27);
  await app.until(`!document.querySelector('[role=dialog]')`);
  const empty = count();

  const truth = await fill(rootId, userId);
  const before = await readAll(here, userId, rootId);
  assert.equal(before.nodes.length, truth.nodes);
  assert.deepEqual(
    new Map(before.files.map(({ id, name }) => [name, before.hashes[id]])),
    truth.files
  );
  assert.equal(
    before.nodes.filter(
      ({ content }) => Object.keys(content?.blocks ?? {}).length > 0
    ).length,
    truth.bodies
  );
  const expected = describeAll(before);
  assert.equal(expected.size, truth.nodes, 'Every name is there once.');
  console.log(
    `in the library: ${truth.nodes} pages and rows, ${truth.bodies} bodies, ${truth.files.size} files`
  );

  const part = (share: number) => Math.floor(truth.nodes * share);
  // Cancelled on the server after part of it was there.
  const first = await move();
  await pictureThere('move-choose');
  await clickThere('Move');
  await reach(first, part(0.25));
  await retry(() => assert(count() > empty), 300);
  await pictureThere('move-running');
  await clickThere('Cancel the move');
  await isEditable(true, 60);
  await retry(() => assert.deepEqual(waiting(), []), 180);
  await retry(() => assert.equal(count(), empty), 60);
  console.log('cancelled on the server: nothing is left there');

  // Cancelled in the library while the app that writes is closed.
  const second = await move();
  await clickThere('Move');
  await reach(second, part(0.25));
  await closeServer();
  await app.click('button', 'Cancel the move');
  await says('was not moved', 60);
  await isEditable(true);
  // The other app is opened for what is left.
  await retry(() => assert.deepEqual(waiting(), []), 180);
  await retry(() => assert.equal(count(), empty), 60);
  console.log('cancelled in the library: nothing is left on the server');
  assert.deepEqual(describeAll(await readAll(here, userId, rootId)), expected);

  // Cut off, then closed, and it goes on by itself.
  const third = await move();
  await clickThere('Move');
  await reach(third, part(0.25));
  compose('stop web');
  await sleep(20_000);
  assert.deepEqual(waiting(), [third]);
  await isEditable(false);
  await pictureThere('move-cut-off');
  compose('start web');
  await reach(third, part(0.5));
  console.log('cut off: it went on by itself');
  await closeServer();
  await sleep(2000);
  await isEditable(false);
  await app.click('button', 'Show');
  await reach(third, part(0.75));
  const copy = join(folder, 'copy');
  cpSync(join(moves, third), copy, { recursive: true });
  await thereSays('Everything is here.', 3_600);
  await pictureThere('move-received');
  await says('It is in the trash here.', 30);
  await picture('move-arrived');
  await retry(() => assert.deepEqual(waiting(), []));
  console.log('closed: it went on after it was opened');

  const find = () =>
    there<
      string[]
    >(`(async () => (await window.colanode.executeQuery({ type: 'node.list',
      userId: '${shared.userId}', sorts: [],
      filters: [{ field: ['name'], operator: 'eq', value: '引っ越す資料' }] })).map(({ id }) => id))()`);
  const [arrived, ...others] = await find();
  assert.deepEqual(others, []);
  const check = async () => {
    const after = await readAll(there, shared.userId, arrived!);
    const found = describeAll(after);
    assert.equal(after.nodes.length, truth.nodes);
    assert.equal(after.files.length, truth.files.size);
    for (const [name, item] of expected)
      assert.deepEqual(found.get(name), item, name);
    assert.equal(found.size, expected.size);
  };
  await check();
  const total = count();
  console.log('everything is on the server as it was in the library');

  // The same one again: as it was in the middle, and as if it had never begun.
  for (const isNew of [false, true]) {
    if (isNew) rmSync(join(copy, 'progress.json'));
    cpSync(copy, join(moves, third), { recursive: true });
    // Reloading makes the page look for it.
    await there('void location.reload()').catch(() => {});
    if (isNew) await clickThere('Move', 60);
    await retry(
      () => assert(existsSync(join(moves, third, 'result.json'))),
      3_600
    );
    assert.equal(count(), total);
    assert.equal((await find()).length, 1);
    rmSync(join(moves, third), { recursive: true });
  }
  await check();
  console.log('moved again: nothing is there twice');

  const change = process.env.TSUZUNOWA_STACK_WEB;
  if (!change) return;
  await app.click('button', 'Home options');
  await app.click('[role=menuitem]', 'Add page');
  await app.click('[role=dialog] input');
  await app.type('残るページ');
  await app.click('[role=dialog] button[type=submit]');
  await app.until(`!document.querySelector('[role=dialog]')`);
  for (const [kind, reason] of [
    ['outdated', 'The server has to be updated'],
    ['on-demand', 'The server shows pages without keeping them'],
  ] as const) {
    await isEditable(true);
    await app.click('button', 'Page settings');
    await app.click('[role=menuitem]', 'Move to…');
    await app.click('[role=dialog] button', 'Server workspace…');
    await says('1 page', 60);
    await closeServer();
    execSync(`${change} ${kind}`, { stdio: 'ignore' });
    await app.click('[role=dialog] button', 'Continue');
    // The web app of before may be shown once more, from this device.
    await retry(async () => {
      if (known().receives === kind) return;
      await there('void location.reload()').catch(() => {});
      await sleep(15_000);
      assert.equal(known().receives, kind);
    }, 120);
    await says('was not moved. You can change it here again.');
    await says(reason);
    await isEditable(true);
    assert.deepEqual(waiting(), []);
    await picture(`move-${kind}`);
    execSync(`${change} current`, { stdio: 'ignore' });
    await retry(async () => {
      if (known().receives === 'yes') return;
      await there('void location.reload()').catch(() => {});
      await sleep(15_000);
      assert.equal(known().receives, 'yes');
    }, 120);
    console.log(`${kind}: the page can be changed in the library again`);
  }
};

const PASSWORD = 'only-for-this-test';
/** Asks the server without an app, as an administrator does elsewhere. */
const enter = async (email: string) => {
  const post = async (path: string, body?: object, token?: string) => {
    const response = await fetch(`${origin}/client/v1/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: {
        ...(body && { 'Content-Type': 'application/json' }),
        ...(token && { Authorization: `Bearer ${token}` }),
      },
      body: body && JSON.stringify(body),
    });
    const text = await response.text();
    assert(response.ok, `${path} answered ${response.status}: ${text}`);
    return text ? JSON.parse(text) : null;
  };
  await post('auth/email/register', {
    name: 'Test Person',
    email,
    password: PASSWORD,
  });
  return {
    signIn: async () => {
      const login = await post('auth/email/login', {
        email,
        password: PASSWORD,
        platform: 'test',
        version: '0.0.0',
      });
      return (path: string, body?: object) =>
        post(`accounts/${path}`, body, login.token);
    },
  };
};

/** Moves the library as a whole, to a server where that is approved first. */
const runWorkspace = async () => {
  app = await startHere('引っ越す書庫');
  await app.click('input', 'Name of the new workspace');
  await app.type('引っ越す書庫');
  await app.click('button', 'Create');
  await app.click('button', 'Home options');
  await app.click('[role=menuitem]', 'Add page');
  await app.click('[role=dialog] input');
  await app.type('引っ越す資料');
  await app.click('[role=dialog] button[type=submit]');
  await app.until(`!document.querySelector('[role=dialog]')`);
  await isEditable(true);
  const list = (
    evaluate: Evaluate,
    userId: string,
    field: string,
    value: string
  ) =>
    evaluate<{ id: string; collaborators?: object; visibility?: string }[]>(
      `window.colanode.executeQuery({ type: 'node.list', userId: '${userId}', sorts: [],
        filters: [{ field: ['${field}'], operator: 'eq', value: '${value}' }] })`
    );
  const userId = await here<string>(
    `window.colanode.executeQuery({ type: 'workspace.list' }).then(([{ userId }]) => userId)`
  );
  const [root] = await list(here, userId, 'name', '引っ越す資料');
  const truth = await fill(root!.id, userId);
  const workId = generateId(IdType.Space);
  const otherId = generateId(IdType.Page);
  await here(`(async () => {${API}
    const create = (nodeId, attributes) =>
      run({ type: 'node.create', userId: '${userId}', nodeId, attributes });
    await create('${workId}', { type: 'space', name: '仕事', description: '仕事の説明',
      visibility: 'private', collaborators: { '${userId}': 'admin' } });
    await create('${otherId}', { type: 'page', name: '別の場所', parentId: '${workId}' });
  })()`);
  const nodes = truth.nodes + 3;
  const before = [
    describeAll(await readAll(here, userId, root!.id)),
    describeAll(await readAll(here, userId, otherId)),
  ];
  console.log(`in the library: ${nodes} spaces, pages and rows`);

  // A server that has not said yet that it takes them.
  const press = async () => {
    await app.click('button', 'Device workspace');
    await app.click('button', 'Move to a server…');
  };
  await press();
  await says('Open the server in this app and sign in first.');
  await app.click('[role=dialog] button', 'Open the list of servers');
  await retry(async () =>
    assert(
      await app.inWindow(
        'servers/index.html',
        `!!window.show && document.querySelector('form').checkVisibility()`
      )
    )
  );
  await app.inWindow(
    'servers/index.html',
    `document.querySelector('#address').value = '${origin}';
     document.querySelector('form button').click()`
  );
  const known = () =>
    JSON.parse(readFileSync(join(servers, 'servers.json'), 'utf8')).servers[0];
  server = await retry(() => known().id as string);
  await retry(async () => assert.equal(await there('location.origin'), origin));
  await retry(async () => assert(await there('!!window.colanode?.init')));
  await sleep(2000);

  const adminEmail = `admin-${Date.now()}@example.com`;
  const administrator = await enter(adminEmail);
  compose(
    `exec -T server node apps/server/dist/server-operators.js add ${adminEmail}`
  );
  const decide = await administrator.signIn();
  const requests = async () =>
    (await decide('server-administration/workspace-requests')).items as {
      id: string;
      name: string;
      purpose: string;
      contents: object;
      account: { email: string };
    }[];
  const email = `person-${Date.now()}@example.com`;
  await enter(email);
  const signIn = () =>
    there<string>(`(async () => {${API}
      const servers = await api.executeQuery({ type: 'server.list' });
      const server = servers.find((item) => location.host === item.domain)
        ?? (await run({ type: 'server.create', url: '${origin}/config' })).server;
      const login = await run({ type: 'email.login', server: server.domain,
        email: '${email}', password: '${PASSWORD}' });
      return login.account.id;
    })()`);
  const accountId = await signIn();
  // This person has no workspace on the server, and may not create one.
  await there(`void (location.href = '/')`).catch(() => {});
  await retry(() => assert.equal(known().workspaces, true), 60);
  await app.back();
  await app.press('Escape', 'Escape', 27);
  await sleep(500);
  // What the mark says is still open below it.
  await app.press('Escape', 'Escape', 27);
  await app.until(`!document.querySelector('[role=dialog]')`);
  const counts = () =>
    sql(
      'select (select count(*) from workspaces), (select count(*) from nodes)'
    );
  const empty = counts();

  const ask = async (purpose: string) => {
    await retry(
      async () =>
        assert(
          await there(
            `document.querySelector('section[aria-label^="Move of "]')?.innerText.includes('What is it for?')`
          )
        ),
      60
    );
    await there(`(() => {
      const label = [...${MOVE_THERE}.querySelectorAll('label')]
        .find((item) => item.textContent === 'What is it for?');
      const input = document.getElementById(label.htmlFor);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
        .call(input, '${purpose}');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await clickThere('Ask');
    await thereSays('Waiting for a server administrator', 30);
    const [request, ...others] = await requests();
    assert.deepEqual(others, []);
    assert.equal(request!.purpose, purpose);
    return request!;
  };
  const decideOn = (id: string, action: string, reason?: string) =>
    decide(
      `server-administration/workspace-requests/${id}/${action}`,
      reason ? { reason } : {}
    );

  await press();
  const asked = await ask('撮影の準備を皆で見る');
  await pictureThere('workspace-asked');
  assert.equal(asked.name, '引っ越す書庫');
  assert.equal(asked.account.email, email);
  assert.partialDeepStrictEqual(asked.contents, {
    sourceId: await here<string>(
      `window.colanode.executeQuery({ type: 'workspace.list' }).then(([{ workspaceId }]) => workspaceId)`
    ),
    items: nodes,
    files: truth.files.size,
  });
  await isEditable(true);
  const [first] = waiting();
  assert.deepEqual(readdirSync(join(moves, first!)).sort(), [
    'target.json',
    'workspace.json',
  ]);
  await decideOn(asked.id, 'return', '何人で使いますか');
  await thereSays('何人で使いますか', 60);
  const again = await ask('4人で使います');
  await decideOn(again.id, 'approve');
  // The same button leads to the same place.
  await press();
  await thereSays('It was approved.', 60);
  await pictureThere('workspace-approved');
  assert.equal(counts(), empty);
  await isEditable(true);
  console.log('asked, returned, asked again and approved');

  const start = async () => {
    await clickThere('Move', 60);
    await says('This workspace is being moved to', 60);
    await isEditable(false);
    const [id] = waiting();
    return id!;
  };
  const part = (share: number) => Math.floor(nodes * share);
  // Cancelled in the library while the app that writes is closed.
  assert.equal(await start(), first);
  await reach(first!, part(0.25));
  await picture('workspace-moving');
  await pictureThere('workspace-moving-server');
  await closeServer();
  await app.click('button', 'Cancel the move');
  await says('This workspace was not moved', 60);
  await isEditable(true);
  await retry(() => assert.deepEqual(waiting(), []), 180);
  await retry(() => assert.equal(counts(), empty), 60);
  console.log('cancelled in the library: nothing is left on the server');

  // The approval still holds. This time an administrator stops the move.
  await press();
  await thereSays('It was approved.', 60);
  const second = await start();
  assert.notEqual(second, first);
  await reach(second, part(0.25));
  await decideOn(again.id, 'revoke', '容量を見直します');
  await thereSays('容量を見直します', 180);
  await pictureThere('workspace-stopped');
  await retry(() => assert.equal(counts(), empty), 60);
  await isEditable(false);
  await clickThere('Cancel the move');
  await isEditable(true, 60);
  await retry(() => assert.deepEqual(waiting(), []), 60);
  console.log('stopped by an administrator: it can be changed here again');

  await press();
  await thereSays('容量を見直します', 60);
  const last = await ask('もう一度お願いします');
  await decideOn(last.id, 'approve');
  await press();
  await thereSays('It was approved.', 60);
  const third = await start();
  await reach(third, part(0.2));
  compose('stop web');
  await sleep(20_000);
  assert.deepEqual(waiting(), [third]);
  await isEditable(false);
  compose('start web');
  await reach(third, part(0.4));
  console.log('cut off: it went on by itself');
  await closeServer();
  await sleep(2000);
  await app.click('button', 'Show');
  await reach(third, part(0.6));
  console.log('closed: it went on after it was opened');
  await there(`(async () => {${API}
    await run({ type: 'account.logout', accountId: '${accountId}' });
  })()`).catch(() => {});
  await sleep(5000);
  const stood = begun(third);
  await sleep(10_000);
  assert(begun(third) - stood <= 1, 'It went on without the account.');
  await isEditable(false);
  assert.equal(await signIn(), accountId);
  await there(`void (location.href = '/')`).catch(() => {});
  await reach(third, part(0.8));
  console.log('signed out and in: it went on');

  await thereSays('Everything is here.', 3_600);
  await pictureThere('workspace-received');
  await says('Kept here until', 60);
  await picture('workspace-trash');
  await clickThere('Open').catch(() => {});
  const arrived = await retry(async () => {
    const found = await there<{ userId: string; name: string }[]>(
      `window.colanode.executeQuery({ type: 'workspace.list' })`
    );
    assert.equal(found.length, 1);
    return found[0]!;
  }, 60);
  assert.equal(arrived.name, '引っ越す書庫');
  const spaces = await retry(async () => {
    const found = await list(there, arrived.userId, 'type', 'space');
    assert.equal(found.length, 2);
    return found;
  }, 60);
  for (const { visibility, collaborators } of spaces) {
    assert.equal(visibility, 'private');
    assert.deepEqual(collaborators, { [arrived.userId]: 'admin' });
  }
  for (const [at, name] of ['引っ越す資料', '別の場所'].entries()) {
    const [page, ...others] = await retry(async () => {
      const found = await list(there, arrived.userId, 'name', name);
      assert(found.length > 0, `${name} is not there.`);
      return found;
    }, 60);
    assert.deepEqual(others, []);
    const after = describeAll(await readAll(there, arrived.userId, page!.id));
    assert.equal(after.size, before[at]!.size);
    for (const [name, item] of before[at]!)
      assert.deepEqual(after.get(name), item, name);
  }
  assert.equal(
    Number(sql('select count(*) from nodes')),
    Number(empty.split('|')[1]) + nodes + truth.files.size + 2
  );
  await there(`void (location.href = '/workspace/${arrived.userId}')`).catch(
    () => {}
  );
  await sleep(4000);
  await pictureThere('workspace-on-the-server');
  console.log('everything is on the server as it was in the library');

  await app.evaluate('void location.reload()').catch(() => {});
  await says('Kept here until', 60);
  await retry(() => assert.deepEqual(waiting(), []));
};

let failure: unknown;
try {
  await (process.env.WHOLE ? runWorkspace() : run());
} catch (error) {
  failure = error;
  await Promise.resolve(picture('move-failure')).catch(() => {});
  await pictureThere('move-failure-server').catch(() => {});
}
if (app?.problems.length) console.log('reported by the page:', app.problems);
await app?.kill();
console.log(failure ?? 'passed');
if (!failure) {
  // The web views need a moment to let go of their files.
  await sleep(3000);
  rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
} else console.log(folder);
process.exit(failure ? 1 : 0);
