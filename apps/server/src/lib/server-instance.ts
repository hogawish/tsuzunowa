import { database } from '@colanode/server/data/database';

export const readServerInstanceId = async (): Promise<string> => {
  const row = await database
    .selectFrom('server_instance')
    .select('instance_id')
    .where('id', '=', 1)
    .executeTakeFirstOrThrow();
  return row.instance_id;
};
