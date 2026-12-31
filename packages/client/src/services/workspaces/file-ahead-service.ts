import type { FileAheadFetchMutationOutput } from '@colanode/client/mutations/nodes/file-ahead-fetch';
import type { NodeListQueryInput } from '@colanode/client/queries/nodes/node-list';
import { UnsavedNodesError } from '@colanode/client/services/workspaces/node-service';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import {
  createDebugger,
  fileAheadInputLimit,
  getIdType,
  IdType,
  nodeCatchUpPageSize,
  type DatabaseAheadNode,
  type FileAheadInput,
  type FileAheadOutput,
  type FilePositionOutput,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';

type By = Exclude<FileAheadInput['by'], 'children'>;
type Status = FileAheadFetchMutationOutput['status'];

type Question = {
  id: string;
  answer: Promise<Status>;
  settle: (status: Status) => void;
};

type Request = {
  /** Roots that went away while this was on its way. */
  lost: Set<string>;
  active: boolean;
  /** Deleted while this was on its way. The answer may still have them. */
  deleted: Set<string>;
  /**
   * What the server handed over and could not be stored, with what holds it
   * where that is known. No stream brings these files, so nobody may be told
   * that they are here.
   */
  unsaved: Map<string, string | undefined>;
};

const debug = createDebugger('desktop:service:file-ahead');

// Long enough for the files of one page or gallery to be asked for together.
const GATHER_MS = 10;
const POSITION_RETRIES = [300, 1_000];

/** Where files that were left out stand. Removed with the cursors of a root. */
const positionKey = (rootId: string) => `${rootId}.files`;
const heldKey = (rootId: string, parentId: string) =>
  `${rootId}.files.${parentId}`;

/** A position of its own: an earlier version must not go on from this one. */
export const filesOnOpenCursorKey = (rootId: string) =>
  `${rootId}.files.node.updates`;

/**
 * Files are left out of the first sync of a space, and fetched once something
 * that shows them is opened. Only those from before the sync began: every
 * later change arrives with it as before. So what a page holds is asked for
 * once, and is kept up to date from then on.
 */
export class FileAheadService {
  private readonly waiting = {
    parent: new Map<string, Question>(),
    id: new Map<string, Question>(),
    node: new Map<string, Question>(),
  };
  private readonly asked = {
    parent: new Map<string, Question>(),
    id: new Map<string, Question>(),
    node: new Map<string, Question>(),
  };
  private readonly timers = new Map<By, ReturnType<typeof setTimeout>>();
  private readonly requests = new Set<Request>();
  private position: Promise<string> | undefined;
  private closed = false;

  constructor(private readonly workspace: WorkspaceService) {}

  /**
   * The revision up to which this device leaves out the files of a space, or
   * undefined when it reads them all with the sync.
   */
  public async chooseStart(rootId: string): Promise<string | undefined> {
    if (!this.isSupported) return undefined;
    const fullKey = `${rootId}.node.updates`;
    const rows = await this.workspace.database
      .selectFrom('cursors')
      .select(['key', 'value'])
      .where('key', 'in', [
        fullKey,
        `${fullKey}.chat-disabled`,
        positionKey(rootId),
      ])
      .execute();
    // A full read goes on as one, also when it was only begun.
    if (
      rows.some(
        (row) => row.key.startsWith(fullKey) && String(row.value) !== '0'
      )
    )
      return undefined;
    const saved = rows.find((row) => row.key === positionKey(rootId));
    if (saved) {
      const own = await this.unconfirmedFiles(rootId);
      if (own.length > 0) void this.workspace.nodes.catchUpNodes(own);
      return String(saved.value);
    }

    const revision = await this.readPosition();
    if (revision === undefined) return undefined;
    // A space made here can hold files the server took before it told this
    // device of the space. Left out, they would wait to be uploaded for good.
    if ((await this.unconfirmedFiles(rootId)).length > 0) return undefined;
    await this.save(positionKey(rootId), revision);
    return revision;
  }

  /** Files made here that the server has not sent back yet. */
  private async unconfirmedFiles(rootId: string): Promise<string[]> {
    const files = await this.workspace.database
      .selectFrom('nodes')
      .select('id')
      .where('root_id', '=', rootId)
      .where('type', '=', 'file')
      .where('server_revision', '=', '0')
      .execute();
    return files.map((file) => file.id);
  }

  public invalidate(rootId?: string) {
    if (!rootId) {
      this.closed = true;
      for (const timer of this.timers.values()) clearTimeout(timer);
      this.timers.clear();
      for (const by of ['parent', 'id', 'node'] as const) {
        for (const question of this.waiting[by].values())
          question.settle('failed');
        this.waiting[by].clear();
      }
    }
    for (const request of this.requests) {
      if (rootId) request.lost.add(rootId);
      else request.active = false;
    }
  }

  public noteDeleted(nodeId: string) {
    for (const request of this.requests) request.deleted.add(nodeId);
  }

  public async fetch(by: By, id: string): Promise<Status> {
    if (this.closed || !this.mayLack(by)) return 'skipped';
    const existing = this.waiting[by].get(id) ?? this.asked[by].get(id);
    if (existing) return existing.answer;

    let settle: Question['settle'] = () => {};
    const answer = new Promise<Status>((resolve) => (settle = resolve));
    this.waiting[by].set(id, { id, answer, settle });
    if (!this.timers.has(by))
      this.timers.set(
        by,
        setTimeout(() => {
          this.timers.delete(by);
          void this.flush(by);
        }, GATHER_MS)
      );
    return answer;
  }

  /** Reads all that a node holds, whatever it is, for what is archived. */
  public async fetchChildren(nodeId: string): Promise<Status> {
    if (this.closed) return 'failed';
    const request: Request = {
      lost: new Set(),
      active: true,
      deleted: new Set(),
      unsaved: new Map(),
    };
    this.requests.add(request);
    try {
      await this.read('children', [nodeId], request);
      return request.unsaved.size === 0 ? 'ready' : 'failed';
    } catch (error) {
      debug(`Could not read what ${nodeId} holds: ${error}`);
      return 'failed';
    } finally {
      this.requests.delete(request);
    }
  }

  private mayLack(by: By) {
    const { archives, synchronizer } = this.workspace;
    // Files are not the only thing that stays away once it is archived.
    if (by !== 'parent' && archives?.leavesOutContents && archives.hasAny())
      return true;
    if (by === 'node') return false;
    if (synchronizer.leavesOutAnyFiles()) return true;
    // Where files come with the sync, one named by itself can still be late.
    return by === 'id' && this.isSupported && synchronizer.isReadingAny();
  }

  private get isSupported() {
    return (
      this.workspace.account.app.meta.type === 'web' &&
      !this.workspace.readOnDemand &&
      this.workspace.account.server.server.attributes.filesOnOpen === true
    );
  }

  /** One position serves every space: an early one only leaves out less. */
  private async readPosition(): Promise<string | undefined> {
    this.position ??= this.askPosition();
    try {
      return await this.position;
    } catch (error) {
      this.position = undefined;
      debug(`Could not read the file position: ${error}`);
      return undefined;
    }
  }

  private async askPosition(attempt = 0): Promise<string> {
    try {
      const { revision } = await this.workspace.account.client
        .get(`v1/workspaces/${this.workspace.workspaceId}/file-position`)
        .json<FilePositionOutput>();
      return revision;
    } catch (error) {
      const delay = POSITION_RETRIES[attempt];
      if (delay === undefined || this.closed) throw error;
      await new Promise((resolve) => setTimeout(resolve, delay));
      return this.askPosition(attempt + 1);
    }
  }

  private async save(key: string, value: string) {
    await this.workspace.database
      .insertInto('cursors')
      .values({ key, value, created_at: new Date().toISOString() })
      .onConflict((conflict) => conflict.column('key').doNothing())
      .execute();
  }

  /**
   * Asks for what a query is about to look for in vain. A tab that was open
   * before an update shares this service, and does not ask by itself.
   */
  public noteQuery(filters: NodeListQueryInput['filters']) {
    const named = (name: string) => {
      const filter = filters.find(
        ({ field, operator }) =>
          field.length === 1 &&
          field[0] === name &&
          (operator === 'eq' || operator === 'in')
      );
      const values: unknown[] = filter ? [filter.value].flat() : [];
      return values.filter((value) => typeof value === 'string');
    };
    for (const id of named('id'))
      if (getIdType(id) === IdType.File) void this.fetch('id', id);
    if (named('type').includes('file'))
      for (const id of named('parentId')) void this.fetch('parent', id);
  }

  private async flush(by: By) {
    const questions = [...this.waiting[by].values()];
    this.waiting[by].clear();
    for (const question of questions) this.asked[by].set(question.id, question);
    // A page asks for all its files while each of them asks for itself.
    if (by === 'id')
      await Promise.all(
        [...this.asked.parent.values()].map((question) => question.answer)
      );
    for (
      let index = 0;
      index < questions.length;
      index += fileAheadInputLimit
    ) {
      const part = questions.slice(index, index + fileAheadInputLimit);
      const request: Request = {
        lost: new Set(),
        active: !this.closed,
        deleted: new Set(),
        unsaved: new Map(),
      };
      this.requests.add(request);
      let statuses = new Map<string, Status>();
      try {
        const ids = part.map((question) => question.id);
        statuses =
          by === 'parent'
            ? await this.askParents(ids, request)
            : await this.askNodes(by, ids, request);
      } catch (error) {
        debug(`Could not read files ahead: ${error}`);
      }
      this.requests.delete(request);
      for (const question of part) {
        this.asked[by].delete(question.id);
        question.settle(statuses.get(question.id) ?? 'failed');
      }
    }
  }

  private async askParents(ids: string[], request: Request) {
    const statuses = new Map<string, Status>();
    const parents = await this.workspace.database
      .selectFrom('nodes')
      .select(['id', 'root_id'])
      .where('id', 'in', ids)
      .execute();
    const open = new Map<string, string>();
    for (const { id, root_id } of parents) {
      if (this.workspace.synchronizer.leavesOutFiles(root_id))
        open.set(id, root_id);
      else statuses.set(id, 'skipped');
    }
    if (open.size === 0) return statuses;

    const held = await this.workspace.database
      .selectFrom('cursors')
      .select('key')
      .where(
        'key',
        'in',
        [...open].map(([id, rootId]) => heldKey(rootId, id))
      )
      .execute();
    const heldKeys = new Set(held.map((row) => row.key));
    for (const [id, rootId] of open) {
      if (!heldKeys.has(heldKey(rootId, id))) continue;
      statuses.set(id, 'ready');
      open.delete(id);
    }
    if (open.size === 0) return statuses;

    await this.read('parent', [...open.keys()], request);
    const incomplete = new Set(request.unsaved.values());
    for (const [id, rootId] of open) {
      if (incomplete.has(id) || incomplete.has(undefined)) continue;
      // From here on the sync alone keeps these files up to date.
      if (!this.canRead(rootId, request)) continue;
      await this.save(heldKey(rootId, id), '1');
      statuses.set(id, 'ready');
    }
    return statuses;
  }

  private async askNodes(by: 'id' | 'node', ids: string[], request: Request) {
    const held = await this.readHeld(ids);
    // Deleted here: the server may not know yet.
    const deleted = await this.workspace.database
      .selectFrom('tombstones')
      .select('id')
      .where('id', 'in', ids)
      .execute();
    const gone = new Set(deleted.map((row) => row.id));
    const wanted = ids.filter((id) => !held.has(id) && !gone.has(id));
    if (wanted.length > 0) {
      await this.read(by, wanted, request);
      for (const id of await this.readHeld(wanted)) held.add(id);
    }
    return new Map<string, Status>(
      ids.map((id) => [
        id,
        held.has(id) ? 'ready' : request.unsaved.has(id) ? 'failed' : 'missing',
      ])
    );
  }

  private async readHeld(ids: string[]) {
    const rows = await this.workspace.database
      .selectFrom('nodes')
      .select('id')
      .where('id', 'in', ids)
      .execute();
    return new Set(rows.map((row) => row.id));
  }

  private async read(
    by: FileAheadInput['by'],
    ids: string[],
    request: Request
  ) {
    let after: string | null = null;
    do {
      const input: FileAheadInput = { by, ids, ...(after && { after }) };
      const answer: FileAheadOutput = await this.workspace.account.client
        .post(`v1/workspaces/${this.workspace.workspaceId}/file-ahead`, {
          json: input,
        })
        .json<FileAheadOutput>();
      await this.write(answer.nodes, request);
      await this.readLeft(answer.left, request);
      after = answer.after;
    } while (after !== null);
  }

  private async readLeft(ids: string[], request: Request) {
    for (let index = 0; index < ids.length; index += nodeCatchUpPageSize)
      try {
        await this.workspace.nodes.readNodesNow(
          ids.slice(index, index + nodeCatchUpPageSize),
          (id) =>
            request.active &&
            request.lost.size === 0 &&
            !request.deleted.has(id),
          () => {}
        );
      } catch (error) {
        if (!(error instanceof UnsavedNodesError)) throw error;
        for (const id of error.nodeIds) request.unsaved.set(id, undefined);
      }
  }

  private async write(nodes: DatabaseAheadNode[], request: Request) {
    const byRoot = new Map<string, DatabaseAheadNode[]>();
    for (const node of nodes) {
      const group = byRoot.get(node.rootId);
      if (group) group.push(node);
      else byRoot.set(node.rootId, [node]);
    }
    for (const [rootId, group] of byRoot) {
      const current = () =>
        this.canRead(rootId, request) &&
        !group.some((node) => request.deleted.has(node.id));
      if (!current()) throw new Error('The space changed.');
      const unsaved = await this.workspace.nodes.createNodesAhead(
        group,
        current,
        (id) => this.canRead(rootId, request) && !request.deleted.has(id)
      );
      for (const { id, state } of unsaved)
        request.unsaved.set(id, readParentId(state));
      if (!current()) throw new Error('The space changed.');
    }
  }

  private canRead(rootId: string, request: Request) {
    const membership = this.workspace.collaborations.getCollaboration(rootId);
    return (
      request.active &&
      !request.lost.has(rootId) &&
      !!membership &&
      !membership.deleted_at
    );
  }
}

const readParentId = (state: string): string | undefined => {
  try {
    return new YDoc(state).getObject<{ parentId?: string }>().parentId;
  } catch {
    return undefined;
  }
};
