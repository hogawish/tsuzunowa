import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { expect, it, vi, afterEach } from 'vitest';

import { generateId, IdType } from '@colanode/core';
import { applyTransfer } from '@colanode/ui/lib/transfer/apply';
import type { TransferManifest } from '@colanode/ui/lib/transfer/format';
import { summarizeNotes } from '@colanode/ui/lib/transfer/messages';
import { convertOneNote } from '@colanode/ui/lib/transfer/onenote';
import { planTransfer, previewBodies } from '@colanode/ui/lib/transfer/plan';
import { readTransfer } from '@colanode/ui/lib/transfer/read';

import { TransferWorkspace } from '../helpers/transfer-workspace';

// These are converter outputs built from synthetic notes, with no original
// OneNote binaries, account identifiers, or original OneNote URLs.
const fixture = (name: string) =>
  new Uint8Array(
    readFileSync(resolve('test', 'fixtures', 'onenote', `${name}.zip`))
  );

afterEach(() => vi.unstubAllGlobals());

it.each(['personal', 'company', 'indent'])(
  'previews and imports the desktop output for %s',
  async (name) => {
    const data = fixture(name);
    const ask = vi.fn(async (request: { op: string }) => {
      switch (request.op) {
        case 'oneZip':
          return 'token';
        case 'oneStatus':
          return data.length;
        case 'oneRead':
          return data.buffer;
      }
    });
    vi.stubGlobal('tsuzunowaOneNote', ask);
    const bytes = await convertOneNote(
      false,
      new AbortController().signal,
      vi.fn()
    );
    expect(ask).toHaveBeenLastCalledWith({ op: 'oneClose', id: 'token' });
    const workspace = new TransferWorkspace(
      generateId(IdType.Workspace),
      'https://target.example.test'
    );
    workspace.connect();
    const archive = readTransfer(bytes!);
    const plan = makePlan(archive, workspace.id);
    if (name === 'indent')
      expect(summarizeNotes(plan.notes)[0]?.places).toContain(
        'Nested · Outline indentation'
      );
    const result = await applyTransfer(archive, plan, {
      userId: 'me',
      accountId: 'account',
    });
    expect(result.failures).toEqual([]);
    expect(workspace.children('space', 'page')).toHaveLength(1);
  }
);

it.each(['stop', 'oversize', 'broken'])(
  'releases the native job after %s',
  async (reason) => {
    const controller = new AbortController();
    const ask = vi.fn(async ({ op }: { op: string }) => {
      if (op === 'oneFolder') return 'token';
      if (op === 'oneStatus') {
        if (reason === 'stop') controller.abort();
        if (reason === 'broken')
          throw new Error('No readable OneNote sections.');
        return reason === 'oversize' ? 577 * 1024 * 1024 : 1;
      }
    });
    vi.stubGlobal('tsuzunowaOneNote', ask);
    await expect(
      convertOneNote(true, controller.signal, vi.fn())
    ).rejects.toThrow();
    expect(ask).toHaveBeenLastCalledWith({ op: 'oneClose', id: 'token' });
    expect(ask.mock.calls.some(([req]) => req.op === 'oneRead')).toBe(false);
  }
);

const makePlan = (
  archive: ReturnType<typeof readTransfer>,
  workspaceId: string
) =>
  planTransfer(archive.manifest, {
    parentId: 'space',
    workspaceId,
    people: new Map(),
    existing: new Set(),
  });

