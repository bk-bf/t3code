import type { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { laneFailureReason, TOOL_ITEM_TYPES, type TurnTrigger } from "./laneEvents.ts";
import type { makeLaneHub } from "./LaneHub.ts";
import { LEFT_WORK_PREFIX } from "./laneRecord.ts";
import type { TurnTokens } from "./turnTokens.ts";

interface Waiting {
  readonly messageId: MessageId;
  readonly delivery: "queued" | "steered";
  readonly sentAtMs: number;
  readonly busyRunId: RunId;
  readonly lanesEnabled: boolean;
}

const MAX_WAITING = 1_000;
const MAIN_STEP_INTERVAL_MS = 60_000;

const ENDED: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
]);

function turnTrigger(
  run: OrchestrationV2Run,
  message: OrchestrationV2ConversationMessage | undefined,
  isOwnLane: (threadId: ThreadId) => boolean,
): TurnTrigger {
  if (
    run.restartContinuationOfRunId !== undefined ||
    run.manualContinuationOfRunId !== undefined ||
    run.usageLimitContinuationOfRunId !== undefined
  )
    return "continuation";
  if (message === undefined) return "none";
  if (message.id.startsWith(LEFT_WORK_PREFIX)) return "lane_left";
  const source = message.notification?.source;
  const reporter = source !== undefined && "childThreadId" in source ? source.childThreadId : null;
  if (reporter != null && isOwnLane(reporter)) return "lane_report";
  if (source !== undefined || message.delegatedCompletion !== undefined) return "report";
  if (message.senderThreadId !== undefined && isOwnLane(message.senderThreadId))
    return "lane_message";
  if (message.scheduledTaskId !== undefined) return "scheduled";
  if (isSlashCommand(message)) return "command";
  if (message.creationSource === "provider" || message.creationSource === "server")
    return message.creationSource;
  return message.createdBy === "user" ? "user" : "agent";
}

