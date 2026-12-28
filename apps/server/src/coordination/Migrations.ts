import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * The fork's own migration history, so upstream's numbering never collides with it (ADR-003).
 * Never edit a released migration; append the next number.
 */
const migrations = {
  "1_CoordinationTables": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    // task_id is unique on its own because a worker's command id derives from it (ADR-005).
    yield* sql`
      CREATE TABLE coord_task (
        project_id TEXT NOT NULL,
        task_id TEXT NOT NULL UNIQUE,
        position INTEGER NOT NULL,
        task_key TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        status TEXT NOT NULL,
        priority TEXT NOT NULL,
        depends_on_json TEXT NOT NULL,
        paths_json TEXT NOT NULL,
        review_rounds INTEGER NOT NULL,
        PRIMARY KEY (project_id, task_id),
        UNIQUE (project_id, task_key)
      )
    `;
    yield* sql`
      CREATE TABLE coord_question (
        project_id TEXT NOT NULL,
        question_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        kind TEXT NOT NULL,
        question TEXT NOT NULL,
        task_ids_json TEXT NOT NULL,
        status TEXT NOT NULL,
        answer TEXT,
        PRIMARY KEY (project_id, question_id)
      )
    `;
    yield* sql`
      CREATE TABLE coord_task_attempt (
        task_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        project_id TEXT NOT NULL,
        status TEXT NOT NULL,
        thread_id TEXT,
        branch TEXT,
        commit_sha TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (task_id, attempt)
      )
    `;
    yield* sql`CREATE INDEX coord_task_attempt_project ON coord_task_attempt (project_id)`;
    // One cloud job per attempt, so a restart can never start a second one (ADR-009).
    yield* sql`
      CREATE TABLE coord_job (
        job_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        provider TEXT NOT NULL,
        status TEXT NOT NULL,
        base_sha TEXT NOT NULL,
        external_id TEXT,
        url TEXT,
        branch TEXT,
        output_path TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (task_id, attempt)
      )
    `;
    yield* sql`CREATE INDEX coord_job_project ON coord_job (project_id)`;
    // At most one coordinator per project (ADR-004).
    yield* sql`
      CREATE TABLE coord_coordinator (
        project_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL
      )
    `;
    yield* sql`
      CREATE TABLE coord_memory (
        entry_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        version INTEGER NOT NULL,
        source TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `;
    yield* sql`CREATE INDEX coord_memory_project ON coord_memory (project_id, kind)`;
  }),
};

export const runCoordinationMigrations = Migrator.make({})({
  loader: Migrator.fromRecord(migrations),
  table: "coord_migrations",
});
