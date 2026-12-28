import {
  CoordinationError,
  CoordinationQuestionId,
  CoordinationTaskId,
  type CoordinationBoard,
  type CoordinationErrorReason,
  type CoordinationQuestion,
  type CoordinationReviewDecision,
  type CoordinationReviewFinding,
  type CoordinationTask,
  type CoordinationTaskPriority,
  type CoordinationTaskStatus,
} from "@t3tools/contracts/coordination";
import * as Result from "effect/Result";

import { startRefusal } from "./schedule.ts";

/** Rejecting reviews after which the maintainer decides instead of another rework. */
export const MAX_REVIEW_ROUNDS = 2;

export const emptyBoard: CoordinationBoard = { tasks: [], questions: [] };

export type BoardResult = Result.Result<CoordinationBoard, CoordinationError>;

export interface NewTask {
  readonly id: CoordinationTaskId;
  readonly key: string;
  readonly title: string;
  readonly description?: string;
  readonly priority?: CoordinationTaskPriority;
  readonly dependsOn?: ReadonlyArray<CoordinationTaskId>;
  readonly paths?: ReadonlyArray<string>;
  readonly backlog?: boolean;
}

function fail(reason: CoordinationErrorReason, message: string) {
  return Result.fail(new CoordinationError({ reason, message }));
}

const normalizeKey = (key: string) => key.trim().replace(/\s+/g, " ").toLowerCase();

function normalizePath(path: string): string | null {
  const unified = path.trim().replaceAll("\\", "/");
  const segments = unified.split("/").filter((segment) => segment !== "" && segment !== ".");
  const invalid =
    unified === "" ||
    unified.startsWith("/") ||
    /^[a-z]:/i.test(unified) ||
    unified.includes("*") ||
    segments.includes("..");
  return invalid ? null : segments.join("/") || ".";
}

function findTask(board: CoordinationBoard, id: CoordinationTaskId) {
  const task = board.tasks.find((t) => t.id === id);
  return task ? Result.succeed(task) : fail("task_not_found", `No task ${id}.`);
}

function replaceTask(board: CoordinationBoard, next: CoordinationTask): CoordinationBoard {
  return { ...board, tasks: board.tasks.map((t) => (t.id === next.id ? next : t)) };
}

/** Questions that only concerned this task no longer need an answer. */
function withdrawQuestionsFor(
  board: CoordinationBoard,
  id: CoordinationTaskId,
  kind?: CoordinationQuestion["kind"],
): CoordinationBoard {
  return {
    ...board,
    questions: board.questions.map((q) =>
      q.status === "open" &&
      (kind === undefined || q.kind === kind) &&
      q.taskIds.length === 1 &&
      q.taskIds[0] === id
        ? { ...q, status: "withdrawn" }
        : q,
    ),
  };
}

function move(
  board: CoordinationBoard,
  id: CoordinationTaskId,
  from: ReadonlyArray<CoordinationTaskStatus>,
  to: CoordinationTaskStatus,
): BoardResult {
  return Result.flatMap(findTask(board, id), (task) =>
    from.includes(task.status)
      ? Result.succeed(replaceTask(board, { ...task, status: to }))
      : fail("invalid_transition", `Task ${id} is ${task.status} and cannot become ${to}.`),
  );
}

function dependsTransitively(
  board: CoordinationBoard,
  from: ReadonlyArray<CoordinationTaskId>,
  target: CoordinationTaskId,
): boolean {
  const byId = new Map(board.tasks.map((t) => [t.id, t]));
  const seen = new Set<CoordinationTaskId>();
  const queue = [...from];
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    if (id === target) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    queue.push(...(byId.get(id)?.dependsOn ?? []));
  }
  return false;
}

/**
 * Adds a task, or returns the existing one with the same key unchanged, so that a coordinator that
 * repeats itself after a restart or compaction creates nothing twice.
 */
export function addTask(
  board: CoordinationBoard,
  input: NewTask,
): Result.Result<
  { board: CoordinationBoard; task: CoordinationTask; created: boolean },
  CoordinationError
