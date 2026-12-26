import type { MessageId } from "@t3tools/contracts/baseSchemas";
import {
  type AnsweredUserTask,
  isOpenUserTask,
  openUserTaskCount,
  USER_TASK_MAX_OPEN,
  type UserTask,
  type UserTaskChange,
} from "@t3tools/contracts/userTasks";
import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";
import * as DateTime from "effect/DateTime";
import * as Result from "effect/Result";

const CLOSED_TASKS_KEPT = 10;

const withoutOldClosed = (tasks: ReadonlyArray<UserTask>): ReadonlyArray<UserTask> => {
  const dropped = new Set(
    tasks
      .filter((task) => !isOpenUserTask(task))
      .toSorted((a, b) => (a.closed!.at < b.closed!.at ? 1 : -1))
      .slice(CLOSED_TASKS_KEPT),
  );
  return dropped.size === 0 ? tasks : tasks.filter((task) => !dropped.has(task));
};

const reopened = ({ closed: _, ...task }: UserTask): UserTask => task;

/** The tasks after `change`, undefined when it changes nothing, or why it cannot apply. */
export function changeUserTasks(
  tasks: ReadonlyArray<UserTask>,
  change: UserTaskChange,
  now: DateTime.Utc,
): Result.Result<ReadonlyArray<UserTask> | undefined, string> {
  const at = DateTime.formatIso(now);
  if (change.type === "answer") {
    const answers = (task: UserTask) => isOpenUserTask(task) && change.ids.includes(task.id);
    if (!tasks.some(answers)) return Result.succeed(undefined);
    const closed = { at, by: "answer", messageId: change.messageId } as const;
    return Result.succeed(
      withoutOldClosed(tasks.map((task) => (answers(task) ? { ...task, closed } : task))),
    );
  }
  const task = tasks.find((candidate) => candidate.id === change.id);
  const onSamePassage =
    "passage" in change && change.passage !== undefined
      ? tasks.find(
          (candidate) =>
            candidate.id !== change.id &&
            isOpenUserTask(candidate) &&
            candidate.passage.messageId === change.passage?.messageId &&
            candidate.passage.text === change.passage.text,
        )
      : undefined;
  if (onSamePassage !== undefined) {
    return Result.fail(
      `Open task ${onSamePassage.id} (${JSON.stringify(onSamePassage.title)}) already points at this passage. Update that one.`,
    );
  }
  if (change.type === "add") {
    if (task !== undefined) return Result.succeed(undefined);
    if (openUserTaskCount(tasks) >= USER_TASK_MAX_OPEN) {
      return Result.fail(
        `This thread already has ${USER_TASK_MAX_OPEN} open tasks for the user. Close the ones that no longer matter.`,
      );
    }
    return Result.succeed([
      ...tasks,
      { id: change.id, title: change.title, passage: change.passage, createdAt: at },
    ]);
  }
  if (task === undefined) {
    return Result.fail(`This thread has no task ${JSON.stringify(change.id)}. List them first.`);
  }
  const replacedBy = (next: UserTask) =>
    Result.succeed(withoutOldClosed(tasks.map((entry) => (entry === task ? next : entry))));
  switch (change.type) {
    case "edit":
      if (!isOpenUserTask(task)) return Result.fail(`Task ${task.id} is closed. Add a new one.`);
      return replacedBy({
        ...task,
        title: change.title ?? task.title,
        passage: change.passage ?? task.passage,
      });
    case "close":
      return isOpenUserTask(task)
        ? replacedBy({ ...task, closed: { at, by: change.by } })
        : Result.succeed(undefined);
    case "reopen":
      return isOpenUserTask(task) ? Result.succeed(undefined) : replacedBy(reopened(task));
  }
}

/** The open tasks whose passage `text` cites. */
export function userTasksAnsweredBy(
  tasks: ReadonlyArray<UserTask>,
  text: string,
): ReadonlyArray<AnsweredUserTask> {
  const citations = collectAssistantCitations(text).map(({ citation }) => citation);
  return tasks
    .filter(
      (task) =>
        isOpenUserTask(task) &&
        citations.some(
          (citation) =>
            citation.messageId === task.passage.messageId && citation.text === task.passage.text,
        ),
    )
    .map(({ id, title }) => ({ id, title }));
}

export const userTasksClosedBy = (tasks: ReadonlyArray<UserTask>, messageId: MessageId) =>
  tasks.filter((task) => task.closed?.by === "answer" && task.closed.messageId === messageId);

/** A cancelled answer never reached the agent, so its tasks wait again. Undefined: it had none. */
export function userTasksAfterCancelledAnswer(
  tasks: ReadonlyArray<UserTask>,
  messageId: MessageId,
): ReadonlyArray<UserTask> | undefined {
  const answered = userTasksClosedBy(tasks, messageId);
  return answered.length === 0
    ? undefined
    : tasks.map((task) => (answered.includes(task) ? reopened(task) : task));
}
