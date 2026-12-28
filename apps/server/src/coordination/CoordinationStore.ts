import { addTask, emptyBoard, startTask, type NewTask } from "@t3tools/coordination/board";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  CoordinationError,
  CoordinationQuestion,
  CoordinationTask,
  CoordinationTaskId,
  type CoordinationBoard,
} from "@t3tools/contracts/coordination";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as SqlSchema from "effect/sql/SqlSchema";

import { PersistenceDecodeError, PersistenceSqlError } from "../persistence/Errors.ts";
import { runCoordinationMigrations } from "./Migrations.ts";

export const AttemptStatus = Schema.Literals([
  "starting",
  "running",
  "succeeded",
  "failed",
  "cancelled",
  "timed_out",
  "usage_limited",
]);
export type AttemptStatus = typeof AttemptStatus.Type;

export const TaskAttempt = Schema.Struct({
  projectId: ProjectId,
  taskId: CoordinationTaskId,
  attempt: Schema.Int,
  status: AttemptStatus,
  threadId: Schema.NullOr(ThreadId),
  branch: Schema.NullOr(Schema.String),
  commit: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type TaskAttempt = typeof TaskAttempt.Type;

export const JobStatus = Schema.Literals([
  "starting",
  "running",
  /** The start may or may not have reached the provider; the maintainer decides (ADR-009). */
  "needs_reconciliation",
  "succeeded",
  "failed",
  "cancelled",
]);
export type JobStatus = typeof JobStatus.Type;

export const CloudJob = Schema.Struct({
  jobId: Schema.String,
  projectId: ProjectId,
  taskId: CoordinationTaskId,
  attempt: Schema.Int,
  provider: Schema.String,
  status: JobStatus,
  baseSha: Schema.String,
  externalId: Schema.NullOr(Schema.String),
  url: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  outputPath: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type CloudJob = typeof CloudJob.Type;

export type CoordinationStoreError = PersistenceSqlError | PersistenceDecodeError;

/** Persists boards, worker attempts and cloud jobs. The rules live in `@t3tools/coordination`. */
export class CoordinationStore extends Context.Service<
  CoordinationStore,
  {
    readonly readBoard: (
      projectId: ProjectId,
    ) => Effect.Effect<CoordinationBoard, CoordinationStoreError>;
    /** Applies one rule to the stored board and saves the result, all in one transaction. */
    readonly updateBoard: (
      projectId: ProjectId,
      change: (board: CoordinationBoard) => Result.Result<CoordinationBoard, CoordinationError>,
    ) => Effect.Effect<CoordinationBoard, CoordinationStoreError | CoordinationError>;
    readonly addTask: (
      projectId: ProjectId,
      task: NewTask,
    ) => Effect.Effect<
      { readonly task: CoordinationTask; readonly created: boolean },
      CoordinationStoreError | CoordinationError
    >;
    /**
     * Marks a task as running and records the attempt in the same transaction, before any worker
     * starts (ADR-005). Fails for a task that already runs, so a restart cannot start it twice.
     */
    readonly startAttempt: (input: {
      readonly projectId: ProjectId;
      readonly taskId: CoordinationTaskId;
      readonly maxParallel?: number;
    }) => Effect.Effect<TaskAttempt, CoordinationStoreError | CoordinationError>;
    readonly updateAttempt: (
      input: Pick<TaskAttempt, "taskId" | "attempt"> &
        Partial<Pick<TaskAttempt, "status" | "threadId" | "branch" | "commit" | "error">>,
    ) => Effect.Effect<void, CoordinationStoreError>;
    readonly listAttempts: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<TaskAttempt>, CoordinationStoreError>;
    /** Records the intent to start a cloud job, or returns the one this attempt already has. */
    readonly createJob: (
      input: Pick<CloudJob, "jobId" | "projectId" | "taskId" | "attempt" | "provider" | "baseSha">,
    ) => Effect.Effect<
      { readonly job: CloudJob; readonly created: boolean },
      CoordinationStoreError
    >;
    readonly updateJob: (
      input: Pick<CloudJob, "jobId"> &
        Partial<
          Pick<CloudJob, "status" | "externalId" | "url" | "branch" | "outputPath" | "error">
        >,
    ) => Effect.Effect<void, CoordinationStoreError>;
    readonly listJobs: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<CloudJob>, CoordinationStoreError>;
    /** Forgets everything about one project. */
    readonly removeProject: (projectId: ProjectId) => Effect.Effect<void, CoordinationStoreError>;
    /** Catches up on projects that were deleted while nothing was listening. */
    readonly removeDeletedProjects: Effect.Effect<void, CoordinationStoreError>;
  }
>()("t3/coordination/CoordinationStore") {}

const TaskRow = Schema.Struct({
  ...CoordinationTask.fields,
  dependsOn: Schema.fromJsonString(CoordinationTask.fields.dependsOn),
  paths: Schema.fromJsonString(CoordinationTask.fields.paths),
});
const QuestionRow = Schema.Struct({
  ...CoordinationQuestion.fields,
  taskIds: Schema.fromJsonString(CoordinationQuestion.fields.taskIds),
});

const encodeTask = Schema.encodeEffect(TaskRow);
const encodeQuestion = Schema.encodeEffect(QuestionRow);

function toStoreError(operation: string) {
  return (cause: SqlError.SqlError | Schema.SchemaError): CoordinationStoreError =>
    Schema.isSchemaError(cause)
      ? PersistenceDecodeError.fromSchemaError(operation, cause)
      : new PersistenceSqlError({ operation, cause });
}

/** Like `toStoreError`, but a rule's `CoordinationError` reaches the caller unchanged. */
function toChangeError(operation: string) {
  return (error: CoordinationError | SqlError.SqlError | Schema.SchemaError) =>
    error._tag === "CoordinationError" ? error : toStoreError(operation)(error);
}

const PROJECT_TABLES = [
  "coord_task",
  "coord_question",
  "coord_task_attempt",
  "coord_job",
  "coord_coordinator",
  "coord_memory",
] as const;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* runCoordinationMigrations;

  const now = Effect.map(DateTime.now, DateTime.formatIso);

  const taskRows = SqlSchema.findAll({
    Request: ProjectId,
    Result: TaskRow,
    execute: (projectId) => sql`
      SELECT task_id AS "id", task_key AS "key", title, description, status, priority,
        depends_on_json AS "dependsOn", paths_json AS "paths", review_rounds AS "reviewRounds"
      FROM coord_task WHERE project_id = ${projectId} ORDER BY position
    `,
  });
  const questionRows = SqlSchema.findAll({
    Request: ProjectId,
    Result: QuestionRow,
    execute: (projectId) => sql`
      SELECT question_id AS "id", kind, question, task_ids_json AS "taskIds", status, answer
      FROM coord_question WHERE project_id = ${projectId} ORDER BY position
    `,
  });

  const attemptColumns = sql.literal(`
    project_id AS "projectId", task_id AS "taskId", attempt, status, thread_id AS "threadId",
    branch, commit_sha AS "commit", error, created_at AS "createdAt", updated_at AS "updatedAt"
  `);
  const attemptRows = SqlSchema.findAll({
    Request: ProjectId,
    Result: TaskAttempt,
    execute: (projectId) => sql`
      SELECT ${attemptColumns} FROM coord_task_attempt
      WHERE project_id = ${projectId} ORDER BY created_at, task_id, attempt
    `,
  });

  const jobColumns = sql.literal(`
    job_id AS "jobId", project_id AS "projectId", task_id AS "taskId", attempt, provider, status,
    base_sha AS "baseSha", external_id AS "externalId", url, branch, output_path AS "outputPath",
    error, created_at AS "createdAt", updated_at AS "updatedAt"
  `);
  const jobRows = SqlSchema.findAll({
    Request: ProjectId,
    Result: CloudJob,
    execute: (projectId) => sql`
      SELECT ${jobColumns} FROM coord_job
      WHERE project_id = ${projectId} ORDER BY created_at, job_id
    `,
  });
  const jobByAttempt = SqlSchema.findAll({
    Request: Schema.Struct({ taskId: CoordinationTaskId, attempt: Schema.Int }),
    Result: CloudJob,
    execute: ({ taskId, attempt }) => sql`
      SELECT ${jobColumns} FROM coord_job WHERE task_id = ${taskId} AND attempt = ${attempt}
    `,
  });

  const loadBoard = Effect.fnUntraced(function* (projectId: ProjectId) {
    const tasks = yield* taskRows(projectId);
    const questions = yield* questionRows(projectId);
    return tasks.length === 0 && questions.length === 0 ? emptyBoard : { tasks, questions };
  });

  // Rules never remove or reorder entries and keep unchanged ones identical, so only write the rest.
  const saveBoard = Effect.fnUntraced(function* (
    projectId: ProjectId,
    previous: CoordinationBoard,
    next: CoordinationBoard,
  ) {
    for (const [position, task] of next.tasks.entries()) {
      if (task === previous.tasks[position]) continue;
      const row = yield* encodeTask(task);
      yield* sql`
        INSERT INTO coord_task (
          project_id, task_id, position, task_key, title, description, status, priority,
          depends_on_json, paths_json, review_rounds
        )
        VALUES (
          ${projectId}, ${row.id}, ${position}, ${row.key}, ${row.title}, ${row.description},
          ${row.status}, ${row.priority}, ${row.dependsOn}, ${row.paths}, ${row.reviewRounds}
        )
        ON CONFLICT (project_id, task_id) DO UPDATE SET
          title = excluded.title, description = excluded.description, status = excluded.status,
          priority = excluded.priority, depends_on_json = excluded.depends_on_json,
          paths_json = excluded.paths_json, review_rounds = excluded.review_rounds
      `;
    }
    for (const [position, question] of next.questions.entries()) {
      if (question === previous.questions[position]) continue;
      const row = yield* encodeQuestion(question);
      yield* sql`
        INSERT INTO coord_question (
          project_id, question_id, position, kind, question, task_ids_json, status, answer
        )
        VALUES (
          ${projectId}, ${row.id}, ${position}, ${row.kind}, ${row.question}, ${row.taskIds},
          ${row.status}, ${row.answer}
        )
        ON CONFLICT (project_id, question_id) DO UPDATE SET
          status = excluded.status, answer = excluded.answer
      `;
    }
  });

  const changeBoard = Effect.fnUntraced(function* <A extends { readonly board: CoordinationBoard }>(
    projectId: ProjectId,
    change: (board: CoordinationBoard) => Result.Result<A, CoordinationError>,
  ) {
    const board = yield* loadBoard(projectId);
    const changed = change(board);
    if (Result.isFailure(changed)) return yield* changed.failure;
    yield* saveBoard(projectId, board, changed.success.board);
    return changed.success;
  });

  const removeProject = (projectId: ProjectId) =>
    Effect.forEach(
      PROJECT_TABLES,
      (table) => sql`DELETE FROM ${sql(table)} WHERE project_id = ${projectId}`,
      { discard: true },
    ).pipe(sql.withTransaction, Effect.mapError(toStoreError("CoordinationStore.removeProject")));

  return CoordinationStore.of({
    readBoard: Effect.fn("CoordinationStore.readBoard")((projectId) =>
      loadBoard(projectId).pipe(
        sql.withTransaction,
        Effect.mapError(toStoreError("CoordinationStore.readBoard")),
      ),
    ),
    updateBoard: Effect.fn("CoordinationStore.updateBoard")((projectId, change) =>
      changeBoard(projectId, (board) =>
        Result.map(change(board), (next) => ({ board: next })),
      ).pipe(
        sql.withTransaction,
        Effect.mapError(toChangeError("CoordinationStore.updateBoard")),
        Effect.map(({ board }) => board),
      ),
    ),
    addTask: Effect.fn("CoordinationStore.addTask")((projectId, input) =>
      changeBoard(projectId, (board) => addTask(board, input)).pipe(
        sql.withTransaction,
        Effect.mapError(toChangeError("CoordinationStore.addTask")),
        Effect.map(({ task, created }) => ({ task, created })),
      ),
    ),
    startAttempt: Effect.fn("CoordinationStore.startAttempt")((input) =>
      Effect.gen(function* () {
        const { projectId, taskId, maxParallel } = input;
        yield* changeBoard(projectId, (board) =>
          Result.map(startTask(board, taskId, maxParallel), (next) => ({ board: next })),
        );
        const createdAt = yield* now;
        const [last] = yield* sql<{ readonly attempt: number | null }>`
          SELECT MAX(attempt) AS "attempt" FROM coord_task_attempt WHERE task_id = ${taskId}
        `;
        const attempt = (last?.attempt ?? 0) + 1;
        yield* sql`
          INSERT INTO coord_task_attempt (
            task_id, attempt, project_id, status, created_at, updated_at
          )
          VALUES (${taskId}, ${attempt}, ${projectId}, 'starting', ${createdAt}, ${createdAt})
        `;
        return {
          projectId,
          taskId,
          attempt,
          status: "starting" as const,
          threadId: null,
          branch: null,
          commit: null,
          error: null,
          createdAt,
          updatedAt: createdAt,
        };
      }).pipe(
        sql.withTransaction,
        Effect.mapError(toChangeError("CoordinationStore.startAttempt")),
      ),
    ),
    updateAttempt: Effect.fn("CoordinationStore.updateAttempt")((input) =>
      Effect.flatMap(
        now,
        (updatedAt) => sql`
          UPDATE coord_task_attempt SET
            status = COALESCE(${input.status ?? null}, status),
            thread_id = COALESCE(${input.threadId ?? null}, thread_id),
            branch = COALESCE(${input.branch ?? null}, branch),
            commit_sha = COALESCE(${input.commit ?? null}, commit_sha),
            error = COALESCE(${input.error ?? null}, error),
            updated_at = ${updatedAt}
          WHERE task_id = ${input.taskId} AND attempt = ${input.attempt}
        `,
      ).pipe(Effect.asVoid, Effect.mapError(toStoreError("CoordinationStore.updateAttempt"))),
    ),
    listAttempts: Effect.fn("CoordinationStore.listAttempts")((projectId) =>
      attemptRows(projectId).pipe(Effect.mapError(toStoreError("CoordinationStore.listAttempts"))),
    ),
    createJob: Effect.fn("CoordinationStore.createJob")((input) =>
      Effect.gen(function* () {
        const existing = yield* jobByAttempt(input);
        if (existing[0]) return { job: existing[0], created: false };
        const createdAt = yield* now;
        yield* sql`
          INSERT INTO coord_job (
            job_id, project_id, task_id, attempt, provider, status, base_sha, created_at, updated_at
          )
          VALUES (
            ${input.jobId}, ${input.projectId}, ${input.taskId}, ${input.attempt},
            ${input.provider}, 'starting', ${input.baseSha}, ${createdAt}, ${createdAt}
          )
        `;
        const [job] = yield* jobByAttempt(input);
        return { job: job!, created: true };
      }).pipe(sql.withTransaction, Effect.mapError(toStoreError("CoordinationStore.createJob"))),
    ),
    updateJob: Effect.fn("CoordinationStore.updateJob")((input) =>
      Effect.flatMap(
        now,
        (updatedAt) => sql`
          UPDATE coord_job SET
            status = COALESCE(${input.status ?? null}, status),
            external_id = COALESCE(${input.externalId ?? null}, external_id),
            url = COALESCE(${input.url ?? null}, url),
            branch = COALESCE(${input.branch ?? null}, branch),
            output_path = COALESCE(${input.outputPath ?? null}, output_path),
            error = COALESCE(${input.error ?? null}, error),
            updated_at = ${updatedAt}
          WHERE job_id = ${input.jobId}
        `,
      ).pipe(Effect.asVoid, Effect.mapError(toStoreError("CoordinationStore.updateJob"))),
    ),
    listJobs: Effect.fn("CoordinationStore.listJobs")((projectId) =>
      jobRows(projectId).pipe(Effect.mapError(toStoreError("CoordinationStore.listJobs"))),
    ),
    removeProject: Effect.fn("CoordinationStore.removeProject")(removeProject),
    removeDeletedProjects: Effect.gen(function* () {
      const rows = yield* sql<{ readonly projectId: ProjectId }>`
        SELECT project_id AS "projectId" FROM projection_projects WHERE deleted_at IS NOT NULL
      `.pipe(Effect.mapError(toStoreError("CoordinationStore.removeDeletedProjects")));
      yield* Effect.forEach(rows, (row) => removeProject(row.projectId), { discard: true });
    }).pipe(Effect.withSpan("CoordinationStore.removeDeletedProjects")),
  });
});

export const layer = Layer.effect(CoordinationStore, make);
