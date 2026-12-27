import { sql, type Migration } from 'kysely';

export const createUsageMeasurements: Migration = {
  async up(db) {
    // What was read, as it was read. `measured` maps each measure to its
    // number, to null when it could not be read, or to "restart" when a
    // counter had nothing to be compared with.
    await sql`
      CREATE TABLE usage_readings (
        at timestamptz NOT NULL,
        started_at timestamptz NOT NULL,
        seconds double precision,
        measured jsonb NOT NULL,
        PRIMARY KEY (at, started_at)
      )
    `.execute(db);
    // Worked out from the readings, so that a year does not read all of them.
    await sql`
      CREATE TABLE usage_measurements (
        minutes smallint NOT NULL CHECK (minutes IN (60, 1440)),
        bucket timestamptz NOT NULL,
        measure varchar(40) NOT NULL,
        average double precision NOT NULL,
        weight double precision NOT NULL,
        peak double precision NOT NULL,
        peak_at timestamptz NOT NULL,
        PRIMARY KEY (minutes, bucket, measure)
      )
    `.execute(db);
  },
  async down(db) {
    await db.schema.dropTable('usage_measurements').execute();
    await db.schema.dropTable('usage_readings').execute();
  },
};
