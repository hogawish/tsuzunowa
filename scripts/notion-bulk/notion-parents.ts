import { setTimeout as delay } from 'node:timers/promises';

import { z } from 'zod/v4';

const hex = /^[0-9a-f]{32}$/;

export const parentsFileSchema = z.strictObject({
  format: z.literal(1),
  fetchedAt: z.string(),
  // Notion ids without dashes. A null parent is a workspace-level page.
  // kind says what the parent is: a row of a database keeps its values in
  // the archive, so the two are placed by different parts of the plan.
  parents: z.record(
    z.string().regex(hex),
    z.strictObject({
      parent: z.string().regex(hex).nullable(),
      kind: z.enum(['page', 'database']),
    })
  ),
  // Ids the workspace did not return. They keep the archive's own guess.
  missing: z.array(z.string().regex(hex)).default([]),
});

export type ParentsFile = z.infer<typeof parentsFileSchema>;

export const dashed = (id: string) =>
  `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;

export const plain = (id: string) => id.replaceAll('-', '').toLowerCase();

export type NotionKind = 'page' | 'database';

type Parent =
  | { type: 'page_id'; page_id: string }
  | { type: 'database_id'; database_id: string }
  | { type: 'data_source_id'; data_source_id: string }
  | { type: 'block_id'; block_id: string }
  | { type: 'workspace'; workspace: true };

type Placed = { parent: string | null; kind: 'page' | 'database' };

const parentOf = (parent: Parent | undefined): Placed | undefined => {
  if (!parent) return undefined;
  if (parent.type === 'workspace') return { parent: null, kind: 'page' };
  if (parent.type === 'page_id')
    return { parent: plain(parent.page_id), kind: 'page' };
  if (parent.type === 'database_id')
    return { parent: plain(parent.database_id), kind: 'database' };
  if (parent.type === 'data_source_id')
    return { parent: plain(parent.data_source_id), kind: 'database' };
  // A page inside a column or toggle reports that block; the caller walks up.
  return { parent: plain(parent.block_id), kind: 'page' };
};

export type Fetcher = (
  url: string,
  init: { headers: Record<string, string> }
) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}>;

/**
 * Reads the true parent of each item from the Notion API. Only the items the
 * archive could not place are worth asking about, so the caller passes those.
 * Notion allows about three requests a second and answers 429 with Retry-After
 * when it disagrees, so requests are spaced and retried rather than batched.
 */
export async function harvestParents({
  items,
  token,
  fetcher = globalThis.fetch as unknown as Fetcher,
  spacingMs = 350,
  onProgress,
}: {
  items: readonly { id: string; kind: NotionKind }[];
  token: string;
  fetcher?: Fetcher;
  spacingMs?: number;
  onProgress?: (done: number, total: number) => void;
}): Promise<ParentsFile> {
  const parents: Record<string, Placed> = {};
  const missing: string[] = [];
  const headers = {
    authorization: `Bearer ${token}`,
    'notion-version': '2022-06-28',
  };
  let done = 0;
  for (const item of items) {
    const path = item.kind === 'database' ? 'databases' : 'pages';
    const url = `https://api.notion.com/v1/${path}/${dashed(item.id)}`;
    for (let attempt = 0; ; attempt++) {
      const response = await fetcher(url, { headers });
      if (response.status === 429 && attempt < 5) {
        const after = Number(response.headers.get('retry-after') ?? '1');
        await delay(Math.min(Number.isFinite(after) ? after : 1, 60) * 1000);
        continue;
      }
      if (response.status === 404 || response.status === 403) {
        // Not shared with this integration, or deleted since the export.
        missing.push(item.id);
        break;
      }
      if (response.status >= 400)
        throw new Error(`Notion returned ${response.status} for ${item.id}.`);
      const body = (await response.json()) as { parent?: Parent };
      const placed = parentOf(body.parent);
      if (placed === undefined) missing.push(item.id);
      else parents[item.id] = placed;
      break;
    }
    onProgress?.(++done, items.length);
    if (done < items.length) await delay(spacingMs);
  }
  return {
    format: 1,
    fetchedAt: new Date().toISOString(),
    parents,
    missing,
  };
}

/**
 * The archive holds one file per Notion item, so a parent is only usable when
 * that parent is also in the archive. Chains through a container the export
 * did not include are followed up to a few steps before giving up.
 */
export function resolveParents(
  file: ParentsFile,
  known: ReadonlySet<string>
): Map<string, string> {
  const resolved = new Map<string, string>();
  for (const child of Object.keys(file.parents)) {
    const seen = new Set<string>([child]);
    let current: string | null | undefined = file.parents[child]?.parent;
    while (current && !seen.has(current) && !known.has(current)) {
      seen.add(current);
      current = file.parents[current]?.parent;
    }
    if (current && known.has(current) && current !== child)
      resolved.set(child, current);
  }
  return resolved;
}