it.each([
  ['personal', ['Zulu', 'Alpha'], false],
  ['company', ['Alpha', 'Zulu'], true],
] as const)(
  'imports converter output for %s',
  async (name, order, hasAttachment) => {
    const archive = readTransfer(fixture(name));
    expect(archive.manifest.notes).toEqual([]);
    const workspace = new TransferWorkspace(
      generateId(IdType.Workspace),
      'https://target.example.test'
    );
    workspace.connect();
    const result = await applyTransfer(
      archive,
      makePlan(archive, workspace.id),
      {
        userId: 'me',
        accountId: 'account',
      }
    );
    expect(result.failures).toEqual([]);
    const root = workspace.children('space', 'page')[0]!;
    const sections = workspace.children(root.id, 'page');
    expect(
      sections.map(({ attributes }) => 'name' in attributes && attributes.name)
    ).toEqual(order);
    const zulu = sections.find(
      ({ attributes }) => 'name' in attributes && attributes.name === 'Zulu'
    )!;
    const parent = workspace.children(zulu.id, 'page')[0]!;
    const child = workspace.children(parent.id, 'page')[0]!;
    expect(parent.attributes).toMatchObject({ name: 'Parent' });
    expect(child.attributes).toMatchObject({ name: 'Child' });
    expect(JSON.stringify(workspace.bodies.get(child.id))).toContain(
      `/${workspace.id}/${parent.id}`
    );
    const image = workspace.children(parent.id, 'file')[0]!;
    expect(image.attributes).toMatchObject({ mimeType: 'image/png' });
    expect(Buffer.from(workspace.bytes.get(image.id)!).toString('base64')).toBe(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jS4sAAAAASUVORK5CYII='
    );
    const attachments = workspace.children(child.id, 'file');
    expect(attachments).toHaveLength(hasAttachment ? 1 : 0);
    if (hasAttachment) {
      expect(attachments[0]?.attributes).toMatchObject({
        name: 'fixture-attachment.txt',
      });
      expect(
        Buffer.from(workspace.bytes.get(attachments[0]!.id)!).toString()
      ).toBe('Tsuzunowa OneNote attachment test v1');
    }
  }
);

it('reports actual indentation once and leaves ordinary paragraphs unflagged', () => {
  const archive = readTransfer(fixture('indent'));
  const { manifest } = archive;
  const nested = manifest.nodes.find((node) => node.name === 'Nested')!;
  expect(manifest.notes).toEqual([
    {
      code: 'source-layout-flattened',
      nodeId: nested.id,
      detail: 'Outline indentation',
    },
  ]);
  const plan = makePlan(archive, generateId(IdType.Workspace));
  expect(summarizeNotes(plan.notes)).toMatchObject([
    { count: 1, places: ['Nested · Outline indentation'] },
  ]);
});

it('distinguishes flattened structure, omitted content and unresolved links in the preview', () => {
  const zip = unzipSync(fixture('company'));
  const manifest: TransferManifest = JSON.parse(
    strFromU8(zip['tsuzunowa.json']!)
  );
  const nodeId = manifest.nodes.find((node) => node.name === 'Child')!.id;
  manifest.notes = [
    {
      code: 'source-part-missing',
      nodeId,
      detail: 'Missing from export: Book\\Budget.one',
    },
    { code: 'source-order-unknown', nodeId, detail: 'Book' },
    { code: 'source-deleted-omitted', nodeId, detail: 'OneNote_RecycleBin' },
    {
      code: 'source-layout-flattened',
      nodeId,
      detail: 'Bullet or number markers',
    },
    { code: 'source-content-omitted', nodeId, detail: 'Handwriting' },
    {
      code: 'source-link-unresolved',
      nodeId,
      detail: 'Unsupported link address',
    },
  ];
  zip['tsuzunowa.json'] = strToU8(JSON.stringify(manifest));
  const archive = readTransfer(zipSync(zip));
  const plan = makePlan(archive, generateId(IdType.Workspace));
  const summary = summarizeNotes([...plan.notes, ...previewBodies(plan)]);
  expect(summary).toMatchObject([
    {
      code: 'source-part-missing',
      places: ['Child · Missing from export: Book\\Budget.one'],
    },
    { code: 'source-order-unknown', places: ['Child · Book'] },
    {
      code: 'source-deleted-omitted',
      places: ['Child · OneNote_RecycleBin'],
    },
    {
      code: 'source-layout-flattened',
      places: ['Child · Bullet or number markers'],
    },
    { code: 'source-content-omitted', places: ['Child · Handwriting'] },
    {
      code: 'source-link-unresolved',
      places: ['Child · Unsupported link address'],
    },
  ]);
  expect(summary[1]!.message).not.toContain('left out');
  expect(summary[4]!.message).not.toContain('The text is kept');
});
