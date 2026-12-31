import { sql } from 'kysely';

import {
  databaseAheadByteLimit,
  type DatabaseAheadNode,
  type FileAheadInput,
  type FileAheadOutput,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { chatPolicyAllowsNode } from '@colanode/server/lib/chat-policy';
import { readNodesAhead } from '@colanode/server/lib/database-ahead';
import { canSyncRoot } from '@colanode/server/lib/groups';
import { readSyncPosition } from '@colanode/server/lib/sync-position';
import type { WorkspaceContext } from '@colanode/server/types/api';

const filesPerAnswer = 100;
const filesPerRead = 25;

/** Files that are being added now are left to the stream. */
export const readFilePosition = async (): Promise<string> =>
  (await readSyncPosition('node_updates', null)).revision;

/**
 * The files a device left out of its first sync, once something that shows
 * them is opened. The access is the one the sync itself asks for.
 */
export const readFilesAhead = async (
  workspace: WorkspaceContext,
  { by, ids, after }: FileAheadInput
): Promise<FileAheadOutput> =>
  database
    .transaction()
    .setIsolationLevel('repeatable read')
    .setAccessMode('read only')
    .execute(async (trx) => {
      const found = await trx
        .selectFrom('nodes as n')
        .select(['n.id', 'n.root_id'])
        .where('n.workspace_id', '=', workspace.id)
        .$if(by === 'parent' || by === 'id', (query) =>
          query.where('n.type', '=', 'file')
        )
        .$if(by === 'node', (query) =>
          query.where('n.id', 'in', (eb) =>
            eb
              .selectFrom('node_paths')
              .select('ancestor_id')
              .where('descendant_id', 'in', ids)
          )
        )
        .$if(by !== 'node', (query) =>
          query.where(by === 'id' ? 'n.id' : 'n.parent_id', 'in', ids)
        )
        .where(chatPolicyAllowsNode(sql.ref('n.id'), sql.ref('n.workspace_id')))
        .$if(after !== undefined, (query) =>
          query.where(sql<boolean>`n.id collate "C" > ${after}`)
        )
        .orderBy(sql`n.id collate "C"`)
        .limit(filesPerAnswer + 1)
        .execute();

      const access = new Map<string, boolean>();
      for (const { root_id } of found)
        if (!access.has(root_id))
          access.set(
            root_id,
            await canSyncRoot(workspace.id, workspace.user.id, root_id, trx)
          );

      const page = found.slice(0, filesPerAnswer);
      const nodes: DatabaseAheadNode[] = [];
      const left: string[] = [];
      let bytes = 0;
      for (let index = 0; index < page.length; index += filesPerRead) {
        const byRoot = new Map<string, string[]>();
        for (const { id, root_id } of page.slice(index, index + filesPerRead)) {
          if (!access.get(root_id)) continue;
          const group = byRoot.get(root_id);
          if (group) group.push(id);
          else byRoot.set(root_id, [id]);
        }
        for (const [rootId, group] of byRoot) {
          const read = await readNodesAhead(trx, workspace.id, rootId, group);
          const whole = new Set(read.map((node) => node.id));
          // Together they were too much. One long history must not keep the
          // others from being handed over.
          for (const id of group) {
            if (whole.has(id)) continue;
            const alone = await readNodesAhead(trx, workspace.id, rootId, [id]);
            if (alone.length > 0) read.push(...alone);
            else left.push(id);
          }
          nodes.push(...read);
          bytes += read.reduce((sum, node) => sum + node.state.length, 0);
        }
        const last = index + filesPerRead;
        if (bytes >= databaseAheadByteLimit && last < found.length)
          return { nodes, left, after: found[last - 1]!.id };
      }
      return {
        nodes,
        left,
        after: found.length > page.length ? page.at(-1)!.id : null,
      };
    });
