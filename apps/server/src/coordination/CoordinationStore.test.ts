import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { CoordinationTaskId } from "@t3tools/contracts/coordination";
import { submitForReview } from "@t3tools/coordination/board";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CoordinationStore from "./CoordinationStore.ts";

const layer = it.layer(
  CoordinationStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
);

const projectId = ProjectId.make("project-1");
const taskId = CoordinationTaskId.make("task-1");

layer("CoordinationStore", (it) => {
  it.effect("never starts a second worker or cloud job for the same work", () =>
    Effect.gen(function* () {
      const store = yield* CoordinationStore.CoordinationStore;
      const task = { id: taskId, key: "api", title: "Build the API", paths: ["apps/server"] };
      yield* store.addTask(projectId, task);
      assert.isFalse((yield* store.addTask(projectId, task)).created);

      const first = yield* store.startAttempt({ projectId, taskId });
      const again = yield* store.startAttempt({ projectId, taskId }).pipe(Effect.flip);
      assert.strictEqual(again._tag, "CoordinationError");

      const job = { jobId: "job-1", projectId, taskId, attempt: first.attempt };
      yield* store.createJob({ ...job, provider: "codex", baseSha: "abc" });
      const repeated = yield* store.createJob({
        ...job,
        jobId: "job-2",
        provider: "codex",
        baseSha: "abc",
      });
      assert.deepStrictEqual([repeated.created, repeated.job.jobId], [false, "job-1"]);

      yield* store.updateBoard(projectId, (board) => submitForReview(board, taskId));
      const board = yield* store.readBoard(projectId);
      assert.deepStrictEqual(
        board.tasks.map((t) => [t.status, t.paths]),
        [["review", ["apps/server"]]],
      );
      assert.lengthOf(yield* store.listAttempts(projectId), 1);
    }),
  );

  it.effect("forgets deleted projects and keeps the others", () =>
    Effect.gen(function* () {
      const store = yield* CoordinationStore.CoordinationStore;
      const sql = yield* SqlClient.SqlClient;
      const deleted = ProjectId.make("project-deleted");
      const kept = ProjectId.make("project-kept");
      for (const id of [deleted, kept]) {
        const task = CoordinationTaskId.make(`${id}-task`);
        yield* store.addTask(id, { id: task, key: "a", title: "A" });
        yield* store.startAttempt({ projectId: id, taskId: task });
        yield* sql`
          INSERT INTO projection_projects (
            project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at
          )
          VALUES (${id}, 'p', ${id}, '[]', 'now', 'now', ${id === deleted ? "now" : null})
        `;
      }

      yield* store.removeDeletedProjects;

      assert.lengthOf((yield* store.readBoard(deleted)).tasks, 0);
      assert.lengthOf(yield* store.listAttempts(deleted), 0);
      assert.lengthOf((yield* store.readBoard(kept)).tasks, 1);
      assert.lengthOf(yield* store.listAttempts(kept), 1);
    }),
  );
});
