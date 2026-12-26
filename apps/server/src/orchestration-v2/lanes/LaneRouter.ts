import {
  CommandId,
  type MessageId,
  type RunId,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2ServerCommand,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { firstLineTitle } from "../../mcp/firstLineTitle.ts";
import { isNativeMaintenanceCommand } from "../CommandPolicy.ts";
import type { ProjectionStoreV2Shape } from "../ProjectionStore.ts";
import type { makeLaneHub } from "./LaneHub.ts";
import { laneFailureReason, type LaneFailureStage, SLOW_LANE_STEP_MS } from "./laneEvents.ts";
import { isLaneOf, laneMessageIdFor, laneThreadIdFor } from "./laneRecord.ts";

type MessageCommand = Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }>;
type MergeBackCommand = Extract<
  OrchestrationV2ServerCommand,
  { readonly type: "thread.merge_back" }
>;

const SHORT_FILE_SAVE_MS = 2_000;

/** Set around the dispatch of a message its lane already took: the parent chat only records it. */
export const RoutedLaneMessage = Context.Reference<
  { readonly messageId: MessageId; readonly laneThreadId: ThreadId } | undefined
>("t3/orchestration-v2/lanes/RoutedLaneMessage", { defaultValue: () => undefined });

/** A plain message from someone. Steers, restarts, T3's own sends and slash commands go as before. */
function mayOpenLane(command: MessageCommand): boolean {
  const plain =
    command.deliveryIntent === "auto" ||
    (command.deliveryIntent === undefined &&
      (command.dispatchMode.type === "queue_after_active" ||
        command.dispatchMode.type === "start_immediately"));
  return (
    plain &&
    command.creationSource !== "server" &&
    command.creationSource !== "provider" &&
    command.notification === undefined &&
    command.delegatedCompletion === undefined &&
    command.guestMessageId === undefined &&
    command.scheduledTaskId === undefined &&
    command.idleCompaction === undefined &&
    command.sourcePlanRef === undefined &&
    command.outputSchema === undefined &&
    command.freshContext !== true &&
    command.restartContinuationOfRunId === undefined &&
    command.usageLimitContinuationOfRunId === undefined &&
    command.manualContinuationOfRunId === undefined &&
    command.steerFollowUpOfRunId === undefined &&
    !isNativeMaintenanceCommand(command) &&
    !isSlashCommand(command)
  );
}

export const laneParentRow = (input: {
  readonly command: MessageCommand;
  readonly laneThreadId: ThreadId;
  readonly run: OrchestrationV2Run | undefined;
  readonly itemId: TurnItemId;
  readonly ordinal: number;
  readonly now: DateTime.Utc;
}) => {
  const { command, run, now } = input;
  const origin = {
    createdBy: command.createdBy,
    creationSource: command.creationSource,
    ...(command.senderThreadId === undefined ? {} : { senderThreadId: command.senderThreadId }),
    ...(command.linkedSender === undefined ? {} : { linkedSender: command.linkedSender }),
  };
  const content = {
    text: command.text,
    attachments: command.attachments,
    ...(command.context === undefined ? {} : { context: command.context }),
  };
  const place = {
    threadId: command.threadId,
    runId: run?.id ?? null,
    nodeId: run?.rootNodeId ?? null,
  };
  return {
    message: {
      ...origin,
      ...content,
      ...place,
      id: command.messageId,
      role: "user",
      streaming: false,
      createdAt: now,
      updatedAt: now,
    } satisfies OrchestrationV2ConversationMessage,
    item: {
      ...origin,
      ...content,
      ...place,
      id: input.itemId,
      type: "user_message",
      messageId: command.messageId,
      inputIntent: "steer",
      lane: { threadId: input.laneThreadId },
      providerThreadId: run?.providerThreadId ?? null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: input.ordinal,
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    } satisfies OrchestrationV2TurnItem,
  };
};

/**
 * Sends a message for a busy agent to a new lane. Returns the lane the message went to, or
 * undefined when the message should take its normal way, which every failure here falls back to.
 */
