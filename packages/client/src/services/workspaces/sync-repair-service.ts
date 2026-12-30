import { sha256 } from 'js-sha256';
import { sql } from 'kysely';

import { filesOnOpenCursorKey } from '@colanode/client/services/workspaces/file-ahead-service';
import { UnsavedNodesError } from '@colanode/client/services/workspaces/node-service';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import {
  createDebugger,
  formatNodeCheck,
  IdType,
  nodeCatchUpPageSize,
  nodeCheckRangeLimit,
  nodeCheckRangeSize,
  type NodeCheckInput,
  type NodeCheckOutput,
} from '@colanode/core';

const debug = createDebugger('desktop:service:sync-repair');

/** Kept with the cursors, so that it goes away with them. */
const WORKSPACE_KEY = 'repair';
const rootKey = (rootId: string) => `${rootId}.repair`;
/**
 * What is left once a space has been compared, a row for each node. While
 * there are any, only these are asked for.
 */
const unsavedKey = (rootId: string, nodeId = '') =>
  `${rootKey(rootId)}.${nodeId}`;
const REREAD = '1';
const DONE = '2';

// Everybody gets the new version at about the same time.
const LONGEST_DELAY_MS = 2 * 60_000;
// The stream of a space comes to its end with every change in it.
const RETRY_AFTER_MS = 10 * 60_000;
// With more than this, nothing can be stored, and going on is no use.
const UNSAVED_LIMIT = 500;

type LocalNode = { id: string; revision: string };
type Check = {
  active: boolean;
  filesAfter: string | undefined;
  timer?: ReturnType<typeof setTimeout>;
  /** It ended without having everything. Before this it is not repeated. */
  retryAt?: number;
  /** What is being written of an answer. */
  writing: Promise<void>;
};

/**
 * Servers before `nodeCheck` could pass over a change that was saved at the
 * same moment as another one, and never send it. This makes up for it once on
 * each device that has read from such a server.
 *
 * Streams that hold little are read again from the start. Nodes are compared
 * with those on the server, and only what differs is asked for. What was
 * written here and not sent yet stays as it is. The space of the page that is
 * open comes first, and the others take their time.
 */
export class SyncRepairService {
  private readonly checks = new Map<string, Check>();
  private queue: Promise<void> = Promise.resolve();
  private openRootId: string | undefined;
  private closed = false;

  constructor(private readonly workspace: WorkspaceService) {}

  private get isSupported() {
    return (
      this.workspace.account.server.server.attributes.nodeCheck === true &&
      !this.workspace.readOnDemand
    );
  }

  /** Before the streams of the workspace start. */
  public async prepareWorkspace(): Promise<void> {
    await this.prepare(
      WORKSPACE_KEY,
      ['users', 'users.guest', 'collaborations'],
      ['collaborations'],
      DONE
    );
  }

  /** Before the streams of a space start. */
  public async prepareRoot(rootId: string): Promise<void> {
    await this.prepare(
      rootKey(rootId),
      ['node.tombstones', 'node.reactions', 'node.interactions'].flatMap(
        (name) => [`${rootId}.${name}`, `${rootId}.${name}.chat-disabled`]
      ),
      [`${rootId}.node.updates`, filesOnOpenCursorKey(rootId)].flatMap(
        (key) => [key, `${key}.chat-disabled`]
      ),
      REREAD,
      // Which pages have been asked for their files. One of these files can
      // have been passed over as well.
      `${rootId}.files.`
    );
  }

  private async prepare(
    key: string,
    cursors: string[],
    /** Tell whether anything was read here before. */
    evidence: string[],
    next: string,
    askedFiles?: string
  ) {
    if (!this.isSupported) return;
    try {
      await this.workspace.database.transaction().execute(async (trx) => {
        const rows = await trx
          .selectFrom('cursors')
          .select('key')
          .where('key', 'in', [key, ...evidence])
          .execute();
        if (rows.some((row) => row.key === key)) return;
        if (rows.length > 0)
          await trx
            .deleteFrom('cursors')
            .where((eb) =>
              eb.or([
                eb('key', 'in', cursors),
                ...(askedFiles
                  ? [
                      eb.and([
                        eb('key', 'like', `${askedFiles}%`),
                        eb('key', 'not in', evidence),
                      ]),
                    ]
                  : []),
              ])
            )
            .execute();
        await trx
          .insertInto('cursors')
          .values({
            key,
            value: rows.length > 0 ? next : DONE,
            created_at: new Date().toISOString(),
          })
          .execute();
      });
    } catch (error) {
      debug(`Could not prepare ${key}: ${error}`);
    }
  }

