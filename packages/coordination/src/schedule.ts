import type {
  CoordinationBoard,
  CoordinationBoardColumn,
  CoordinationTask,
  CoordinationTaskId,
  CoordinationTaskPriority,
} from "@t3tools/contracts/coordination";

export const DEFAULT_MAX_PARALLEL_TASKS = 3;

const PRIORITY_ORDER: Record<CoordinationTaskPriority, number> = { high: 0, normal: 1, low: 2 };

export interface TaskBlockers {
  /** Dependencies that are not done. A failed or cancelled one stays until retried or removed. */
  readonly dependencies: ReadonlyArray<CoordinationTaskId>;
  readonly questions: CoordinationBoard["questions"];
}

export function taskBlockers(board: CoordinationBoard, task: CoordinationTask): TaskBlockers {
  const done = new Set(board.tasks.filter((t) => t.status === "done").map((t) => t.id));
  return {
    dependencies: task.dependsOn.filter((id) => !done.has(id)),
    questions: board.questions.filter((q) => q.status === "open" && q.taskIds.includes(task.id)),
  };
}

export function boardColumn(
  board: CoordinationBoard,
  task: CoordinationTask,
): CoordinationBoardColumn {
  if (task.status !== "planned") return task.status;
  const blockers = taskBlockers(board, task);
  return blockers.dependencies.length + blockers.questions.length > 0 ? "blocked" : "ready";
}

// Both sides are normalized: relative, `/`-separated, no trailing slash.
function pathsOverlap(a: string, b: string): boolean {
  return a === "." || b === "." || a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

export function tasksOverlap(a: CoordinationTask, b: CoordinationTask): boolean {
  return a.paths.some((left) => b.paths.some((right) => pathsOverlap(left, right)));
}

/** Running tasks use a worker slot. Their paths stay taken until the review is over. */
function occupancy(board: CoordinationBoard) {
  return {
    running: board.tasks.filter((t) => t.status === "running").length,
    holding: board.tasks.filter((t) => t.status === "running" || t.status === "review"),
  };
}

/** Why a ready task cannot start now, or `null` if it can. */
export function startRefusal(
  board: CoordinationBoard,
  task: CoordinationTask,
  maxParallel: number = DEFAULT_MAX_PARALLEL_TASKS,
): string | null {
  const column = boardColumn(board, task);
  if (column !== "ready") return `Task ${task.id} is ${column}, not ready.`;
  const { running, holding } = occupancy(board);
  if (running >= maxParallel) return `${running} tasks are already running (limit ${maxParallel}).`;
  const conflict = holding.find((other) => tasksOverlap(task, other));
  return conflict
    ? `Task ${task.id} changes the same paths as ${conflict.status} task ${conflict.id}.`
    : null;
}

/** The ready tasks that can start together now, most urgent first. */
export function startableTasks(
  board: CoordinationBoard,
  maxParallel: number = DEFAULT_MAX_PARALLEL_TASKS,
): ReadonlyArray<CoordinationTask> {
  const { running, holding } = occupancy(board);
  const picked: Array<CoordinationTask> = [];
  const ready = board.tasks
    .filter((task) => boardColumn(board, task) === "ready")
    .toSorted((a, b) => PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority]);
  for (const task of ready) {
    if (running + picked.length >= maxParallel) break;
    if ([...holding, ...picked].some((other) => tasksOverlap(task, other))) continue;
    picked.push(task);
  }
  return picked;
}
