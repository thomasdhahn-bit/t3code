import * as Schema from "effect/Schema";

import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const CoordinationTaskId = TrimmedNonEmptyString.pipe(Schema.brand("CoordinationTaskId"));
export type CoordinationTaskId = typeof CoordinationTaskId.Type;
export const CoordinationQuestionId = TrimmedNonEmptyString.pipe(
  Schema.brand("CoordinationQuestionId"),
);
export type CoordinationQuestionId = typeof CoordinationQuestionId.Type;

/** What is stored. Ready and blocked are derived from `planned`, so they cannot go stale. */
export const CoordinationTaskStatus = Schema.Literals([
  "backlog",
  "planned",
  "running",
  "review",
  "done",
  "failed",
  "cancelled",
]);
export type CoordinationTaskStatus = typeof CoordinationTaskStatus.Type;

/** What the board shows. */
export const CoordinationBoardColumn = Schema.Literals([
  "backlog",
  "ready",
  "blocked",
  "running",
  "review",
  "done",
  "failed",
  "cancelled",
]);
export type CoordinationBoardColumn = typeof CoordinationBoardColumn.Type;

export const CoordinationTaskPriority = Schema.Literals(["high", "normal", "low"]);
export type CoordinationTaskPriority = typeof CoordinationTaskPriority.Type;

export const CoordinationTask = Schema.Struct({
  id: CoordinationTaskId,
  /** Deduplication key: a board never holds two tasks with the same key. */
  key: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  description: Schema.String,
  status: CoordinationTaskStatus,
  priority: CoordinationTaskPriority,
  dependsOn: Schema.Array(CoordinationTaskId),
  /** Repository-relative files or directories the task changes; `.` is the whole repository. */
  paths: Schema.Array(TrimmedNonEmptyString),
  /** Completed reviews, approving or not. */
  reviewRounds: NonNegativeInt,
});
export type CoordinationTask = typeof CoordinationTask.Type;

export const CoordinationReviewFinding = Schema.Struct({
  title: TrimmedNonEmptyString,
  detail: Schema.String,
  blocking: Schema.Boolean,
});
export type CoordinationReviewFinding = typeof CoordinationReviewFinding.Type;

/** `review_limit` questions are raised by the board and answered with a decision. */
export const CoordinationQuestionKind = Schema.Literals(["general", "review_limit"]);
export type CoordinationQuestionKind = typeof CoordinationQuestionKind.Type;

export const CoordinationQuestionStatus = Schema.Literals(["open", "answered", "withdrawn"]);
export type CoordinationQuestionStatus = typeof CoordinationQuestionStatus.Type;

export const CoordinationReviewDecision = Schema.Literals(["accept", "rework", "cancel"]);
export type CoordinationReviewDecision = typeof CoordinationReviewDecision.Type;

export const CoordinationQuestion = Schema.Struct({
  id: CoordinationQuestionId,
  kind: CoordinationQuestionKind,
  question: TrimmedNonEmptyString,
  /** Tasks that do not start while the question is open. Empty for project-wide questions. */
  taskIds: Schema.Array(CoordinationTaskId),
  status: CoordinationQuestionStatus,
  answer: Schema.NullOr(Schema.String),
});
export type CoordinationQuestion = typeof CoordinationQuestion.Type;

export const CoordinationBoard = Schema.Struct({
  /** In creation order, which breaks priority ties. */
  tasks: Schema.Array(CoordinationTask),
  questions: Schema.Array(CoordinationQuestion),
});
export type CoordinationBoard = typeof CoordinationBoard.Type;

export const CoordinationErrorReason = Schema.Literals([
  "task_not_found",
  "question_not_found",
  "duplicate_id",
  "dependency_cycle",
  "invalid_path",
  "invalid_transition",
  "not_startable",
  "review_limit",
]);
export type CoordinationErrorReason = typeof CoordinationErrorReason.Type;

export class CoordinationError extends Schema.TaggedError<CoordinationError>()(
  "CoordinationError",
  {
    reason: CoordinationErrorReason,
    message: Schema.String,
  },
) {}
