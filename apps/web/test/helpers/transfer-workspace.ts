/* eslint-disable @typescript-eslint/no-explicit-any */
import { vi } from 'vitest';

import { addDatabaseOptions } from '@colanode/client/handlers/mutations/nodes/database-options-add';
import { MutationErrorCode } from '@colanode/client/mutations';
import { UploadStatus } from '@colanode/client/types';
import {
  FileStatus,
  generateId,
  getNodeModel,
  IdType,
  richTextContentSchema,
  TRANSFER_ORIGIN_KEY,
  type DatabaseAttributes,
  type DatabaseViewAttributes,
  type FileAttributes,
  type NodeAttributes,
  type PageExportChild,
  type PageExportSnapshot,
  type RichTextContent,
} from '@colanode/core';
import { decodeState, encodeState, YDoc } from '@colanode/crdt';
import { DownloadRefusedError } from '@colanode/ui/lib/download-refused';
import { createExportReader } from '@colanode/ui/lib/transfer/client';
import {
  collectTransfer,
  writeTransfer,
} from '@colanode/ui/lib/transfer/collect';
import type { TransferManifest } from '@colanode/ui/lib/transfer/format';

type Person = { id: string; name: string; email: string };

/**
 * A workspace in memory that answers the calls an export and an import make.
 * Attributes and bodies go through the schemas and the document layer of the
 * application, so what cannot be stored there fails here too.
 */
export class TransferWorkspace {
  public readonly nodes = new Map<string, NodeAttributes>();
  public readonly bodies = new Map<string, RichTextContent>();
  public readonly bytes = new Map<string, Uint8Array>();
  public readonly refused = new Set<string>();
  public readonly icons = new Map<string, Uint8Array>();
  /** Lets a test refuse a call. Returns the reason to fail with. */
  public refuse: (input: Record<string, unknown>) => string | undefined = () =>
    undefined;
  /** How far each attachment that was added here got on its way. */
  public readonly uploads = new Map<string, UploadStatus>();
  private readonly temp = new Map<string, File>();

  constructor(
    public readonly id: string,
    public readonly origin: string,
    public readonly people: Person[] = []
  ) {}

  public create(type: IdType, attributes: NodeAttributes) {
    const id = generateId(type);
    this.nodes.set(id, attributes);
    return id;
  }

  public addFile(
    parentId: string,
    name: string,
    data: string,
    extra = {},
    id = generateId(IdType.File)
  ) {
    const bytes = new TextEncoder().encode(data);
    this.nodes.set(id, {
      type: 'file',
      parentId,
      name,
      originalName: name,
      mimeType: 'application/octet-stream',
      extension: '',
      subtype: 'other',
      size: bytes.length,
      version: generateId(IdType.Version),
      status: FileStatus.Ready,
      ...extra,
    });
    this.bytes.set(id, bytes);
    return id;
  }

  public setBody(id: string, blocks: RichTextContent['blocks']) {
    const update = new YDoc().update(richTextContentSchema, {
      type: 'rich_text',
      blocks,
    })!;
    this.applyBody(id, encodeState(update));
  }

  private applyBody(id: string, update: string) {
    this.bodies.set(
      id,
      new YDoc(decodeState(update)).getObject<RichTextContent>()
    );
  }

  public children(parentId: string, type?: string) {
    return [...this.nodes]
      .filter(
        ([, node]) =>
          'parentId' in node &&
          node.parentId === parentId &&
          (!type || node.type === type)
      )
      .map(([id, attributes]) => ({ id, attributes }))
      .sort((a, b) => (a.id < b.id ? -1 : 1));
  }

  /** What the server answers, whose own test is page-export.test.ts. */
  public read = (id: string): PageExportSnapshot => {
    const node = this.nodes.get(id);
    if (!node) throw new Error('Export content is unavailable.');
    const content = this.bodies.get(id) ?? null;
    const files = this.children(id, 'file').flatMap((file) => {
      const attributes = file.attributes as FileAttributes;
      const shown =
        node.type === 'folder' ||
        !!content?.blocks[file.id] ||
        (node.type === 'record' && node.coverFileId === file.id);
      return shown
        ? [
            {
              id: file.id,
              name: attributes.name,
              subtype: attributes.subtype,
              mimeType: attributes.mimeType,
              size: attributes.size,
            },
          ]
        : [];
    });
    const originId = node.metadata?.[TRANSFER_ORIGIN_KEY];
    return {
      id,
      name: 'name' in node ? (node.name ?? '') : '',
      kind: node.type as PageExportSnapshot['kind'],
      content,
      files: [],
      children: this.children(id)
        .filter(({ attributes }) =>
          ['page', 'folder', 'database', 'record'].includes(attributes.type)
        )
        .map((child) => ({
          id: child.id,
          name: 'name' in child.attributes ? child.attributes.name! : '',
          kind: child.attributes.type as PageExportChild['kind'],
        })),
      nextOffset: null,
      ...(node.type === 'database' && {
        fields: node.fields,
        nameField: node.nameField?.name ?? 'Name',
      }),
      ...(node.type === 'record' && { values: node.fields }),
      transfer: {
        ...(originId && { originId }),
        ...('avatar' in node && node.avatar && { avatar: node.avatar }),
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: null,
        ...(node.type === 'database' && {
          ...(node.locked && { locked: true }),
          views: this.children(id, 'database_view').map((view) => ({
            ...(view.attributes as DatabaseViewAttributes),
            id: view.id,
          })),
        }),
        ...(node.type === 'record' &&
          node.coverFileId && { coverFileId: node.coverFileId }),
        files,
      },
    };
  };

