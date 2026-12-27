import { CommandId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2ServerCommand,
  OrchestrationV2StoredEvent,
} from "@t3tools/contracts/orchestrationV2";
import type { UserTaskChange } from "@t3tools/contracts/userTasks";
import type { KeyedLock } from "@t3tools/shared/KeyedLock";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";

import type { ProjectionStoreV2Error } from "./ProjectionStore.ts";
import { userTasksAnsweredBy, userTasksClosedBy } from "./userTasks.ts";

type MessageCommand = Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }>;

/** What follows when a message is sent, waits in the queue, is dropped, or answers user tasks. */
export const makeMessageFollowUps = Effect.fnUntraced(function* <E>(deps: {
  readonly findThread: (threadId: ThreadId) => Effect.Effect<OrchestrationV2AppThread | null, E>;
  readonly threadLocks: Pick<KeyedLock<ThreadId>, "withLock">;
  readonly dispatchUnderLock: (
    command: OrchestrationV2ServerCommand,
  ) => Effect.Effect<unknown, E>;
  readonly notifyDroppedSteerSenders: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<unknown, E | ProjectionStoreV2Error>;
}) {
  const afterThreadLock = yield* FiberSet.make();

  const userTaskOwner = Effect.fnUntraced(function* (threadId: ThreadId) {
    const thread = yield* deps.findThread(threadId);
    return thread?.lineage.lane !== undefined && thread.lineage.parentThreadId !== null
      ? yield* deps.findThread(thread.lineage.parentThreadId)
      : thread;
  });

  const followAnswerDelivery = Effect.fn("Orchestrator.followAnswerDelivery")(
    function* (
      threadId: ThreadId,
      run: Pick<OrchestrationV2Run, "id" | "userMessageId">,
      context: OrchestrationV2ConversationMessage["context"],
      delivery: "waits" | "sent",
    ) {
      const answered = context?.answeredUserTasks ?? [];
      if (answered.length === 0) return;
      const owner = yield* userTaskOwner(threadId);
      if (owner === null) return;
      const changes: ReadonlyArray<UserTaskChange> =
        delivery === "sent"
          ? [{ type: "answer", ids: answered.map((task) => task.id), messageId: run.userMessageId }]
          : userTasksClosedBy(owner.userTasks ?? [], run.userMessageId).map((task) => ({
              type: "reopen",
              id: task.id,
            }));
      const update = Effect.forEach(
        changes,
        (change, index) =>
          deps.dispatchUnderLock({
            type: "thread.user-task.update",
            commandId: CommandId.make(`command:system:answer-${delivery}:${run.id}:${index}`),
            threadId: owner.id,
            change,
          }),
        { discard: true },
      );
      if (owner.id === threadId) return yield* update;
      yield* deps.threadLocks.withLock(owner.id, update).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to update the main chat's tasks from a lane", {
            threadId,
            cause,
          }),
        ),
        FiberSet.run(afterThreadLock),
      );
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to update the tasks a message answers", { threadId, cause }),
        ),
      ),
  );

  const afterFollowUp = Effect.fnUntraced(function* (
    command: MessageCommand,
    sourceRunId: RunId,
    storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>,
  ) {
    const waiting = storedEvents.flatMap(({ event }) =>
      event.type === "run.created" && event.payload.queueHeld === true ? [event.payload] : [],
    )[0];
    if (waiting !== undefined) {
      yield* followAnswerDelivery(command.threadId, waiting, command.context, "waits");
    }
    const dropped = storedEvents.some(
      ({ event }) =>
        event.type === "turn-item.updated" &&
        event.payload.type === "user_message" &&
        event.payload.status === "cancelled",
    );
    if (!dropped) return;
    yield* deps.notifyDroppedSteerSenders(command.threadId, sourceRunId).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to tell a sender its steer was dropped", {
          threadId: command.threadId,
          cause,
        }),
      ),
      FiberSet.run(afterThreadLock),
    );
  });

  /** Runs under the thread's lock, once the command's events are stored. */
  const afterCommit = Effect.fnUntraced(function* (
    command: OrchestrationV2ServerCommand,
    storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>,
  ) {
    if (command.type === "message.dispatch" && command.steerFollowUpOfRunId !== undefined) {
      yield* afterFollowUp(command, command.steerFollowUpOfRunId, storedEvents);
    }
    if (command.type !== "queued-message.promote-to-steer") return;
    for (const { event } of storedEvents) {
      if (event.type !== "message.updated" || event.payload.runId === null) continue;
      yield* followAnswerDelivery(
        command.threadId,
        { id: event.payload.runId, userMessageId: event.payload.id },
        event.payload.context,
        "sent",
      );
    }
  });

  const answeredUserTasks = Effect.fnUntraced(function* (command: MessageCommand) {
    if (command.createdBy !== "user" || !command.text.includes("t3-citation:")) return undefined;
    const owner = yield* userTaskOwner(command.threadId);
    const tasks = userTasksAnsweredBy(owner?.userTasks ?? [], command.text);
    return owner === null || tasks.length === 0 ? undefined : { threadId: owner.id, tasks };
  });

  /** Sends a message with the tasks it answers named in it, then closes them. */
  const sendAnswering = Effect.fnUntraced(function* <A, E2, E3>(
    command: MessageCommand,
    send: (message: MessageCommand) => Effect.Effect<A, E2>,
    dispatch: (command: OrchestrationV2ServerCommand) => Effect.Effect<unknown, E3>,
  ) {
    const answer = yield* answeredUserTasks(command);
    if (answer === undefined) return yield* send(command);
    const result = yield* send({
      ...command,
      context: {
        version: 1 as const,
        records: [],
        ...command.context,
        answeredUserTasks: answer.tasks,
      },
    });
    yield* dispatch({
      type: "thread.user-task.update",
      commandId: CommandId.make(`${command.commandId}:answers`),
      threadId: answer.threadId,
      change: {
        type: "answer",
        ids: answer.tasks.map((task) => task.id),
        messageId: command.messageId,
      },
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to close the user tasks a message answered", {
          threadId: answer.threadId,
          cause,
        }),
      ),
    );
    return result;
  });

  return {
    answerSent: (
      threadId: ThreadId,
      run: Pick<OrchestrationV2Run, "id" | "userMessageId">,
      context: OrchestrationV2ConversationMessage["context"],
    ) => followAnswerDelivery(threadId, run, context, "sent"),
    afterCommit,
    sendAnswering,
  };
});
