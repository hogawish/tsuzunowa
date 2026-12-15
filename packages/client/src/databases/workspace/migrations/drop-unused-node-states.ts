import { type Migration, sql } from 'kysely';

/**
 * Drops the CRDT states of nodes nothing is waiting to change.
 *
 * Every node that ever arrived from the server used to keep one. In a
 * workspace built by an import that was the larger half of the database and
 * nothing read it: the attributes the screen draws from live in `nodes`. A
 * state is now kept only once a node is edited or changes, and fetched from
 * the server when it is needed again.
 *
 * A node with an unsent local update keeps its state: that update was made
 * against it, and reverting the update needs it.
 */
export const dropUnusedNodeStates: Migration = {
  up: async (db) => {
    await sql`
      delete from node_states
        where id not in (select node_id from node_updates)
    `.execute(db);
  },
  down: async () => {
    // The states are fetched again when they are needed; there is nothing to
    // put back.
  },
};
