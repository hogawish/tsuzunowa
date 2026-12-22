import type {
  NotionRepairFollowupInput,
  NotionRepairFollowupResult,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { eventBus } from '@colanode/server/lib/event-bus';
import type { AccountContext } from '@colanode/server/types/api';

import { previewColumnRepair } from './notion-repair-column';
import { previewInlineViewRepair } from './notion-repair-inline-views';
import {
  readRepairUser,
  repairConflict,
  repairHash,
  repairUnavailable,
} from './notion-repair-context';
import { previewParentRepair } from './notion-repair-parent';
import { previewRowBodyRepair } from './notion-repair-row-body';

const planners = {
  'row-body': previewRowBodyRepair,
  parent: previewParentRepair,
  column: previewColumnRepair,
  'inline-views': previewInlineViewRepair,
};

export async function runRepairFollowup(
  workspaceId: string,
  account: AccountContext,
  candidate: NotionRepairFollowupInput,
  approval?: string
): Promise<NotionRepairFollowupResult> {
  const lock = approval !== undefined;
  const operationId = repairHash(['notion-repair-v1', workspaceId, candidate]);
  for (let attempt = 0; ; attempt++) {
    try {
      const { result, events } = await database
        .transaction()
        .setIsolationLevel(
          !lock
            ? 'repeatable read'
            : candidate.kind === 'parent'
              ? 'read committed'
              : 'serializable'
        )
        .execute(async (trx) => {
          const user = await readRepairUser(trx, workspaceId, account, lock);
          if (!user) throw repairUnavailable();
          const ctx = { trx, user, lock };
          const plan = await (candidate.kind === 'row-body'
            ? planners['row-body'](ctx, candidate)
            : candidate.kind === 'parent'
              ? planners.parent(ctx, candidate)
              : candidate.kind === 'column'
                ? planners.column(ctx, candidate)
                : planners['inline-views'](ctx, candidate));
          const result = { operationId, candidate, details: plan.details };
          if (
            plan.status === 'already-applied' ||
            (!lock && plan.status === 'blocked')
          )
            return { result: { ...result, status: plan.status } };
          if (plan.status === 'blocked' || !plan.apply)
            throw repairConflict(
              'The proposed repair is blocked (' +
                String(plan.details.reason ?? 'no-applicable-change') +
                '). Inspect a fresh preview.'
            );
          const expected = repairHash([operationId, user.id, plan.version]);
          if (!lock)
            return {
              result: {
                ...result,
                status: 'ready' as const,
                approval: expected,
              },
            };
          if (approval !== expected)
            throw repairConflict(
              'The preview is stale. Review the repair again.'
            );
          return {
            result: { ...result, status: 'applied' as const },
            events: await plan.apply(),
          };
        });
      for (const event of events ?? []) eventBus.publish(event);
      return result;
    } catch (error) {
      const code =
        error && typeof error === 'object' && 'code' in error
          ? error.code
          : undefined;
      if (lock && (code === '40001' || code === '40P01' || code === '23505')) {
        if (attempt < 2) continue;
        throw repairConflict(
          'The target is busy. Prepare a fresh preview before applying.'
        );
      }
      throw error;
    }
  }
}