export const makeLaneRouter = <E, E2, E3, E4>(deps: {
  readonly hub: ReturnType<typeof makeLaneHub>;
  readonly projections: Pick<
    ProjectionStoreV2Shape,
    "findThread" | "getThreadRecords" | "getRunMessage" | "hasRunInterruptRequest"
  >;
  readonly lanesEnabled: Effect.Effect<boolean>;
  readonly hasReceipt: (commandId: CommandId) => Effect.Effect<boolean, E>;
  readonly dispatch: (command: OrchestrationV2ServerCommand) => Effect.Effect<unknown, E2>;
  readonly runSavingFiles: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2Run | undefined, E3>;
  readonly awaitFilesSaved: (runId: RunId) => Effect.Effect<void, E4>;
}) => {
  const { hub, projections, dispatch } = deps;

  const awaitsItsFirstTurn = Effect.fn("LaneRouter.awaitsItsFirstTurn")(function* (
    run: OrchestrationV2Run,
  ) {
    if (run.activeAttemptId === null) return false;
    const { providerTurns } = yield* projections.getThreadRecords(run.threadId, ["providerTurns"], {
      providerTurnAttemptIds: [run.activeAttemptId],
    });
    return providerTurns.every((turn) => turn.status === "pending");
  });

  const busyRun = Effect.fn("LaneRouter.busyRun")(function* (threadId: ThreadId) {
    const { runs, providerTurns } = yield* projections.getThreadRecords(
      threadId,
      ["runs", "providerTurns"],
      { runStatuses: ["starting", "running"], runningProviderTurnsOnly: true },
    );
    const run =
      runs.find(
        (candidate) =>
          candidate.status === "starting" ||
          providerTurns.some((turn) => turn.runAttemptId === candidate.activeAttemptId),
      ) ??
      (yield* Effect.findFirst(runs, awaitsItsFirstTurn).pipe(Effect.map(Option.getOrUndefined)));
    if (run === undefined || (yield* projections.hasRunInterruptRequest(threadId, run.id)))
      return undefined;
    const prompt = yield* projections.getRunMessage(threadId, run.id);
    return prompt !== undefined && isNativeMaintenanceCommand(prompt) ? undefined : run;
  });

  const hasQueuedRun = (threadId: ThreadId) =>
    projections
      .getThreadRecords(threadId, ["runs"], { runStatuses: ["queued"] })
      .pipe(Effect.map(({ runs }) => runs.length > 0));

  const occupiedRun = Effect.fn("LaneRouter.occupiedRun")(function* (threadId: ThreadId) {
    const busy = yield* busyRun(threadId);
    if (busy !== undefined) return busy;
    const saving = yield* deps.runSavingFiles(threadId);
    if (saving === undefined || saving.completedAt === null) return undefined;
    const savingMs =
      DateTime.toEpochMillis(yield* DateTime.now) - DateTime.toEpochMillis(saving.completedAt);
    if (savingMs >= SHORT_FILE_SAVE_MS) return saving;
    const saved = yield* deps
      .awaitFilesSaved(saving.id)
      .pipe(Effect.timeoutOption(SHORT_FILE_SAVE_MS - savingMs));
    if (Option.isNone(saved)) return saving;
    const started = yield* busyRun(threadId);
    if (started !== undefined || saving.status !== "completed") return started;
    return (yield* hasQueuedRun(threadId)) ? saving : undefined;
  });

  const considers = (command: MessageCommand) =>
    mayOpenLane(command) ? deps.lanesEnabled : Effect.succeed(false);

  const route = Effect.fn("LaneRouter.route")(
    function* (command: MessageCommand) {
      if (!(yield* considers(command))) return undefined;
      const laneThreadId = laneThreadIdFor(command.messageId);
      if (yield* deps.hasReceipt(command.commandId)) return undefined;
      const existing = yield* projections.findThread(laneThreadId);
      if (existing !== null) return existing.deletedAt === null ? laneThreadId : undefined;
      const thread = yield* projections.findThread(command.threadId);
      if (
        thread === null ||
        thread.deletedAt !== null ||
        thread.archivedAt !== null ||
        thread.lineage.sideChat === true
      )
        return undefined;
      if (command.senderThreadId === command.threadId) return undefined;
      const run = yield* occupiedRun(command.threadId);
      if (run === undefined) return undefined;

      const now = yield* DateTime.now;
      hub.routedFrom(command.messageId);
      const laneMessageId = laneMessageIdFor(command.messageId);
      const title = firstLineTitle(command.text) || "Lane";
      const selection = command.modelSelection ?? thread.modelSelection;
      const ids = {
        laneThreadId,
        mainThreadId: command.threadId,
        mainRunId: run.id,
        messageId: laneMessageId,
        provider: selection.instanceId,
        model: selection.model,
      };
      const failed = (stage: LaneFailureStage) => (cause: unknown) =>
        Effect.sync(() =>
          hub.record({ ...ids, event: "failed", stage, reason: laneFailureReason(cause) }),
        ).pipe(Effect.as(false));
      const opened = yield* dispatch({
        type: "thread.fork",
        commandId: CommandId.make(`${command.commandId}:lane`),
        sourceThreadId: command.threadId,
        targetThreadId: laneThreadId,
        sourcePoint: { type: "latest_stable" },
        sideChat: true,
        lane: true,
        title,
        createdBy: command.createdBy,
        creationSource: command.creationSource,
      }).pipe(Effect.as(true), Effect.catchCause(failed("open")));
      if (!opened) return undefined;
      hub.routed(laneMessageId, DateTime.toEpochMillis(now));
      const sent = yield* dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`${command.commandId}:lane-message`),
        threadId: laneThreadId,
        messageId: laneMessageId,
        text: command.text,
        attachments: command.attachments,
        ...(command.context === undefined ? {} : { context: command.context }),
        ...(command.modelSelection === undefined ? {} : { modelSelection: command.modelSelection }),
        ...(command.senderThreadId === undefined ? {} : { senderThreadId: command.senderThreadId }),
        ...(command.linkedSender === undefined ? {} : { linkedSender: command.linkedSender }),
        titleSeed: title,
        dispatchMode: { type: "start_immediately" },
        createdBy: command.createdBy,
        creationSource: command.creationSource,
      }).pipe(Effect.as(true), Effect.catchCause(failed("send")));
      if (!sent) {
        yield* dispatch({
          type: "thread.delete",
          commandId: CommandId.make(`${command.commandId}:lane-delete`),
          threadId: laneThreadId,
        }).pipe(Effect.catchCause(failed("open")));
        return undefined;
      }
      hub.record({
        ...ids,
        event: "rerouted",
        mainRunMs:
          run.startedAt === null
            ? null
            : DateTime.toEpochMillis(now) - DateTime.toEpochMillis(run.startedAt),
        savingFiles: run.status === "completed",
      });
      const durationMs = DateTime.toEpochMillis(yield* DateTime.now) - DateTime.toEpochMillis(now);
      if (durationMs >= SLOW_LANE_STEP_MS)
        hub.record({ ...ids, event: "slow_step", step: "route", durationMs });
      return laneThreadId;
    },
    (effect, command) =>
      effect.pipe(
        Effect.tap((laneThreadId) =>
          Effect.sync(() => {
            if (laneThreadId === undefined) hub.notRouted(command.messageId);
          }),
        ),
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            hub.record({
              event: "failed",
              stage: "route",
              mainThreadId: command.threadId,
              messageId: command.messageId,
              reason: laneFailureReason(cause),
            });
            return undefined;
          }),
        ),
      ),
  );

  /** Merging a lane by hand collapses it, whatever its last turn's outcome was. */
  const collapseInstead = Effect.fn("LaneRouter.collapseInstead")(function* (
    command: MergeBackCommand,
  ) {
    const source = yield* projections.findThread(command.sourceThreadId);
    if (!isLaneOf(source?.lineage, command.targetThreadId)) return undefined;
    const { runs } = yield* projections.getThreadRecords(command.sourceThreadId, ["runs"]);
    if (runs.length === 0 || runs.some((run) => LIVE_RUN_STATUSES.has(run.status)))
      return undefined;
    return {
      type: "thread.lane.update" as const,
      commandId: command.commandId,
      threadId: command.sourceThreadId,
      change: {
        type: "collapse" as const,
        throughRunOrdinal: Math.max(...runs.map((run) => run.ordinal)),
      },
    };
  });

  const refusesOwnLane = Effect.fn("LaneRouter.refusesOwnLane")(function* (
    command: MessageCommand,
  ) {
    if (
      command.senderThreadId === undefined ||
      command.createdBy !== "agent" ||
      command.creationSource === "server" ||
      command.creationSource === "provider"
    )
      return false;
    const sender = yield* projections.findThread(command.senderThreadId);
    if (!isLaneOf(sender?.lineage, command.threadId)) return false;
    hub.record({
      event: "message_to_main",
      refused: true,
      laneThreadId: command.senderThreadId,
      mainThreadId: command.threadId,
      messageId: command.messageId,
    });
    return true;
  });

  const recordFailed =
    (command: MessageCommand, laneThreadId: ThreadId, mainRunId?: RunId) => (cause: unknown) =>
      Effect.sync(() =>
        hub.record({
          event: "failed",
          stage: "record",
          laneThreadId,
          mainThreadId: command.threadId,
          ...(mainRunId === undefined ? {} : { mainRunId }),
          messageId: command.messageId,
          reason: laneFailureReason(cause),
        }),
      );

  return { considers, route, refusesOwnLane, collapseInstead, recordFailed };
};

export const LIVE_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);
