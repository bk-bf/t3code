import * as Schema from "effect/Schema";
import { AssistantCitation } from "./assistantCitations.ts";
import {
  CommandId,
  IsoDateTime,
  MessageId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const USER_TASK_TITLE_MAX_LENGTH = 200;
export const USER_TASK_MAX_OPEN = 20;

export const UserTaskId = TrimmedNonEmptyString.check(Schema.isMaxLength(64));

/** The part of an agent's message that explains the task, as a citation of it would select it. */
export const UserTaskPassage = Schema.Struct({
  messageId: AssistantCitation.fields.messageId,
  text: AssistantCitation.fields.text,
  start: AssistantCitation.fields.start,
  end: AssistantCitation.fields.end,
  prefix: AssistantCitation.fields.prefix,
  suffix: AssistantCitation.fields.suffix,
  laneThreadId: Schema.optional(ThreadId),
});
export type UserTaskPassage = typeof UserTaskPassage.Type;

/** A question or job the thread's agent left for the user. */
export const UserTask = Schema.Struct({
  id: UserTaskId,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(USER_TASK_TITLE_MAX_LENGTH)),
  passage: UserTaskPassage,
  createdAt: IsoDateTime,
  closed: Schema.optional(
    Schema.Struct({
      at: IsoDateTime,
      by: Schema.Literals(["answer", "user", "agent"]),
      /** The user's message that answered it. */
      messageId: Schema.optional(MessageId),
    }),
  ),
});
export type UserTask = typeof UserTask.Type;

/** An open task as the thread's summary carries it, before the thread itself has loaded. */
export const OpenUserTask = Schema.Struct({ id: UserTaskId, title: UserTask.fields.title });
export type OpenUserTask = typeof OpenUserTask.Type;

export const AnsweredUserTask = OpenUserTask;
export type AnsweredUserTask = typeof AnsweredUserTask.Type;

export const UserTaskChange = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("add"),
    id: UserTaskId,
    title: UserTask.fields.title,
    passage: UserTaskPassage,
  }),
  Schema.Struct({
    type: Schema.Literal("edit"),
    id: UserTaskId,
    title: Schema.optional(UserTask.fields.title),
    passage: Schema.optional(UserTaskPassage),
  }),
  Schema.Struct({
    type: Schema.Literal("close"),
    id: UserTaskId,
    by: Schema.Literals(["user", "agent"]),
  }),
  Schema.Struct({ type: Schema.Literal("reopen"), id: UserTaskId }),
  Schema.Struct({
    type: Schema.Literal("answer"),
    ids: Schema.Array(UserTaskId),
    messageId: MessageId,
  }),
]);
export type UserTaskChange = typeof UserTaskChange.Type;

export const UserTaskUpdateCommand = Schema.Struct({
  type: Schema.Literal("thread.user-task.update"),
  commandId: CommandId,
  threadId: ThreadId,
  change: UserTaskChange,
});

export const isOpenUserTask = (task: UserTask): boolean => task.closed === undefined;

export const openUserTaskCount = (tasks: ReadonlyArray<UserTask> | undefined): number =>
  tasks?.filter(isOpenUserTask).length ?? 0;

export const openUserTaskSummary = (tasks: ReadonlyArray<UserTask> | undefined) => {
  const openUserTasks = (tasks ?? [])
    .filter(isOpenUserTask)
    .map(({ id, title }): OpenUserTask => ({ id, title }));
  return { openUserTaskCount: openUserTasks.length, openUserTasks };
};

/** Tells the agent which of its tasks a message settled. Empty when it settled none. */
export const answeredTasksNote = (answered: ReadonlyArray<AnsweredUserTask> | undefined): string =>
  answered === undefined || answered.length === 0
    ? ""
    : `\n\n[T3 Code: this message answers ${answered
        .map((task) => `your task ${JSON.stringify(task.title)} (${task.id})`)
        .join(", ")}, now closed.]`;
