import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import { changeLane } from "./lanes/laneRecord.ts";
import type { OrchestratorDispatchError } from "./Orchestrator.ts";
import { changeUserTasks, userTasksAfterCancelledAnswer } from "./userTasks.ts";

export type EmitEvent = <Event extends OrchestrationV2DomainEvent>(
  event: Omit<Event, "id">,
) => Effect.Effect<Event, OrchestratorDispatchError>;

export type FailsDispatch = (
  command: Pick<OrchestrationV2ServerCommand, "commandId" | "type">,
) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, OrchestratorDispatchError, R>;

const updated = (thread: OrchestrationV2AppThread, now: DateTime.Utc) => ({
  type: "thread.metadata-updated" as const,
  threadId: thread.id,
  providerInstanceId: thread.providerInstanceId,
  occurredAt: now,
  payload: thread,
});

export const updateLane = Effect.fn("Orchestrator.dispatchLaneUpdate")(function* (
  command: Extract<OrchestrationV2ServerCommand, { readonly type: "thread.lane.update" }>,
  thread: OrchestrationV2AppThread | null,
  emit: EmitEvent,
) {
  const now = yield* DateTime.now;
  const lane =
    thread?.lineage.lane === undefined || thread.deletedAt !== null
      ? undefined
      : changeLane(thread.lineage.lane, command.change, now);
  if (thread === null || lane === undefined) return;
  yield* emit(updated({ ...thread, lineage: { ...thread.lineage, lane } }, now));
});

export const updateUserTasks = Effect.fn("Orchestrator.dispatchUserTaskUpdate")(function* (
  command: Extract<OrchestrationV2ServerCommand, { readonly type: "thread.user-task.update" }>,
  thread: OrchestrationV2AppThread | null,
  emit: EmitEvent,
  failsDispatch: FailsDispatch,
) {
  const now = yield* DateTime.now;
  const changed =
    thread === null || thread.deletedAt !== null
      ? Result.fail(`Thread ${command.threadId} does not exist.`)
      : changeUserTasks(thread.userTasks ?? [], command.change, now);
  if (Result.isFailure(changed)) {
    return yield* Effect.fail(changed.failure).pipe(failsDispatch(command));
  }
  if (thread === null || changed.success === undefined) return;
  yield* emit(updated({ ...thread, userTasks: changed.success }, now));
});

/** The tasks a cancelled queued message answered wait again. */
export const reopenAnsweredTasks = Effect.fnUntraced(function* (
  thread: OrchestrationV2AppThread,
  messageId: MessageId,
  now: DateTime.Utc,
  emit: EmitEvent,
) {
  const userTasks = userTasksAfterCancelledAnswer(thread.userTasks ?? [], messageId);
  if (userTasks !== undefined) yield* emit(updated({ ...thread, userTasks }, now));
});
