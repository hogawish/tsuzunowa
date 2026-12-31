import { strFromU8, unzipSync } from 'fflate';

import { findBodyFault } from './document-schema';
import {
  formatMegabytes,
  TRANSFER_FORMAT,
  TRANSFER_MANIFEST,
  TRANSFER_VERSION,
  TRANSFER_WORKSPACE_VERSION,
  transferLimits,
  transferManifestSchema,
  type TransferBlock,
  type TransferManifest,
  type TransferNode,
} from './format';

export type TransferArchive = {
  manifest: TransferManifest;
  /** Unpacks one attachment. Only one is held in memory at a time. */
  readFile: (path: string) => Uint8Array;
};

const damaged = (detail: string) =>
  new Error(`This Tsuzunowa file is damaged: ${detail}`);

/** Whether a ZIP says it is one of ours, without reading the rest of it. */
export const isTransferArchive = (bytes: Uint8Array) => {
  let found = false;
  try {
    unzipSync(bytes, {
      filter: (entry) => {
        if (entry.name === TRANSFER_MANIFEST) found = true;
        return false;
      },
    });
  } catch {
    return false;
  }
  return found;
};

const assertPlainJson = (value: unknown, depth = 0): void => {
  if (value === null || typeof value !== 'object') return;
  if (depth > transferLimits.jsonDepth) throw damaged('it is nested too deep.');
  for (const [key, child] of Object.entries(value)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype')
      throw damaged('it holds a name that is not allowed.');
    assertPlainJson(child, depth + 1);
  }
};

const assertUnique = (ids: string[], what: string) => {
  if (new Set(ids).size !== ids.length)
    throw damaged(`two ${what} have the same id.`);
};

/** Parents come first, so a body can neither hold a loop nor a loose block. */
const assertBody = (nodeId: string, name: string, body: TransferBlock[]) => {
  const seen = new Set([nodeId]);
  for (const block of body) {
    if (seen.has(block.id)) throw damaged('two blocks have the same id.');
    if (!seen.has(block.parentId))
      throw damaged('a block does not belong to its page.');
    seen.add(block.id);
  }
  // An export already puts right what its own workspace holds, so a body that
  // breaks the rules here was not written by one.
  const fault = findBodyFault(nodeId, body);
  if (fault)
    throw damaged(
      `the editor cannot hold the content of “${name.slice(0, 100) || 'Untitled'}” (${fault}).`
    );
};

const assertStructure = (manifest: TransferManifest) => {
  const kinds = new Map<string, TransferNode['kind'] | 'space'>();
  const depths = new Map<string, number>();
  for (const { id } of manifest.spaces ?? []) {
    if (kinds.has(id)) throw damaged('two spaces have the same id.');
    kinds.set(id, 'space');
    depths.set(id, 0);
  }
  if (!manifest.spaces && manifest.nodes.length === 0)
    throw damaged('it holds no page.');
  for (const [position, node] of manifest.nodes.entries()) {
    if (kinds.has(node.id)) throw damaged('two pages have the same id.');
    if (position === 0 && !manifest.spaces) {
      if (node.parentId !== null || node.kind === 'record')
        throw damaged('it does not start with a page or database.');
      depths.set(node.id, 1);
    } else {
      const parent = node.parentId && kinds.get(node.parentId);
      if (!parent) throw damaged('a page comes before the one it is in.');
      if (node.kind === 'record' && parent !== 'database')
        throw damaged('a row is not in a database.');
      const depth = depths.get(node.parentId!)! + 1;
      if (depth > transferLimits.depth)
        throw damaged('its pages are nested too deep.');
      depths.set(node.id, depth);
    }
    kinds.set(node.id, node.kind);
    if (node.kind === 'database') {
      assertUnique(
        node.fields.map((field) => field.id),
        'columns'
      );
      assertUnique(
        node.views.map((view) => view.id),
        'views'
      );
      for (const field of node.fields)
        if ('options' in field)
          for (const [key, option] of Object.entries(field.options ?? {}))
            if (key !== option.id) throw damaged('an option has two ids.');
    } else if (node.kind !== 'folder' && node.body)
      assertBody(node.id, node.name, node.body);
  }
  assertUnique(
    manifest.nodes.flatMap((node) =>
      node.kind === 'database' ? node.views.map((view) => view.id) : []
    ),
    'views'
  );
  assertUnique(
    manifest.files.map((file) => file.id),
    'attachments'
  );
  for (const file of manifest.files) {
    const kind = kinds.get(file.parentId);
    if (!kind || kind === 'database' || kind === 'space')
      throw damaged('an attachment does not belong to a page.');
  }
};

