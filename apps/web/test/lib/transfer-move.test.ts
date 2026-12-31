import { beforeEach, describe, expect, it } from 'vitest';

import { UploadStatus } from '@colanode/client/types';
import {
  generateId,
  IdType,
  type NodeAttributes,
  type RichTextContent,
} from '@colanode/core';
import { applyTransfer } from '@colanode/ui/lib/transfer/apply';
import {
  beginMove,
  carryOutMove,
  MoveProblemError,
  planMove,
  removeMove,
} from '@colanode/ui/lib/transfer/move';
import {
  readMoveFile,
  readMoveProgress,
  type MoveProgress,
} from '@colanode/ui/lib/transfer/moves';
import { planTransfer } from '@colanode/ui/lib/transfer/plan';
import { readTransfer } from '@colanode/ui/lib/transfer/read';

import { FakeLibraryMoves } from '../helpers/library-moves';
import { buildSource } from '../helpers/transfer-source';
import { TransferWorkspace } from '../helpers/transfer-workspace';

let source: TransferWorkspace;
let target: TransferWorkspace;
let root: string;
let moves: FakeLibraryMoves;
const bob = { id: generateId(IdType.User), name: 'Bob', email: 'b@x.test' };

const page = (parentId: string, name: string) =>
  source.create(IdType.Page, { type: 'page', parentId, name });

type Leaf = { text: string; href?: string };
const writeBody = (id: string, lines: Leaf[], files: string[] = []) => {
  const blocks: RichTextContent['blocks'] = {};
  lines.forEach(({ text, href }, position) => {
    const block = generateId(IdType.Block);
    blocks[block] = {
      id: block,
      type: 'paragraph',
      parentId: id,
      index: `a${position}`,
      content: [
        {
          type: 'text',
          text,
          ...(href && { marks: [{ type: 'link', attrs: { href } }] }),
        },
      ],
    };
  });
  files.forEach((file, position) => {
    blocks[file] = {
      id: file,
      type: 'file',
      parentId: id,
      index: `b0${position}`,
    };
  });
  source.setBody(id, blocks);
};

beforeEach(async () => {
  source = new TransferWorkspace('old', 'http://tauri.localhost', [bob]);
  target = new TransferWorkspace('new', 'https://new.example.test');
  const other = page('space', 'Stays behind');
  root = page('space', 'Notes');
  const photo = source.addFile(root, 'photo.bin', 'photo bytes');
  writeBody(
    root,
    [
      { text: 'Hello' },
      { text: 'other', href: `http://tauri.localhost/old/${other}` },
    ],
    [photo]
  );
  for (const name of ['One', 'Two'])
    writeBody(page(root, name), [{ text: name }]);
  const [status, owner, open] = [
    generateId(IdType.Field),
    generateId(IdType.Field),
    generateId(IdType.SelectOption),
  ];
  const database = source.create(IdType.Database, {
    type: 'database',
    parentId: root,
    name: 'Tasks',
    fields: {
      [status]: {
        id: status,
        type: 'select',
        name: 'Status',
        index: 'a0',
        options: {
          [open]: { id: open, name: 'Open', color: 'red', index: 'a0' },
        },
      },
      // Nobody here is this person, so the name goes to a column of its own.
      [owner]: { id: owner, type: 'collaborator', name: 'Owner', index: 'a1' },
    },
  });
  source.create(IdType.DatabaseView, {
    type: 'database_view',
    parentId: database,
    name: 'All',
    layout: 'table',
    index: 'a0',
  } as NodeAttributes);
  for (const name of ['Row 1', 'Row 2'])
    writeBody(
      source.create(IdType.Record, {
        type: 'record',
        parentId: database,
        databaseId: database,
        name,
        fields: {
          [status]: { type: 'string', value: open },
          [owner]: { type: 'string_array', value: [bob.id] },
        },
      }),
      [{ text: `About ${name}` }]
    );
  moves = new FakeLibraryMoves((await source.export(root)).bytes);
  target.connect();
});

const named = (name: string) =>
  [...target.nodes.values()].filter(
    (node) => 'name' in node && node.name === name
  );

