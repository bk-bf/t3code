import type {
  MessageId,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { LaneEvent } from "./laneEvents.ts";

interface Waiting {
  readonly messageId: MessageId;
  readonly delivery: "queued" | "steered";
  readonly sentAtMs: number;
  readonly busyRunId: RunId;
}

const MAX_WAITING = 1_000;

/** Times the first answer to a message for a busy agent while lanes are off. It only listens. */
export function makeLanesOffWatch(record: (event: LaneEvent) => void) {
  const running = new Map<ThreadId, OrchestrationV2Run>();
  const waiting = new Map<RunId, Array<Waiting>>();

  const report = (
    entry: Waiting,
    run: Pick<OrchestrationV2Run, "threadId" | "modelSelection">,
    atMs: number | null,
  ) =>
    record({
      event: "lanes_off_answer",
      mainThreadId: run.threadId,
      mainRunId: entry.busyRunId,
      messageId: entry.messageId,
      provider: run.modelSelection.instanceId,
      model: run.modelSelection.model,
      delivery: entry.delivery,
      answered: atMs !== null,
      messageToFirstOutputMs: atMs === null ? null : Math.max(0, atMs - entry.sentAtMs),
    });

  const settle = (
    runId: RunId,
    run: Pick<OrchestrationV2Run, "threadId" | "modelSelection">,
    atMs: number | null,
    startedAtMs = Number.POSITIVE_INFINITY,
  ) => {
    const entries = waiting.get(runId);
    if (entries === undefined) return;
    const rest = entries.filter((entry) => entry.sentAtMs > startedAtMs);
    for (const entry of entries) if (!rest.includes(entry)) report(entry, run, atMs);
    if (rest.length === 0) waiting.delete(runId);
    else waiting.set(runId, rest);
  };

  const observe = Effect.fnUntraced(function* (
    event: OrchestrationV2DomainEvent,
    lanesEnabled: Effect.Effect<boolean>,
  ) {
    if (event.type === "run.updated") {
      const run = event.payload;
      if (run.status === "running") running.set(run.threadId, run);
      else if (running.get(run.threadId)?.id === run.id) running.delete(run.threadId);
      if (["completed", "failed", "interrupted", "cancelled"].includes(run.status))
        settle(run.id, run, null);
      return;
    }
    if (event.type === "turn-item.updated") {
      const item = event.payload;
      const run = running.get(event.threadId);
      if (
        item.type === "assistant_message" &&
        item.lane === undefined &&
        run !== undefined &&
        item.runId === run.id &&
        item.text.trim() !== "" &&
        waiting.has(run.id) &&
        item.startedAt !== null
      ) {
        settle(
          run.id,
          run,
          DateTime.toEpochMillis(event.occurredAt),
          DateTime.toEpochMillis(item.startedAt),
        );
      }
      return;
    }
    if (event.type !== "message.updated") return;
    const message = event.payload;
    const busy = running.get(event.threadId);
    if (
      message.role !== "user" ||
      message.runId === null ||
      message.notification !== undefined ||
      message.delegatedCompletion !== undefined ||
      message.scheduledTaskId !== undefined ||
      message.creationSource === "server" ||
      message.creationSource === "provider" ||
      busy === undefined ||
      busy.userMessageId === message.id ||
      waiting.size >= MAX_WAITING ||
      [...waiting.values()].some((entries) =>
        entries.some((entry) => entry.messageId === message.id),
      )
    )
      return;
    const runId = message.runId;
    if (yield* lanesEnabled) return;
    waiting.set(runId, [
      ...(waiting.get(runId) ?? []),
      {
        messageId: message.id,
        delivery: runId === busy.id ? "steered" : "queued",
        sentAtMs: DateTime.toEpochMillis(message.createdAt),
        busyRunId: busy.id,
      },
    ]);
  });

  return { observe };
}