  private mutate(input: Record<string, any>): Record<string, unknown> {
    switch (input.type) {
      case 'page.share':
        return { action: 'read-export', snapshot: this.read(input.pageId) };
      case 'node.create':
        if (this.nodes.has(input.nodeId)) throw new Error('The id is taken.');
        this.nodes.set(input.nodeId, this.stored(input.attributes));
        return { success: true };
      case 'node.update':
        this.nodes.set(input.nodeId, this.stored(input.attributes));
        return { success: true };
      case 'database.options.add':
        this.nodes.set(
          input.databaseId,
          this.stored(
            addDatabaseOptions(
              this.nodes.get(input.databaseId) as DatabaseAttributes,
              input.columns
            )
          )
        );
        return { success: true };
      case 'file.create': {
        const file = this.temp.get(input.tempFileId)!;
        const id = this.addFile(
          input.parentId,
          file.name,
          '',
          {
            mimeType: file.type,
            size: file.size,
            subtype: file.type.startsWith('image/') ? 'image' : 'other',
          },
          input.fileId
        );
        this.uploads.set(id, UploadStatus.Completed);
        this.bytes.set(id, this.bytes.get(input.tempFileId)!);
        return { id };
      }
      case 'node.delete': {
        const remove = (id: string) => {
          for (const child of this.children(id)) remove(child.id);
          this.nodes.delete(id);
          this.bodies.delete(id);
        };
        remove(input.nodeId);
        return { success: true };
      }
      case 'document.update':
        this.applyBody(input.documentId, input.update);
        return { success: true };
      case 'avatar.upload': {
        const id = generateId(IdType.Avatar);
        this.icons.set(id, this.bytes.get(input.file.id)!);
        return { id };
      }
      default:
        throw new Error(`Unexpected call ${input.type}`);
    }
  }

  private stored(attributes: NodeAttributes) {
    const { attributesSchema } = getNodeModel(attributes.type);
    const update = new YDoc().update(attributesSchema, attributes)!;
    return new YDoc(update).getObject<NodeAttributes>();
  }

  /** Puts this workspace behind the calls the interface makes. */
  public connect() {
    const executeMutation = vi.fn(async (input: Record<string, unknown>) => {
      const reason = this.refuse(input);
      if (reason) return { success: false, error: { message: reason } };
      try {
        return { success: true, output: this.mutate(input) };
      } catch (cause) {
        return {
          success: false,
          error: {
            message: (cause as Error).message,
            ...(input.type === 'page.share' && {
              code: MutationErrorCode.NodeNotFound,
            }),
          },
        };
      }
    });
    Object.assign(window, {
      colanode: {
        executeMutation,
        executeQuery: async (input: Record<string, any>) => {
          if (input.type === 'user.list') return this.people;
          if (input.type === 'node.list')
            return [...this.nodes]
              .map(([id, attributes]) => ({ id, ...attributes }) as any)
              .filter((node) =>
                input.filters.every((filter: any) =>
                  filter.value.includes(node[filter.field[0]])
                )
              );
          if (input.type === 'document.get')
            return this.bodies.get(input.documentId) ?? null;
          if (input.type === 'node.states.get')
            return {
              nodes: input.ids
                .filter((id: string) => this.nodes.has(id))
                .map((id: string) => ({ id, attributes: this.nodes.get(id) })),
            };
          if (input.type === 'document.presence')
            return this.nodes.has(input.documentId)
              ? { revision: this.bodies.has(input.documentId) ? '1' : null }
              : 'denied';
          if (input.type === 'upload.list')
            return [...this.uploads].map(([fileId, status]) => ({
              fileId,
              status,
            }));
          if (input.type === 'account.unsent.changes')
            return { edits: 0, files: 0 };
          if (input.type === 'file.download.request.get')
            return { url: `https://files.test/${input.id}`, headers: {} };
          throw new Error(`Unexpected query ${input.type}`);
        },
        saveTempFile: async (file: File) => {
          const id = generateId(IdType.TempFile);
          this.temp.set(id, file);
          this.bytes.set(id, new Uint8Array(await file.arrayBuffer()));
          return { id, name: file.name };
        },
      },
    });
    vi.stubGlobal('fetch', async (url: string) => {
      const bytes = this.bytes.get(url.split('/').at(-1)!);
      return bytes
        ? new Response(bytes as Uint8Array<ArrayBuffer>)
        : new Response(null, { status: 404 });
    });
    return executeMutation;
  }

