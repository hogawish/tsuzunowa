import type { Kysely, Transaction } from 'kysely';

import type { WorkspaceDatabaseSchema } from '@colanode/client/databases';
import type { SyncRecordResultsData } from '@colanode/core';

const write = async (
  trx: Transaction<WorkspaceDatabaseSchema>,
  item: SyncRecordResultsData
) => {
  if (item.type === 'result') {
    const values = {
      root_id: item.rootId,
      data: JSON.stringify(item.data),
    };
    await trx
      .insertInto('record_results')
      .values({ record_id: item.recordId, ...values })
      .onConflict((conflict) =>
        conflict.column('record_id').doUpdateSet(values)
      )
      .execute();
    return;
  }
  const values = {
    node_revision: item.nodeRevision,
    tombstone_revision: item.tombstoneRevision,
  };
  await trx
    .insertInto('result_progress')
    .values({ root_id: item.rootId, ...values })
    .onConflict((conflict) => conflict.column('root_id').doUpdateSet(values))
    .execute();
};

/** Saves what the server calculated, in the order it was sent. */
export const saveRecordResults = (
  database: Kysely<WorkspaceDatabaseSchema>,
  items: readonly SyncRecordResultsData[]
) =>
  database.transaction().execute(async (trx) => {
    for (const item of items) await write(trx, item);
  });
