import { z } from 'zod/v4';
import { readNotion } from './notion-read';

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
      // What Notion calls it. An ancestor the export left out is only
      // worth standing in for when there is a name to put on the stand-in.
      title: z.string().optional(),
      objectKind: z.enum(['page', 'database', 'block']).optional(),
    })
  ),
  // Ids the workspace did not return. They keep the archive's own guess.
  missing: z.array(z.string().regex(hex)).default([]),
});

export type ParentsFile = z.infer<typeof parentsFileSchema>;

export const dashed = (id: string) =>
  `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;

export const plain = (id: string) => id.replaceAll('-', '').toLowerCase();

export type NotionKind = 'page' | 'database' | 'unknown';

type Parent =
  | { type: 'page_id'; page_id: string }
  | { type: 'database_id'; database_id: string }
  | { type: 'data_source_id'; data_source_id: string }
  | { type: 'block_id'; block_id: string }
  | { type: 'workspace'; workspace: true };

type Placed = ParentsFile['parents'][string];

/**
 * The name Notion shows for the thing asked about. Each route words it
 * differently, and a block is whichever of the two it holds.
 */
const titleOf = (body: unknown): string | undefined => {
  const node = body as
    | {
        title?: { plain_text?: string }[];
        child_page?: { title?: string };
        child_database?: { title?: string };
        properties?: Record<
          string,
          { type?: string; title?: { plain_text?: string }[] }
        >;
      }
    | undefined;
  if (!node) return undefined;
  const text =
    node.child_page?.title ??
    node.child_database?.title ??
    node.title?.map((part) => part.plain_text ?? '').join('') ??
    Object.values(node.properties ?? {})
      .find((property) => property.type === 'title')
      ?.title?.map((part) => part.plain_text ?? '')
      .join('');
  return text?.trim() || undefined;
};

const parentOf = (parent: Parent | undefined): Placed | undefined => {
  if (!parent) return undefined;
  if (parent.type === 'workspace') return { parent: null, kind: 'page' };
  const id =
    parent.type === 'page_id'
      ? parent.page_id
      : parent.type === 'database_id'
        ? parent.database_id
        : parent.type === 'data_source_id'
          ? parent.data_source_id
          : parent.type === 'block_id'
            ? parent.block_id
            : undefined;
  if (typeof id !== 'string' || !hex.test(plain(id))) return undefined;
  return {
    parent: plain(id),
    kind:
      parent.type === 'database_id' || parent.type === 'data_source_id'
        ? 'database'
        : 'page',
  };
};

export type Fetcher = (
  url: string,
  init: {
    headers: Record<string, string>;
    redirect: 'error';
    signal: AbortSignal;
  }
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
 *
 * A large workspace takes hours at that pace, and over hours Notion will
 * answer one of the requests with 502 or drop the connection. That says
 * nothing about the item, so it is waited out like a 429 rather than ending
 * the run. What has already been read is handed to save along the way and
 * given back as resume on the next run, so an answer is asked for once.
 */
export async function harvestParents({
  items,
  token,
  fetcher = globalThis.fetch as unknown as Fetcher,
  spacingMs = 350,
  onProgress,
  resume,
  save,
  saveEvery = 100,
  refresh,
}: {
  items: readonly { id: string; kind: NotionKind }[];
  token: string;
  fetcher?: Fetcher;
  spacingMs?: number;
  onProgress?: (done: number, total: number) => void;
  resume?: ParentsFile;
  save?: (file: ParentsFile) => Promise<void>;
  saveEvery?: number;
  refresh?: ReadonlySet<string>;
}): Promise<ParentsFile> {
  // Every answer is kept, not just the ones this run asks for. Reaching an
  // ancestor takes several runs, each asking about a different set of ids,
  // and dropping the answers outside the current set would throw away the
  // reading the earlier runs paid for.
  const parents: Record<string, Placed> = { ...(resume?.parents ?? {}) };
  const unanswered = new Set(resume?.missing ?? []);
  const answered = new Set(Object.keys(parents));
  const headers = {
    authorization: `Bearer ${token}`,
    'notion-version': '2022-06-28',
  };
  const file = (): ParentsFile => ({
    format: 1,
    fetchedAt: new Date().toISOString(),
    parents,
    missing: [...unanswered].sort(),
  });
  let done = 0;
  let unsaved = 0;
  for (const item of items) {
    if (answered.has(item.id) && !refresh?.has(item.id)) {
      onProgress?.(++done, items.length);
      continue;
    }
    // Every route ends at blocks, because a block is what everything in
    // Notion also is, and asking for one returns the parent whatever the
    // thing turns out to be. The typed routes are tried first because they
    // are the ones whose answers say page or database, which decides
    // whether a row's placement belongs to the CSV pairing instead.
    //
    // They are not enough on their own. An id folded into another item's
    // name has no file, so nothing says what it is; and a database with
    // more than one data source is refused outright by this API version,
    // whatever is asked. Both are answered by blocks.
    const routes =
      item.kind === 'unknown'
        ? (['blocks'] as const)
        : item.kind === 'database'
          ? (['databases', 'blocks'] as const)
          : (['pages', 'blocks'] as const);
    let placed;
    for (const path of routes) {
      const url = `https://api.notion.com/v1/${path}/${dashed(item.id)}`;
      let response;
      try {
        response = await readNotion(
          () =>
            fetcher(url, {
              headers,
              redirect: 'error',
              signal: AbortSignal.timeout(30_000),
            }),
          item.id + ' as a ' + path.slice(0, -1),
          spacingMs,
          // Asking for a page by the id of something else is answered with
          // a 400. That is Notion saying what the thing is not, and losing
          // an hour of reading over it would be absurd.
          [400, 403, 404]
        );
      } catch (error) {
        if (save && unsaved) await save(file());
        throw error;
      }
      placed = parentOf(
        (response.body as { parent?: Parent } | undefined)?.parent
      );
      if (placed !== undefined) {
        const title = titleOf(response.body);
        if (title) placed.title = title;
        const node = response.body as { object?: string; type?: string };
        if (node.object === 'page' || node.type === 'child_page')
          placed.objectKind = 'page';
        else if (node.object === 'database' || node.type === 'child_database')
          placed.objectKind = 'database';
        else if (node.object === 'block') placed.objectKind = 'block';
        break;
      }
    }
    if (placed === undefined) {
      // A failed metadata refresh must not erase a previously read parent.
      if (!parents[item.id]) unanswered.add(item.id);
    } else {
      parents[item.id] = placed;
      unanswered.delete(item.id);
    }
    answered.add(item.id);
    onProgress?.(++done, items.length);
    if (save && ++unsaved >= saveEvery) {
      await save(file());
      unsaved = 0;
    }
  }
  if (save && unsaved) await save(file());
  return file();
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