const begin = async () =>
  beginMove(readTransfer(await readMoveFile(moves, moves.move)), moves.move, {
    userId: 'me',
    workspaceId: target.id,
    parentId: 'space',
    people: { [bob.id]: null },
  });

/** Does what the screen does after a start: reads what was noted, goes on. */
const run = async (signal?: AbortSignal) => {
  if (!moves.progress)
    await moves.writeProgress(moves.move.id, JSON.stringify(await begin()));
  return carryOutMove(
    {
      moves,
      move: moves.move,
      accountId: 'account',
      progress: (await readMoveProgress(moves, moves.move.id))!,
      signal,
    },
    readTransfer(await readMoveFile(moves, moves.move))
  );
};
const everything = () =>
  JSON.stringify([
    [...target.nodes].map(([id, node]) => [id, { ...node, version: null }]),
    [...target.bodies],
  ]);

describe('the import of a file as it was before moves', () => {
  it('leaves two copies when it is stopped half way and started again', async () => {
    const archive = readTransfer(await readMoveFile(moves, moves.move));
    const start = async (stopAt: number) => {
      const controller = new AbortController();
      const plan = planTransfer(archive.manifest, {
        parentId: 'space',
        workspaceId: target.id,
        people: new Map(),
        existing: new Set(),
      });
      return applyTransfer(archive, plan, {
        userId: 'me',
        accountId: 'account',
        signal: controller.signal,
        onProgress: (done) => done === stopAt && controller.abort(),
      });
    };
    await start(2);
    await start(-1);
    expect(named('Notes')).toHaveLength(2);
    expect(named('One')).toHaveLength(2);
    expect(named('Two')).toHaveLength(1);
  });
});

