import { sql, type Expression, type RawBuilder } from 'kysely';

import { database } from '@colanode/server/data/database';
import { config } from '@colanode/server/lib/config';

const maxAncestryNodes = 128;

export const nodeOutsideConversations = (
  nodeId: Expression<string> | string,
  workspaceId: Expression<string> | string
): RawBuilder<boolean> => {
  // A blocked or missing parent prevents the walk from reaching the Space.
  // The depth bound also handles cycles without trusting root_id or node_paths.
  return sql<boolean>`exists (
    with recursive chat_policy_path(parent_id, kind, depth) as (
      select subject.parent_id, subject.type, 1
      from nodes subject
      where subject.id = ${nodeId}
        and subject.workspace_id = ${workspaceId}
        and subject.type not in ('chat', 'channel')
      union all
      select parent.parent_id, parent.type, child.depth + 1
      from chat_policy_path child
      join nodes parent on parent.id = child.parent_id
      where parent.workspace_id = ${workspaceId}
        and parent.type not in ('chat', 'channel')
        and child.depth < ${maxAncestryNodes}
    )
    select 1 from chat_policy_path where parent_id is null and kind = 'space'
  )`;
};

// Supplement the caller's ACL check for an existing, persisted node.
export const chatPolicyAllowsNode = (
  nodeId: Expression<string> | string,
  workspaceId: Expression<string> | string
): RawBuilder<boolean> =>
  config.chat.enabled
    ? sql<boolean>`true`
    : nodeOutsideConversations(nodeId, workspaceId);

export const canReadChatNode = async (
  workspaceId: string,
  nodeId: string
): Promise<boolean> => {
  if (config.chat.enabled) return true;
  const result = await database
    .selectNoFrom(chatPolicyAllowsNode(nodeId, workspaceId).as('allowed'))
    .executeTakeFirstOrThrow();
  return result.allowed;
};
