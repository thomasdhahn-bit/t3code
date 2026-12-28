import { CoordinationQuestionId, CoordinationTaskId } from "@t3tools/contracts/coordination";
import * as Result from "effect/Result";
import { describe, expect, it } from "vite-plus/test";

import * as Board from "./board.ts";
import { boardColumn, startableTasks } from "./schedule.ts";

const id = (value: string) => CoordinationTaskId.make(value);

function add(board: typeof Board.emptyBoard, name: string, extra: Partial<Board.NewTask> = {}) {
  return Result.getOrThrow(Board.addTask(board, { id: id(name), key: name, title: name, ...extra }))
    .board;
}

const columns = (board: typeof Board.emptyBoard) =>
  Object.fromEntries(board.tasks.map((task) => [task.id, boardColumn(board, task)]));

function toReview(board: typeof Board.emptyBoard, name: string) {
  return Result.getOrThrow(
    Board.submitForReview(Result.getOrThrow(Board.startTask(board, id(name))), id(name)),
  );
}

const reason = (result: Result.Result<unknown, { reason: string }>) =>
  Result.isFailure(result) ? result.failure.reason : "succeeded";

describe("coordination board", () => {
  it("returns the existing task for a repeated key", () => {
    const board = add(Board.emptyBoard, "a", { key: "Add  Login" });
    const again = Result.getOrThrow(
      Board.addTask(board, { id: id("b"), key: " add login ", title: "Login again" }),
    );
    expect(again).toMatchObject({ created: false, task: { id: "a" } });
    expect(again.board).toBe(board);
  });

  it("refuses dependency cycles", () => {
    let board = add(Board.emptyBoard, "a");
    board = add(board, "b", { dependsOn: [id("a")] });
    board = add(board, "c", { dependsOn: [id("b")] });
    expect(reason(Board.setDependencies(board, id("a"), [id("c")]))).toBe("dependency_cycle");
    expect(reason(Board.setDependencies(board, id("a"), [id("a")]))).toBe("dependency_cycle");
  });

  it("starts only unblocked tasks that fit the limit and share no paths", () => {
    let board = add(Board.emptyBoard, "a", { paths: ["./src/auth/"] });
    board = add(board, "same-dir", { paths: ["src\\auth\\login.ts"] });
    board = add(board, "sibling", { paths: ["src/authz"] });
    board = add(board, "dependent", { dependsOn: [id("a")] });
    board = add(board, "urgent", { priority: "high" });
    board = add(board, "later");

    expect(startableTasks(board).map((t) => t.id)).toEqual(["urgent", "a", "sibling"]);
    expect(columns(board).dependent).toBe("blocked");
    board = toReview(board, "a");
    // Unmerged changes under review still hold their paths.
    expect(reason(Board.startTask(board, id("same-dir")))).toBe("not_startable");
    board = Result.getOrThrow(Board.recordReview(board, id("a"), []));
    expect(columns(board)).toMatchObject({ a: "done", "same-dir": "ready", dependent: "ready" });
  });

  it("blocks a task while a question about it is open", () => {
    let board = add(Board.emptyBoard, "a");
    const questionId = CoordinationQuestionId.make("q1");
    board = Result.getOrThrow(
      Board.askQuestion(board, { id: questionId, question: "Which DB?", taskIds: [id("a")] }),
    );
    expect(columns(board).a).toBe("blocked");
    board = Result.getOrThrow(Board.answerQuestion(board, questionId, "SQLite"));
    expect(columns(board).a).toBe("ready");
  });

  it("moves minor findings to the backlog and escalates the second rejecting review", () => {
    const findings = [
      { title: "Crash", detail: "", blocking: true },
      { title: "Naming", detail: "", blocking: false },
    ];
    let board = toReview(add(Board.emptyBoard, "a"), "a");
    board = Result.getOrThrow(Board.recordReview(board, id("a"), findings));
    expect(columns(board)).toEqual({ a: "ready", "a.r1.f2": "backlog" });

    board = toReview(board, "a");
    board = Result.getOrThrow(Board.recordReview(board, id("a"), findings));
    expect(columns(board)).toEqual({ a: "review", "a.r1.f2": "backlog" });
    expect(reason(Board.recordReview(board, id("a"), findings))).toBe("review_limit");
    const [question] = board.questions;
    expect(question).toMatchObject({ kind: "review_limit", status: "open" });
    expect(reason(Board.answerQuestion(board, question!.id, "ok"))).toBe("invalid_transition");

    board = Result.getOrThrow(Board.decideReview(board, question!.id, "accept"));
    expect(columns(board).a).toBe("done");
  });
});