const readManifest = (
  bytes: Uint8Array,
  isWorkspace: boolean
): TransferManifest => {
  let raw: unknown;
  try {
    raw = JSON.parse(strFromU8(bytes));
  } catch {
    throw damaged('its contents could not be read.');
  }
  const header = raw as { format?: unknown; version?: unknown } | null;
  if (header?.format !== TRANSFER_FORMAT)
    throw new Error('This is not a Tsuzunowa file.');
  if (!isWorkspace && header.version === TRANSFER_WORKSPACE_VERSION)
    throw new Error(
      'This file holds a whole workspace. It cannot be imported into one.'
    );
  if (
    header.version !==
    (isWorkspace ? TRANSFER_WORKSPACE_VERSION : TRANSFER_VERSION)
  )
    throw new Error(
      typeof header.version === 'number' &&
        header.version > TRANSFER_WORKSPACE_VERSION
        ? `This file was written by a newer Tsuzunowa (format ${header.version}). This one reads format ${TRANSFER_VERSION}. Update this Tsuzunowa, or export again from one of the same age.`
        : `This Tsuzunowa cannot read format ${String(header.version).slice(0, 20)}. It reads format ${TRANSFER_VERSION}.`
    );
  assertPlainJson(raw);
  const parsed = transferManifestSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw damaged(
      `${issue?.path.map(String).join('.').slice(0, 100)} is not valid.`
    );
  }
  const { data } = parsed;
  if (isWorkspace !== !!data.spaces) throw damaged('its spaces are missing.');
  if (data.nodes.length + (data.spaces?.length ?? 0) > transferLimits.nodes)
    throw new Error(
      `This file holds more than ${transferLimits.nodes.toLocaleString('en')} pages and rows.`
    );
  assertStructure(data);
  return data;
};

/**
 * Reads and checks a file. Nothing in it is trusted before this returns. One
 * with a whole workspace has to be asked for, as it makes spaces of its own.
 */
export const readTransfer = (
  bytes: Uint8Array,
  { isWorkspace = false } = {}
): TransferArchive => {
  const sizes = new Map<string, number>();
  let total = 0;
  const unzip = (wanted: string | null) => {
    try {
      return unzipSync(bytes, {
        filter: (entry) => {
          if (wanted !== null) return entry.name === wanted;
          // Only names this format writes: no folders, no way out of one.
          if (
            entry.name !== TRANSFER_MANIFEST &&
            !/^files\/\d{1,9}$/.test(entry.name)
          )
            throw damaged('it holds a file that does not belong there.');
          if (sizes.has(entry.name))
            throw damaged('it holds the same file twice.');
          sizes.set(entry.name, entry.originalSize);
          const isManifest = entry.name === TRANSFER_MANIFEST;
          if (!isManifest) total += entry.originalSize;
          if (
            sizes.size > transferLimits.files * 2 + 1 ||
            total > transferLimits.fileBytes * 1.1 ||
            (isManifest && entry.originalSize > transferLimits.manifestBytes)
          )
            throw new Error(
              `This file is too large. The limit is ${formatMegabytes(transferLimits.fileBytes)} of attachments.`
            );
          return isManifest;
        },
      });
    } catch (cause) {
      if (cause instanceof Error && !('code' in cause)) throw cause;
      throw damaged('it is not a complete ZIP.');
    }
  };

  const content = unzip(null)[TRANSFER_MANIFEST];
  if (!content) throw new Error('This is not a Tsuzunowa file.');
  const manifest = readManifest(content, isWorkspace);

  const paths = new Set<string>();
  for (const { path, size } of [...manifest.files, ...manifest.icons]) {
    if (paths.has(path)) throw damaged('two attachments are the same file.');
    paths.add(path);
    if (sizes.get(path) !== size)
      throw damaged('an attachment is missing or has another size.');
  }

  return {
    manifest,
    readFile: (path) => {
      const data = unzip(path)[path];
      if (!data || data.length !== sizes.get(path))
        throw damaged('an attachment could not be read.');
      return data;
    },
  };
};