  /**
   * Once the stream of a space has nothing left to read, and again whenever
   * the server says what it can do.
   */
  public checkLater(rootId: string, filesAfter: string | undefined): void {
    if (this.closed || !this.isSupported) return;
    const earlier = this.checks.get(rootId);
    if (earlier && Date.now() < (earlier.retryAt ?? Infinity)) return;
    const check: Check = {
      active: true,
      filesAfter,
      writing: Promise.resolve(),
    };
    this.checks.set(rootId, check);
    void this.isWaiting(rootId).then((isWaiting) => {
      if (!isWaiting || !check.active) return;
      if (rootId === this.openRootId) {
        void this.run(rootId, check);
        return;
      }
      check.timer = setTimeout(() => {
        check.timer = undefined;
        // One space at a time.
        this.queue = this.queue.then(() => this.run(rootId, check));
      }, Math.random() * LONGEST_DELAY_MS);
    });
  }

  /** After a new connection, what did not work before is worth another try. */
  public retry(): void {
    for (const check of this.checks.values())
      if (check.retryAt !== undefined) check.retryAt = 0;
  }

  /** A page of this space is in front of the reader. */
  public open(rootId: string): void {
    this.openRootId = rootId;
    const check = this.checks.get(rootId);
    if (!check?.timer) return;
    clearTimeout(check.timer);
    check.timer = undefined;
    void this.run(rootId, check);
  }

  /** Resolves once nothing more of an answer is written. */
  public async invalidate(rootId?: string): Promise<void> {
    if (rootId === undefined) this.closed = true;
    const writing: Promise<void>[] = [];
    for (const [id, check] of [...this.checks]) {
      if (rootId !== undefined && id !== rootId) continue;
      check.active = false;
      clearTimeout(check.timer);
      this.checks.delete(id);
      writing.push(check.writing);
    }
    await Promise.all(writing);
  }

  private async isWaiting(rootId: string): Promise<boolean> {
    const row = await this.workspace.database
      .selectFrom('cursors')
      .select('value')
      .where('key', '=', rootKey(rootId))
      .executeTakeFirst()
      .catch(() => undefined);
    // Without a word, the server was out of reach when the streams started.
    // The nodes can be compared all the same, and the rest at the next start.
    return String(row?.value) !== DONE;
  }

  private async run(rootId: string, check: Check): Promise<void> {
    const canContinue = () => {
      const membership = this.workspace.collaborations.getCollaboration(rootId);
      return check.active && !!membership && !membership.deleted_at;
    };
    if (!canContinue()) return;
    try {
      const left = await this.readUnsaved(rootId);
      const unsaved =
        left.length > 0
          ? await this.fetch(left, check, canContinue)
          : await this.compare(rootId, check.filesAfter, check, canContinue);
      if (!canContinue()) return;
      await this.finish(rootId, unsaved);
      if (unsaved.length > 0) check.retryAt = Date.now() + RETRY_AFTER_MS;
    } catch (error) {
      debug(`Could not check ${rootId}: ${error}`);
      check.retryAt = Date.now() + RETRY_AFTER_MS;
    }
  }

  private async readUnsaved(rootId: string): Promise<string[]> {
    const prefix = unsavedKey(rootId);
    const rows = await this.workspace.database
      .selectFrom('cursors')
      .select('key')
      .where('key', 'like', `${prefix}%`)
      .execute();
    return rows.map(({ key }) => key.slice(prefix.length));
  }

  private async finish(rootId: string, unsaved: string[]): Promise<void> {
    const now = new Date().toISOString();
    await this.workspace.database.transaction().execute(async (trx) => {
      await trx
        .deleteFrom('cursors')
        .where('key', 'like', `${unsavedKey(rootId)}%`)
        .execute();
      if (unsaved.length > 0)
        await trx
          .insertInto('cursors')
          .values(
            unsaved.map((id) => ({
              key: unsavedKey(rootId, id),
              value: REREAD,
              created_at: now,
            }))
          )
          .execute();
      else
        await trx
          .updateTable('cursors')
          .set({ value: DONE, updated_at: now })
          .where('key', '=', rootKey(rootId))
          .execute();
    });
  }