/** Reports the turns of ordinary chats and what became of messages to a busy agent. It only listens. */
export function makeMainChatWatch<E>(deps: {
  readonly hub: ReturnType<typeof makeLaneHub>;
  readonly lanesEnabled: Effect.Effect<boolean>;
  readonly laneParent: (threadId: ThreadId) => ThreadId | undefined;
  readonly getRunMessage: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<OrchestrationV2ConversationMessage | undefined, E>;
  readonly turnTokens: {
    readonly see: (run: OrchestrationV2Run) => void;
    readonly take: (run: OrchestrationV2Run) => Effect.Effect<TurnTokens | null, E>;
  };
}) {
  const { hub } = deps;
  const running = new Map<ThreadId, OrchestrationV2Run>();
  const waiting = new Map<RunId, Array<Waiting>>();
  const errors = new Map<RunId, string>();
  const steppedAtMs = new Map<ThreadId, number>();

  const report = (entry: Waiting, run: OrchestrationV2Run, atMs: number | null) => {
    const answer = {
      mainThreadId: run.threadId,
      mainRunId: entry.busyRunId,
      messageId: entry.messageId,
      provider: run.modelSelection.instanceId,
      model: run.modelSelection.model,
      delivery: entry.delivery,
      answered: atMs !== null,
      messageToFirstOutputMs: atMs === null ? null : Math.max(0, atMs - entry.sentAtMs),
    };
    hub.record(
      entry.lanesEnabled
        ? {
            event: "message_settled",
            ...answer,
            status: run.status,
            reason: errors.get(run.id) ?? null,
          }
        : { event: "lanes_off_answer", ...answer },
    );
  };

  const settle = (
    runId: RunId,
    run: OrchestrationV2Run,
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

  /** A queued message sent into the running turn after all belongs to that turn from then on. */
  const move = (messageId: MessageId, runId: RunId) => {
    for (const [fromRunId, entries] of waiting) {
      const entry = entries.find((candidate) => candidate.messageId === messageId);
      if (entry === undefined) continue;
      if (fromRunId !== runId) {
        const rest = entries.filter((candidate) => candidate !== entry);
        if (rest.length === 0) waiting.delete(fromRunId);
        else waiting.set(fromRunId, rest);
        waiting.set(runId, [...(waiting.get(runId) ?? []), entry]);
      }
      return true;
    }
    return false;
  };

  const observeRun = Effect.fnUntraced(function* (run: OrchestrationV2Run, atMs: number) {
    const turn = { mainThreadId: run.threadId, mainRunId: run.id };
    if (run.status === "running") {
      const started = running.get(run.threadId)?.id !== run.id;
      running.set(run.threadId, run);
      deps.turnTokens.see(run);
      if (started) {
        const message = yield* deps.getRunMessage(run.threadId, run.id);
        hub.record({
          event: "turn_started",
          ...turn,
          messageId: run.userMessageId,
          provider: run.modelSelection.instanceId,
          model: run.modelSelection.model,
          trigger: turnTrigger(
            run,
            message,
            (threadId) => deps.laneParent(threadId) === run.threadId,
          ),
          requestToStartMs: Math.max(0, atMs - DateTime.toEpochMillis(run.requestedAt)),
        });
      }
      return;
    }
    if (!ENDED.has(run.status)) return;
    if (running.get(run.threadId)?.id === run.id) {
      running.delete(run.threadId);
      hub.record({
        event: "turn_ended",
        ...turn,
        status: run.status,
        reason: errors.get(run.id) ?? null,
        tokens: yield* deps.turnTokens.take(run),
      });
    }
    settle(run.id, run, null);
    errors.delete(run.id);
  });

  const observeItem = (threadId: ThreadId, item: OrchestrationV2TurnItem, atMs: number) => {
    const run = running.get(threadId);
    if (run === undefined || item.lane !== undefined || item.runId !== run.id) return;
    if (item.type === "error") {
      errors.set(run.id, item.failure.class);
      return;
    }
    if (item.type === "assistant_message") {
      if (item.text.trim() !== "" && item.startedAt !== null)
        settle(run.id, run, atMs, DateTime.toEpochMillis(item.startedAt));
      return;
    }
    if (
      !TOOL_ITEM_TYPES.has(item.type) ||
      (item.status !== "completed" && item.status !== "failed") ||
      !hub.has(threadId) ||
      atMs - (steppedAtMs.get(threadId) ?? Number.NEGATIVE_INFINITY) < MAIN_STEP_INTERVAL_MS
    )
      return;
    steppedAtMs.set(threadId, atMs);
    hub.record({
      event: "main_step",
      mainThreadId: threadId,
      mainRunId: run.id,
      takesMerges: hub.takesMidTurn(threadId),
      endedAt: DateTime.formatIso(item.completedAt ?? item.updatedAt),
    });
  };

  const observeMessage = Effect.fnUntraced(function* (message: OrchestrationV2ConversationMessage) {
    if (
      message.senderThreadId !== undefined &&
      message.createdBy === "agent" &&
      message.creationSource !== "server" &&
      message.creationSource !== "provider" &&
      deps.laneParent(message.senderThreadId) === message.threadId
    )
      hub.record({
        event: "message_to_main",
        refused: false,
        laneThreadId: message.senderThreadId,
        mainThreadId: message.threadId,
        messageId: message.id,
      });
    const busy = running.get(message.threadId);
    if (
      message.role !== "user" ||
      message.runId === null ||
      message.notification !== undefined ||
      message.delegatedCompletion !== undefined ||
      message.scheduledTaskId !== undefined ||
      message.creationSource === "server" ||
      message.creationSource === "provider" ||
      move(message.id, message.runId) ||
      busy === undefined ||
      busy.userMessageId === message.id ||
      hub.wasRouted(message.id) ||
      waiting.size >= MAX_WAITING
    )
      return;
    const lanesEnabled = yield* deps.lanesEnabled;
    const delivery = message.runId === busy.id ? "steered" : "queued";
    waiting.set(message.runId, [
      ...(waiting.get(message.runId) ?? []),
      {
        messageId: message.id,
        delivery,
        sentAtMs: DateTime.toEpochMillis(message.createdAt),
        busyRunId: busy.id,
        lanesEnabled,
      },
    ]);
    if (lanesEnabled)
      hub.record({
        event: "message_waiting",
        mainThreadId: message.threadId,
        mainRunId: busy.id,
        messageId: message.id,
        delivery,
      });
  });

  const react = (event: OrchestrationV2DomainEvent): Effect.Effect<void, E> => {
    switch (event.type) {
      case "run.created":
      case "run.updated":
        return observeRun(event.payload, DateTime.toEpochMillis(event.occurredAt));
      case "turn-item.updated":
        return Effect.sync(() =>
          observeItem(event.threadId, event.payload, DateTime.toEpochMillis(event.occurredAt)),
        );
      case "message.updated":
        return observeMessage(event.payload);
      default:
        return Effect.void;
    }
  };

  const observe = (event: OrchestrationV2DomainEvent) =>
    react(event).pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() =>
          hub.record({
            event: "failed",
            stage: "watch",
            mainThreadId: event.threadId,
            reason: laneFailureReason(cause),
          }),
        ),
      ),
    );

  return { observe };
}
