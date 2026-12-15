import { sql, type Expression } from 'kysely';

// This is a client-side visibility check for previously cached rows. The
// server independently authorizes all of its reads and writes.
export const cachedNodeOutsideChat = (nodeId: Expression<string> | string) =>
  sql<boolean>`exists (
    with recursive chat_policy_path(parent_id, kind, depth) as (
      select subject.parent_id, subject.type, 1
      from nodes subject
      where subject.id = ${nodeId} and subject.type not in ('chat', 'channel')
      union all
      select parent.parent_id, parent.type, child.depth + 1
      from chat_policy_path child
      join nodes parent on parent.id = child.parent_id
      where parent.type not in ('chat', 'channel') and child.depth < 128
    )
    select 1 from chat_policy_path where parent_id is null and kind = 'space'
  )`;