  /** Returns those that the server handed over and could not be stored. */
  private async fetch(
    ids: string[],
    check: Check,
    canContinue: () => boolean
  ): Promise<string[]> {
    const unsaved: string[] = [];
    for (
      let index = 0;
      index < ids.length && canContinue();
      index += nodeCatchUpPageSize
    )
      try {
        await this.workspace.nodes.readNodesNow(
          ids.slice(index, index + nodeCatchUpPageSize),
          canContinue,
          (writing) => {
            // How it ends is for this check. Others only wait for the end.
            check.writing = writing.catch(() => {});
          }
        );
      } catch (error) {
        if (!(error instanceof UnsavedNodesError)) throw error;
        unsaved.push(...error.nodeIds);
        if (unsaved.length > UNSAVED_LIMIT) throw error;
      }
    return unsaved;
  }

  private async compare(
    rootId: string,
    filesAfter: string | undefined,
    check: Check,
    canContinue: () => boolean
  ): Promise<string[]> {
    const unsaved: string[] = [];
    let ranges: { from: string; nodes: LocalNode[] }[] = [];
    let from = '';
    for (let isLast = false; !isLast; ) {
      const nodes = await this.readNodes(rootId, filesAfter, from);
      isLast = nodes.length <= nodeCheckRangeSize;
      const following = nodes[nodeCheckRangeSize]?.id;
      ranges.push({ from, nodes: nodes.slice(0, nodeCheckRangeSize) });
      from = following ?? from;
      if (!canContinue()) break;
      if (isLast || ranges.length === nodeCheckRangeLimit) {
        const missing = await this.findMissing(
          rootId,
          filesAfter,
          ranges,
          following
        );
        unsaved.push(...(await this.fetch(missing, check, canContinue)));
        if (unsaved.length > UNSAVED_LIMIT)
          throw new UnsavedNodesError(unsaved);
        ranges = [];
      }
    }
    return unsaved;
  }

  private readNodes(
    rootId: string,
    filesAfter: string | undefined,
    from: string
  ): Promise<LocalNode[]> {
    let query = this.workspace.database
      .selectFrom('nodes')
      .select(['id', sql<string>`cast(server_revision as text)`.as('revision')])
      .where('root_id', '=', rootId)
      .where('id', '>=', from)
      // The others have not reached the server yet.
      .where(sql<boolean>`cast(server_revision as integer) > 0`)
      .orderBy('id')
      // One more tells where the next range begins.
      .limit(nodeCheckRangeSize + 1);
    if (filesAfter !== undefined)
      query = query.where(
        sql<boolean>`(substr(id, -2) <> ${IdType.File}
          or cast(server_revision as integer) > cast(${filesAfter} as integer))`
      );
    return query.execute();
  }

  /** What the server has and this device has not, or only an earlier state. */
  private async findMissing(
    rootId: string,
    filesAfter: string | undefined,
    ranges: { from: string; nodes: LocalNode[] }[],
    until: string | undefined
  ): Promise<string[]> {
    const held = new Map(
      ranges.flatMap(({ nodes }) => nodes.map((row) => [row.id, row.revision]))
    );
    const hashed = ranges.map(({ from, nodes }) => ({
      from,
      hash: sha256(formatNodeCheck(nodes)),
    }));
    const missing: string[] = [];
    for (let start: number | null = 0; start !== null; ) {
      const output: NodeCheckOutput = await this.workspace.account.client
        .post(`v1/workspaces/${this.workspace.workspaceId}/node-check`, {
          json: {
            rootId,
            filesAfter,
            archives: this.workspace.archives.leavesOutContents || undefined,
            ranges: hashed.slice(start),
            until,
          } satisfies NodeCheckInput,
        })
        .json<NodeCheckOutput>();
      for (const [id, revision] of output.nodes)
        if (BigInt(held.get(id) ?? '0') < BigInt(revision)) missing.push(id);
      start = output.next === null ? null : start + output.next;
    }
    return missing;
  }
}