> {
  const key = normalizeKey(input.key);
  const existing = board.tasks.find((t) => t.key === key);
  if (existing) return Result.succeed({ board, task: existing, created: false });
  if (board.tasks.some((t) => t.id === input.id)) {
    return fail("duplicate_id", `Task id ${input.id} is already used.`);
  }
  const dependsOn = [...new Set(input.dependsOn)];
  const unknown = dependsOn.find((id) => !board.tasks.some((t) => t.id === id));
  if (unknown !== undefined) return fail("task_not_found", `No task ${unknown}.`);
  const paths: Array<string> = [];
  for (const raw of input.paths ?? []) {
    const path = normalizePath(raw);
    if (path === null) {
      return fail("invalid_path", `"${raw}" is not a repository-relative file or directory.`);
    }
    paths.push(path);
  }
  const task: CoordinationTask = {
    id: input.id,
    key,
    title: input.title,
    description: input.description ?? "",
    status: input.backlog ? "backlog" : "planned",
    priority: input.priority ?? "normal",
    dependsOn,
    paths: [...new Set(paths)],
    reviewRounds: 0,
  };
  return Result.succeed({
    board: { ...board, tasks: [...board.tasks, task] },
    task,
    created: true,
  });
}

/** Replaces the dependencies of a task that has not started. */
export function setDependencies(
  board: CoordinationBoard,
  id: CoordinationTaskId,
  dependsOn: ReadonlyArray<CoordinationTaskId>,
): BoardResult {
  return Result.flatMap(findTask(board, id), (task): BoardResult => {
    if (task.status !== "backlog" && task.status !== "planned") {
      return fail(
        "invalid_transition",
        `Task ${id} is ${task.status}; its dependencies are fixed.`,
      );
    }
    const unknown = dependsOn.find((dep) => !board.tasks.some((t) => t.id === dep));
    if (unknown !== undefined) return fail("task_not_found", `No task ${unknown}.`);
    if (dependsTransitively(board, dependsOn, id)) {
      return fail("dependency_cycle", `These dependencies would make task ${id} wait for itself.`);
    }
    return Result.succeed(replaceTask(board, { ...task, dependsOn: [...new Set(dependsOn)] }));
  });
}

export const planTask = (board: CoordinationBoard, id: CoordinationTaskId) =>
  move(board, id, ["backlog"], "planned");

export const deferTask = (board: CoordinationBoard, id: CoordinationTaskId) =>
  move(board, id, ["planned"], "backlog");

export function startTask(
  board: CoordinationBoard,
  id: CoordinationTaskId,
  maxParallel?: number,
): BoardResult {
  return Result.flatMap(findTask(board, id), (task): BoardResult => {
    const refusal = startRefusal(board, task, maxParallel);
    return refusal === null
      ? Result.succeed(replaceTask(board, { ...task, status: "running" }))
      : fail("not_startable", refusal);
  });
}

export const submitForReview = (board: CoordinationBoard, id: CoordinationTaskId) =>
  move(board, id, ["running"], "review");

export const failTask = (board: CoordinationBoard, id: CoordinationTaskId) =>
  move(board, id, ["running"], "failed");

export const retryTask = (board: CoordinationBoard, id: CoordinationTaskId) =>
  move(board, id, ["failed"], "planned");

export const cancelTask = (board: CoordinationBoard, id: CoordinationTaskId) =>
  Result.map(
    move(board, id, ["backlog", "planned", "running", "review", "failed"], "cancelled"),
    (next) => withdrawQuestionsFor(next, id),
  );

export const reopenTask = (board: CoordinationBoard, id: CoordinationTaskId) =>
  move(board, id, ["cancelled"], "backlog");

/**
 * Records one review. Non-blocking findings become backlog tasks. Without blocking findings the
 * task is done; with them it is reworked, until the round limit raises a question instead.
 */