describe('a move', () => {
  it('says that it arrived once everything is there', async () => {
    expect(await run()).toBe('received');
    expect(moves.received).toMatchObject({
      sha256: moves.move.sha256,
      workspaceId: 'new',
    });
    // Every page, database and row, and nothing else.
    expect(Object.keys(moves.received!.nodes)).toHaveLength(6);
    for (const [from, to] of Object.entries(moves.received!.nodes))
      expect(target.nodes.get(to)).toMatchObject({
        name: (source.nodes.get(from) as { name: string }).name,
      });
    expect(JSON.stringify([...target.bodies])).not.toContain('tauri.localhost');
  });

  it('finds everything a page and a database can hold the same', async () => {
    const { source, root } = buildSource();
    moves = new FakeLibraryMoves((await source.export(root)).bytes);
    target.connect();
    expect(await run()).toBe('received');
    expect(target.nodes.size).toBeGreaterThan(20);
  });

  it('comes to the same result wherever it is cut off', async () => {
    const ids = planMove(
      readTransfer(await readMoveFile(moves, moves.move)).manifest,
      moves.move.id,
      await begin()
    ).items.map((item) => item.id);
    await run();
    const whole = JSON.parse(everything());
    expect(whole[0].filter(([id]: [string]) => ids.includes(id))).toHaveLength(
      6
    );
    const calls = 30;
    let reached = 0;
    for (let stopAt = 1; stopAt <= calls; stopAt++) {
      target = new TransferWorkspace('new', 'https://new.example.test');
      moves = new FakeLibraryMoves(await readMoveFile(moves, moves.move));
      const execute = target.connect();
      const answer = execute.getMockImplementation()!;
      let count = 0;
      // The window closes before or after a call took effect.
      const after = stopAt % 2 === 0;
      execute.mockImplementation(async (input) => {
        if (['page.share', 'file.ahead.fetch'].includes(String(input.type)))
          return answer(input);
        if (++count === Math.ceil(stopAt / 2)) {
          if (after) await answer(input);
          reached++;
          return new Promise(() => {});
        }
        return answer(input);
      });
      void run();
      await new Promise((resolve) => setTimeout(resolve, 60));
      if (moves.result === null) {
        target.connect();
        expect(await run()).toBe('received');
      }
      expect(
        JSON.parse(everything())[0]
          .map(([id]: [string]) => id)
          .sort()
      ).toEqual(whole[0].map(([id]: [string]) => id).sort());
      expect(Object.fromEntries(JSON.parse(everything())[1])).toEqual(
        Object.fromEntries(whole[1])
      );
    }
    expect(reached).toBeGreaterThan(20);
  });

  it('does not write twice what only the server still has', async () => {
    const controller = new AbortController();
    const execute = target.connect();
    const answer = execute.getMockImplementation()!;
    execute.mockImplementation(async (input) => {
      const result = await answer(input);
      if (input.type === 'document.update') controller.abort();
      return result;
    });
    await expect(run(controller.signal)).rejects.toThrow();
    const again = target.connect();
    const query = window.colanode.executeQuery;
    window.colanode.executeQuery = (async (input: { type: string }) =>
      input.type === 'document.get'
        ? null
        : query(input as never)) as typeof query;
    expect(await run()).toBe('received');
    const rootId = moves.received!.nodes[root];
    expect(
      again.mock.calls.filter(
        ([input]) =>
          input.type === 'document.update' && input.documentId === rootId
      )
    ).toHaveLength(0);
  });

  it('asks nothing again about what was finished before a cut-off', async () => {
    const execute = target.connect();
    const query = window.colanode.executeQuery;
    window.colanode.executeQuery = (async (input: { type: string }) => {
      if (input.type === 'account.unsent.changes')
        throw new Error('The window closed.');
      return query(input as never);
    }) as typeof query;
    await expect(run()).rejects.toThrow('The window closed.');
    // As after many more pages, all written, and all but the last checked.
    const progress = (await readMoveProgress(moves, moves.move.id))!;
    await moves.writeProgress(
      moves.move.id,
      JSON.stringify({ ...progress, begun: 1_000, checked: 5 })
    );
    execute.mockClear();
    const asked: string[] = [];
    window.colanode.executeQuery = (async (input: { type: string }) => {
      asked.push(input.type);
      return input.type === 'document.get' ? null : query(input as never);
    }) as typeof query;
    expect(await run()).toBe('received');
    expect(asked).not.toContain('document.presence');
    expect(
      execute.mock.calls.filter(
        ([input]) =>
          input.type === 'page.share' || input.type.endsWith('.update')
      )
    ).toHaveLength(1);
  });

  it('waits when the server cannot say whether the text is there', async () => {
    const isCancelled = moves.isCancelled;
    let asked = 0;
    moves.isCancelled = async () => {
      if (++asked === 2) throw new Error('The window closed.');
      return isCancelled();
    };
    await expect(run()).rejects.toThrow('The window closed.');
    // This device lost the text before it knew whether it was sent.
    target.bodies.clear();
    const query = window.colanode.executeQuery;
    window.colanode.executeQuery = (async (input: { type: string }) =>
      input.type === 'document.presence'
        ? 'unavailable'
        : query(input as never)) as typeof query;
    const failure = await run().catch((cause: unknown) => cause);
    expect(failure).toBeInstanceOf(Error);
    // Nobody has to do anything about it.
    expect(failure).not.toBeInstanceOf(MoveProblemError);
    expect(moves.result).toBeNull();
  });

  it.each([
    ['text', () => target.bodies.delete([...target.bodies.keys()][1]!), 'text'],
    [
      'a value',
      () => {
        const [id, row] = [...target.nodes].find(
          ([, node]) => node.type === 'record'
        )!;
        target.nodes.set(id, { ...row, fields: {} } as NodeAttributes);
      },
      'values',
    ],
    [
      'a column',
      () => {
        const [id, node] = [...target.nodes].find(
          ([, item]) => item.type === 'database'
        )!;
        target.nodes.set(id, { ...node, fields: {} } as NodeAttributes);
      },
      'columns',
    ],
    [
      'a view',
      () => {
        const [id] = [...target.nodes].find(
          ([, node]) => node.type === 'database_view'
        )!;
        target.nodes.delete(id);
      },
      'view',
    ],
    [
      'a page',
      () => {
        const [id] = [...target.nodes].find(
          ([, node]) => 'name' in node && node.name === 'Two'
        )!;
        target.nodes.delete(id);
      },
      'not on the server',
    ],
    [
      'the content of an attachment',
      () => {
        const [id] = [...target.nodes].find(
          ([, node]) => node.type === 'file'
        )!;
        target.bytes.set(id, new TextEncoder().encode('other bytes'));
      },
      'photo.bin',
    ],
  ])(
    'does not say that it arrived when %s is not',
    async (_, spoil, reason) => {
      const query = window.colanode.executeQuery;
      window.colanode.executeQuery = (async (input: { type: string }) => {
        if (input.type === 'account.unsent.changes') spoil();
        return query(input as never);
      }) as typeof query;
      const failure = await run().catch((cause: unknown) => cause);
      expect(failure).toBeInstanceOf(MoveProblemError);
      expect((failure as Error).message).toContain(reason);
      expect(moves.result).toBeNull();
    }
  );

  it('names an attachment the server did not take, and sends it again', async () => {
    const query = window.colanode.executeQuery;
    window.colanode.executeQuery = (async (input: { type: string }) => {
      const answer = await query(input as never);
      return input.type === 'upload.list'
        ? (answer as { status: UploadStatus }[]).map((upload) => ({
            ...upload,
            status: UploadStatus.Failed,
            errorMessage: 'No room left.',
          }))
        : answer;
    }) as typeof query;
    const failure = await run().catch((cause: unknown) => cause);
    expect((failure as Error).message).toContain('photo.bin');
    expect((failure as Error).message).toContain('No room left.');
    window.colanode.executeQuery = query;
    expect(await run()).toBe('received');
  });

  it('removes what it wrote when it is cancelled', async () => {
    const writeProgress = moves.writeProgress;
    moves.writeProgress = async (id, text) => {
      await writeProgress(id, text);
      if ((JSON.parse(text) as MoveProgress).begun > 0)
        // The next page still goes out before anybody looks again.
        await moves.cancel();
    };
    expect(await run()).toBe('cancelled');
    expect(target.nodes.size).toBe(0);
    expect(moves.cleaned).toBe(true);
  });

  it('removes it later without the file, once this device knows of it', async () => {
    const isCancelled = moves.isCancelled;
    let asked = 0;
    moves.isCancelled = async () => {
      if (++asked === 4) throw new Error('The window closed.');
      return isCancelled();
    };
    await expect(run()).rejects.toThrow('The window closed.');
    await moves.cancel();
    const progress = (await readMoveProgress(moves, moves.move.id))!;
    const context = {
      moves,
      move: moves.move,
      accountId: 'account',
      progress,
    };
    const query = window.colanode.executeQuery;
    window.colanode.executeQuery = (async (input: { type: string }) =>
      input.type === 'node.list' ? [] : query(input as never)) as typeof query;
    await expect(removeMove(context)).rejects.toThrow('on its way');
    expect(moves.cleaned).toBe(false);
    window.colanode.executeQuery = query;
    await removeMove(context);
    expect(target.nodes.size).toBe(0);
    expect(moves.cleaned).toBe(true);
  });

  it('keeps what somebody else added when it is cancelled', async () => {
    const isCancelled = moves.isCancelled;
    let asked = 0;
    moves.isCancelled = async () => {
      if (++asked === 3) {
        const [id] = [...target.nodes].find(
          ([, node]) => node.type === 'page'
        )!;
        target.create(IdType.Page, {
          type: 'page',
          parentId: id,
          name: 'From somebody else',
        });
        await moves.cancel();
      }
      return isCancelled();
    };
    await expect(run()).rejects.toThrow('From somebody else');
    expect(moves.cleaned).toBe(false);
    expect(named('From somebody else')).toHaveLength(1);
  });

  it('refuses a file that is not the one the library wrote', async () => {
    const readFile = moves.readFile;
    moves.readFile = async (id, offset, length) =>
      (await readFile(id, offset, length)).slice(1);
    await expect(readMoveFile(moves, moves.move)).rejects.toThrow(
      'not complete'
    );
  });
});