  public async export(rootId: string, includeEmails = false, rows?: string[]) {
    this.connect();
    const { read, findNodes, findPeople } = createExportReader('me', 'account');
    const draft = await collectTransfer(rootId, {
      rows,
      read,
      findNodes,
      findPeople,
      source: { origin: this.origin, workspaceId: this.id },
    });
    const { blob, notes } = await writeTransfer(draft, {
      includeEmails,
      readFile: async (id) => {
        if (this.refused.has(id)) throw new DownloadRefusedError();
        const bytes = this.bytes.get(id);
        if (!bytes) throw new Error('Gone.');
        return new Blob([bytes as Uint8Array<ArrayBuffer>]);
      },
      readIcon: async (id) =>
        this.icons.has(id)
          ? new Blob([this.icons.get(id) as Uint8Array<ArrayBuffer>], {
              // What a browser makes of the name of the kept file.
              type: 'image/jpeg',
            })
          : null,
    });
    return { bytes: new Uint8Array(await blob.arrayBuffer()), notes, draft };
  }
}

/**
 * Two files describe the same content when they are equal once every id is
 * replaced by its place in the file.
 */
export const canonical = (manifest: TransferManifest) => {
  const labels = new Map<string, string>();
  const name = (id: string, label: string) => {
    if (!labels.has(id)) labels.set(id, label);
  };
  manifest.nodes.forEach((node, n) => {
    name(node.id, `node${n}`);
    if (node.kind === 'database') {
      node.fields.forEach((field, f) => {
        name(field.id, `node${n}.field${f}`);
        if ('options' in field)
          Object.values(field.options ?? {})
            .sort((a, b) => (a.index < b.index ? -1 : 1))
            .forEach((option, o) =>
              name(option.id, `node${n}.field${f}.option${o}`)
            );
      });
      [...node.views]
        .sort((a, b) => (a.index < b.index ? -1 : 1))
        .forEach((view, v) => name(view.id, `node${n}.view${v}`));
    }
  });
  manifest.files.forEach((file, f) => name(file.id, `file${f}`));
  manifest.icons.forEach((icon, i) => name(icon.id, `icon${i}`));
  manifest.people.forEach((person) => name(person.id, person.name));
  manifest.nodes.forEach((node, n) => {
    if ('body' in node)
      node.body?.forEach((block, b) => name(block.id, `node${n}.block${b}`));
  });

  const ids = [manifest.source.workspaceId, ...labels.keys()];
  labels.set(manifest.source.workspaceId, 'workspace');
  const pattern = new RegExp(ids.join('|'), 'g');
  const replace = (value: unknown): unknown => {
    if (typeof value === 'string')
      return value.replace(pattern, (id) => labels.get(id)!);
    if (Array.isArray(value)) return value.map(replace);
    if (value && typeof value === 'object')
      return Object.fromEntries(
        Object.entries(value)
          .filter(([, child]) => child !== undefined)
          .map(([key, child]) => [replace(key), replace(child)])
      );
    return value;
  };
  // Filters, sorts and arrows are known by what they say, not by their id.
  const sorted = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(sorted)
      : value && typeof value === 'object'
        ? Object.fromEntries(
            Object.entries(value)
              .filter(([key]) => key !== 'id')
              .sort(([a], [b]) => (a < b ? -1 : 1))
              .map(([key, child]) => [key, sorted(child)])
          )
        : value;
  const anonymous = (items: Record<string, unknown> | null | undefined) =>
    items &&
    Object.values(items)
      .map((item) => JSON.stringify(replace(sorted(item))))
      .sort();
  return replace({
    nodes: manifest.nodes.map((node) => ({
      ...node,
      originId: undefined,
      createdAt: undefined,
      updatedAt: undefined,
      ...(node.kind === 'database' && {
        views: [...node.views]
          .sort((a, b) => (a.index < b.index ? -1 : 1))
          .map((view) => ({
            ...view,
            originId: undefined,
            sorts: anonymous(view.sorts),
            filters: anonymous(view.filters),
            canvas: view.canvas && {
              positions: view.canvas.positions,
              connections: anonymous(view.canvas.connections),
            },
          })),
      }),
    })),
    files: manifest.files,
    icons: manifest.icons.map(({ id: _id, ...icon }) => icon),
    people: manifest.people.map((person) => person.name),
    notes: manifest.notes,
  });
};