export function recordReview(
  board: CoordinationBoard,
  id: CoordinationTaskId,
  findings: ReadonlyArray<CoordinationReviewFinding>,
): BoardResult {
  return Result.gen(function* () {
    const task = yield* findTask(board, id);
    if (task.status !== "review") {
      return yield* fail("invalid_transition", `Task ${id} is ${task.status}, not in review.`);
    }
    const blocking = findings.filter((f) => f.blocking);
    const escalated = board.questions.some(
      (q) => q.status === "open" && q.kind === "review_limit" && q.taskIds.includes(id),
    );
    if (escalated && blocking.length > 0) {
      return yield* fail("review_limit", `Task ${id} is waiting for the maintainer's decision.`);
    }
    const round = task.reviewRounds + 1;
    let next = board;
    for (const [index, finding] of findings.entries()) {
      if (finding.blocking) continue;
      const added = yield* addTask(next, {
        id: CoordinationTaskId.make(`${id}.r${round}.f${index + 1}`),
        key: `followup:${id}:${finding.title}`,
        title: finding.title,
        description: finding.detail,
        priority: "low",
        paths: task.paths,
        backlog: true,
      });
      next = added.board;
    }
    const status: CoordinationTaskStatus =
      blocking.length === 0 ? "done" : round < MAX_REVIEW_ROUNDS ? "planned" : "review";
    next = replaceTask(next, { ...task, status, reviewRounds: round });
    if (status === "done") return withdrawQuestionsFor(next, id, "review_limit");
    if (status === "planned") return next;
    return yield* askQuestion(next, {
      id: CoordinationQuestionId.make(`${id}.r${round}.limit`),
      kind: "review_limit",
      question: `"${task.title}" still has blocking findings after ${round} reviews: ${blocking
        .map((f) => f.title)
        .join("; ")}. Accept, rework once more, or cancel?`,
      taskIds: [id],
    });
  });
}

export function askQuestion(
  board: CoordinationBoard,
  input: Pick<CoordinationQuestion, "id" | "question" | "taskIds"> & {
    readonly kind?: CoordinationQuestion["kind"];
  },
): BoardResult {
  if (board.questions.some((q) => q.id === input.id)) {
    return fail("duplicate_id", `Question id ${input.id} is already used.`);
  }
  const unknown = input.taskIds.find((id) => !board.tasks.some((t) => t.id === id));
  if (unknown !== undefined) return fail("task_not_found", `No task ${unknown}.`);
  const question: CoordinationQuestion = {
    id: input.id,
    kind: input.kind ?? "general",
    question: input.question,
    taskIds: input.taskIds,
    status: "open",
    answer: null,
  };
  return Result.succeed({ ...board, questions: [...board.questions, question] });
}

function closeQuestion(
  board: CoordinationBoard,
  id: CoordinationQuestionId,
  kind: CoordinationQuestion["kind"],
  status: "answered" | "withdrawn",
  answer: string | null,
): BoardResult {
  const question = board.questions.find((q) => q.id === id);
  if (!question) return fail("question_not_found", `No question ${id}.`);
  if (question.status !== "open" || question.kind !== kind) {
    return fail("invalid_transition", `Question ${id} is not an open ${kind} question.`);
  }
  return Result.succeed({
    ...board,
    questions: board.questions.map((q) => (q.id === id ? { ...q, status, answer } : q)),
  });
}

export const answerQuestion = (
  board: CoordinationBoard,
  id: CoordinationQuestionId,
  answer: string,
) => closeQuestion(board, id, "general", "answered", answer);

export const withdrawQuestion = (board: CoordinationBoard, id: CoordinationQuestionId) =>
  closeQuestion(board, id, "general", "withdrawn", null);

/** The maintainer's way out of a review that reached its limit. */
export function decideReview(
  board: CoordinationBoard,
  questionId: CoordinationQuestionId,
  decision: CoordinationReviewDecision,
): BoardResult {
  return Result.flatMap(
    closeQuestion(board, questionId, "review_limit", "answered", decision),
    (next): BoardResult => {
      const taskId = board.questions.find((q) => q.id === questionId)?.taskIds[0];
      if (taskId === undefined)
        return fail("task_not_found", `Question ${questionId} has no task.`);
      switch (decision) {
        case "accept":
          return move(next, taskId, ["review"], "done");
        case "rework":
          return move(next, taskId, ["review"], "planned");
        case "cancel":
          return cancelTask(next, taskId);
      }
    },
  );
}
