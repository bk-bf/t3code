import {
  CommandId,
  type RunId,
  MessageId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { isOpenUserTask } from "@t3tools/contracts/userTasks";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { forkParked } from "../../serverActivation.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as EventSink from "../EventSink.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as TurnItemPositionStore from "../TurnItemPositionStore.ts";
import { LaneHub } from "./LaneHub.ts";
import {
  isAgentStep,
  type LaneEvent,
  laneFailureReason,
  type LaneFailureStage,
  makeLaneEventLog,
  SLOW_LANE_STEP_MS,
} from "./laneEvents.ts";
import {
  isRoutedLaneMessage,
  KEPT_WORK_PREFIX,
  LANE_PREFIX,
  LEFT_WORK_PREFIX,
} from "./laneRecord.ts";
import { LIVE_RUN_STATUSES } from "./LaneRouter.ts";
import { LANE_MERGE_ITEM_TYPES, laneMergeText, LEFT_WORK_WAKE, postAsMessage } from "./laneText.ts";
import { makeLanePlaces } from "./lanePlaces.ts";
import { makeMainChatWatch } from "./mainChatWatch.ts";
import { LANE_TEXT_CHARS_PER_TOKEN, makeTurnTokenReader } from "./turnTokens.ts";

type LaneMessage = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "user_message" | "assistant_message" }
>;

const isLaneMessage = (item: OrchestrationV2TurnItem): item is LaneMessage =>
  item.type === "user_message" || item.type === "assistant_message";

const ms = DateTime.toEpochMillis;

const ALIVE_INTERVAL = Duration.minutes(5);
const RELEASE_AFTER = Duration.minutes(1);

const isDone = (item: LaneMessage) =>
  item.type === "user_message"
    ? item.status !== "pending" && item.status !== "cancelled"
    : !item.streaming && item.text.trim() !== "" && item.status !== "running";

const doneAtMs = (item: LaneMessage) => ms(item.completedAt ?? item.updatedAt);

type TimeSpan = readonly [earliest: number, latest: number];

const fitsTimeOrder = (spans: ReadonlyArray<TimeSpan>) => {
  let reached = Number.NEGATIVE_INFINITY;
  return spans.every(([earliest, latest]) => {
    reached = Math.max(reached, earliest);
    return reached <= latest;
  });
};

const startToDone = (item: LaneMessage): TimeSpan => [
  ms(item.startedAt ?? item.completedAt ?? item.updatedAt),
  doneAtMs(item),
];

const writtenToStored = (
  item: LaneMessage,
  startedAt: DateTime.Utc,
  next: OrchestrationV2TurnItem | undefined,
): TimeSpan => {
  const storedAtOnce =
    item.type === "assistant_message" &&
    item.completedAt !== null &&
    ms(item.completedAt) === ms(startedAt);
  const calledAt =
    storedAtOnce && next !== undefined && !isLaneMessage(next) ? next.startedAt : null;
  return [Math.min(ms(startedAt), ms(calledAt ?? startedAt)), ms(startedAt)];
};

const inTimeOrder = (items: ReadonlyArray<OrchestrationV2TurnItem>) =>
  fitsTimeOrder(
    items.flatMap((item, index): ReadonlyArray<TimeSpan> => {
      if (item.startedAt === null) return [];
      if (item.type === "user_message" && item.status === "completed") return [startToDone(item)];
      if (isLaneMessage(item)) return [writtenToStored(item, item.startedAt, items[index + 1])];
      return [[ms(item.startedAt), ms(item.startedAt)]];
    }),
  );

const isSaid = (item: LaneMessage) =>
  item.type === "user_message" ? isDone(item) : item.text.trim() !== "";

const copyIdOf = (item: LaneMessage) => TurnItemId.make(`lane-copy:${item.id}`);

const sumTokens = (
  turns: ReadonlyArray<OrchestrationV2ProviderTurn>,
  field: "inputTokens" | "cachedInputTokens" | "outputTokens",
) => {
  const counts = turns.flatMap((turn) => turn.tokenUsage?.[field] ?? []);
  return counts.length === 0 ? null : counts.reduce((sum, count) => sum + count, 0);
};

/** The parent chat's copy of a lane message. Its fields already show in a client without lanes. */
const parentCopy = (input: {
  readonly item: LaneMessage;
  readonly parentThreadId: ThreadId;
  readonly run: OrchestrationV2Run;
  readonly ordinal: number;
}): OrchestrationV2TurnItem => {
  const { item, run } = input;
  const shared = {
    lane: { threadId: item.threadId },
    id: copyIdOf(item),
    threadId: input.parentThreadId,
    runId: run.id,
    nodeId: run.rootNodeId,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinal,
    status: "completed" as const,
    title: null,
    startedAt: item.startedAt,
    completedAt: item.completedAt ?? item.updatedAt,
    updatedAt: item.updatedAt,
    messageId: item.messageId,
    text: item.text,
  };
  return item.type === "assistant_message"
    ? {
        ...shared,
        type: "assistant_message",
        delivery: "async",
        streaming: false,
        ...(item.attachments === undefined ? {} : { attachments: item.attachments }),
        ...(item.mediaSizes === undefined ? {} : { mediaSizes: item.mediaSizes }),
      }
    : {
        ...shared,
        type: "user_message",
        inputIntent: "steer",
        attachments: item.attachments,
        createdBy: item.createdBy,
        creationSource: item.creationSource,
        ...(item.senderThreadId === undefined ? {} : { senderThreadId: item.senderThreadId }),
        ...(item.linkedSender === undefined ? {} : { linkedSender: item.linkedSender }),
        ...(item.context === undefined ? {} : { context: item.context }),
      };
};

export class LaneReactor extends Context.Service<
  LaneReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
    /** Returns once the deliveries and event lines queued so far are written. */
    readonly drain: Effect.Effect<void>;
  }
>()("t3/orchestration-v2/lanes/LaneReactor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const sql = yield* SqlClient.SqlClient;
  const hub = yield* LaneHub;
  const places = makeLanePlaces(yield* TurnItemPositionStore.TurnItemPositionStoreV2, sql);
  const write = yield* makeLaneEventLog;
  const outputs = yield* Queue.unbounded<Effect.Effect<void>>();
  const releases = yield* FiberMap.make<ThreadId>();

  const parentOfLane = new Map<ThreadId, ThreadId>();
  const mirrored = new Set<TurnItemId>();
  const placed = new Map<TurnItemId, number>();
  const answeredRuns = new Set<RunId>();
  const endedRuns = new Set<RunId>();
  const startedRuns = new Set<RunId>();
  const steppedRuns = new Set<RunId>();
  const turnTokens = makeTurnTokenReader(projections);
  const compactingItems = new Set<TurnItemId>();
  const held = new Set<string>();
  const lastCopiedAtMs = new Map<ThreadId, number>();

  const ids = (
    lane: Pick<OrchestrationV2AppThread, "id" | "lineage" | "modelSelection">,
    run?: OrchestrationV2Run,
  ) => ({
    laneThreadId: lane.id,
    mainThreadId: lane.lineage.parentThreadId,
    laneRunId: run?.id ?? null,
    messageId: run?.userMessageId ?? null,
    provider: (run?.modelSelection ?? lane.modelSelection).instanceId,
    model: (run?.modelSelection ?? lane.modelSelection).model,
  });

  const failed = (laneThreadId: ThreadId, stage: LaneFailureStage) => (cause: unknown) =>
    Effect.sync(() =>
      hub.record({
        event: "failed",
        stage,
        laneThreadId,
        mainThreadId: parentOfLane.get(laneThreadId) ?? null,
        reason: laneFailureReason(cause),
      }),
    ).pipe(Effect.andThen(Effect.logWarning("lane step failed", { laneThreadId, stage, cause })));

  const currentRun = Effect.fn("LaneReactor.currentRun")(function* (parentThreadId: ThreadId) {
    const parent = yield* projections.getThreadRecords(parentThreadId, ["runs"], {
      runStatuses: ["preparing", "starting", "running", "waiting"],
      includeLatestExecutedRun: true,
    });
    if (parent.thread.deletedAt !== null) return undefined;
    return (
      parent.runs.find((candidate) => LIVE_RUN_STATUSES.has(candidate.status)) ??
      latestExecutedRun(parent.runs) ??
      undefined
    );
  });

  const keepPlace = Effect.fn("LaneReactor.keepPlace")(function* (item: LaneMessage) {
    const parentThreadId = parentOfLane.get(item.threadId);
    if (parentThreadId === undefined || isRoutedLaneMessage(item.messageId)) return;
    const placedAt = placed.get(item.id);
    const readAt = item.type === "user_message" ? doneAtMs(item) : 0;
    const readAgain = placedAt !== undefined && placedAt < readAt && !mirrored.has(item.id);
    if (placedAt !== undefined && !readAgain) return;
    const run = yield* currentRun(parentThreadId);
    if (run === undefined) return;
    yield* places.keep({ threadId: parentThreadId, turnItemId: copyIdOf(item), run, readAgain });
    placed.set(item.id, readAt);
  });

  const mirror = Effect.fn("LaneReactor.mirror")(function* (
    laneThreadId: ThreadId,
    parentThreadId: ThreadId,
    items: ReadonlyArray<OrchestrationV2TurnItem>,
  ) {
    const missing = items
      .map(postAsMessage)
      .filter(isLaneMessage)
      .filter(
        (item) => isDone(item) && !mirrored.has(item.id) && !isRoutedLaneMessage(item.messageId),
      )
      .toSorted((left, right) => doneAtMs(left) - doneAtMs(right));
    if (missing.length === 0) return;
    const current = yield* currentRun(parentThreadId);
    if (current === undefined) return;
    for (const item of missing) {
      const placedIn = yield* places.runOf(parentThreadId, copyIdOf(item));
      const run =
        (placedIn === undefined || placedIn === current.id
          ? undefined
          : yield* projections.getRun(parentThreadId, placedIn)) ?? current;
      const copy = parentCopy({
        item,
        parentThreadId,
        run,
        ordinal: yield* projections.getNextTurnItemOrdinal(parentThreadId),
      });
      if (
        (yield* projections.getTurnItem({ threadId: parentThreadId, itemId: copy.id })) === null
      ) {
        yield* eventSink.write({
          priority: "command",
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId: parentThreadId }),
              type: "turn-item.updated",
              threadId: parentThreadId,
              runId: run.id,
              ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
              occurredAt: yield* DateTime.now,
              payload: copy,
            },
          ],
        });
        lastCopiedAtMs.set(laneThreadId, ms(yield* DateTime.now));
      }
      mirrored.add(item.id);
    }
  });

  const copyMerged = Effect.fn("LaneReactor.copyMerged")(function* (item: OrchestrationV2TurnItem) {
    const lane = yield* projections.getThread(item.threadId);
    const { parentThreadId, lane: record } = lane.lineage;
    if (record === undefined || parentThreadId === null || item.runId === null) return;
    const run = yield* projections.getRun(item.threadId, item.runId);
    if (run === undefined || run.ordinal > record.collapsedThroughRunOrdinal) return;
    yield* mirror(item.threadId, parentThreadId, [item]);
  });

  /** What the merged text and the main chat lack of the lane, read back from what was stored. */
  const checkMerge = Effect.fn("LaneReactor.checkMerge")(function* (input: {
    readonly laneThreadId: ThreadId;
    readonly parentThreadId: ThreadId;
    readonly runIds: ReadonlyArray<RunId>;
    readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly text: string;
    readonly mergedAtMs: number;
  }) {
    const { messages } = yield* projections.getThreadRecords(input.laneThreadId, ["messages"], {
      messageRunIds: input.runIds,
      messageRoles: ["user", "assistant"],
    });
    const copies: Array<{ readonly ordinal: number; readonly span: TimeSpan }> = [];
    let uncopiedMessageCount = 0;
    const posts = input.items.filter((item) => item.type === "dynamic_tool").map(postAsMessage);
    const done = input.items.map(postAsMessage).filter(isLaneMessage).filter(isDone);
    for (const item of done) {
      const row = yield* projections.getTurnItem({
        threadId: input.parentThreadId,
        itemId: isRoutedLaneMessage(item.messageId)
          ? idAllocator.derive.userTurnItem({
              messageId: MessageId.make(item.messageId.slice(LANE_PREFIX.length)),
            })
          : copyIdOf(item),
      });
      if (row === null) uncopiedMessageCount++;
      else {
        copies.push({
          ordinal: row.ordinal,
          span: startToDone(item),
        });
      }
    }
    return {
      missingMessageCount: [
        ...messages.filter(
          (message) =>
            message.notification === undefined && message.delegatedCompletion === undefined,
        ),
        ...posts.filter(isLaneMessage),
      ].filter(({ text }) => text.trim() !== "" && !input.text.includes(text)).length,
      uncopiedMessageCount,
      copiesInOrder: fitsTimeOrder(
        copies.toSorted((left, right) => left.ordinal - right.ordinal).map(({ span }) => span),
      ),
      slowestCopyMs: Math.max(
        0,
        (lastCopiedAtMs.get(input.laneThreadId) ?? input.mergedAtMs) - input.mergedAtMs,
      ),
    };
  });

  /** A main chat that finished before it got to a lane's left work would never start it. */
  const wakeForLeftWork = Effect.fn("LaneReactor.wakeForLeftWork")(
    function* (parentThreadId: ThreadId) {
      const merge = hub.waitingWork(parentThreadId);
      if (merge === undefined) return;
      const { thread, runs } = yield* projections.getThreadRecords(parentThreadId, ["runs"], {
        runStatuses: [...LIVE_RUN_STATUSES],
        includeLatestExecutedRun: true,
      });
      if (
        thread.deletedAt !== null ||
        thread.archivedAt !== null ||
        thread.snoozedUntil != null ||
        runs.some((run) => LIVE_RUN_STATUSES.has(run.status)) ||
        latestExecutedRun(runs)?.status !== "completed"
      )
        return;
      const prefix = hub.isKept(merge) ? KEPT_WORK_PREFIX : LEFT_WORK_PREFIX;
      const messageId = MessageId.make(`${prefix}${merge.laneThreadId}:${merge.throughRunOrdinal}`);
      yield* engine.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(messageId.replace(/^message/, "server")),
        threadId: parentThreadId,
        messageId,
        text: LEFT_WORK_WAKE,
        notification: {
          source: { kind: "system" },
          outcome: "updated",
          summary: "A lane left work for this chat",
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    },
    (effect, parentThreadId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.sync(() =>
            hub.record({
              event: "failed",
              stage: "wake",
              mainThreadId: parentThreadId,
              reason: laneFailureReason(cause),
            }),
          ),
        ),
      ),
  );

  const failureOf = Effect.fn("LaneReactor.failureOf")(function* (run: OrchestrationV2Run) {
    const { turnItems } = yield* projections.getThreadRecords(run.threadId, ["turnItems"], {
      turnItemRunIds: [run.id],
      turnItemTypes: ["error"],
    });
    const error = turnItems.findLast((item) => item.type === "error");
    return error?.type === "error" ? error.failure : undefined;
  });

  /** A failure nobody takes up again. A lane at a usage limit goes on when the limit resets. */
  const finalFailureOf = Effect.fn("LaneReactor.finalFailureOf")(function* (
    run: OrchestrationV2Run,
  ) {
    if (run.status !== "failed") return undefined;
    const failure = (yield* failureOf(run)) ?? {
      class: "unknown" as const,
      message: "T3 Code recorded no reason.",
    };
    return failure.class === "usage_limit" ? undefined : failure;
  });

  const queueMerge = Effect.fn("LaneReactor.queueMerge")(function* (
    lane: OrchestrationV2AppThread,
    runs: ReadonlyArray<OrchestrationV2Run>,
    fromRunOrdinal: number,
    throughRunOrdinal: number,
  ) {
    const parentThreadId = lane.lineage.parentThreadId;
    const merged = runs.filter(
      (run) =>
        run.ordinal > fromRunOrdinal &&
        run.ordinal <= throughRunOrdinal &&
        run.status !== "rolled_back",
    );
    if (parentThreadId === null || merged.length === 0) return;
    const last = merged.at(-1)!;
    const { turnItems } = yield* projections.getThreadRecords(lane.id, ["turnItems"], {
      turnItemRunIds: merged.map((run) => run.id),
      turnItemTypes: LANE_MERGE_ITEM_TYPES,
    });
    const items = turnItems.toSorted((left, right) => left.ordinal - right.ordinal);
    const collapsedAt = lane.lineage.lane?.collapsedAt ?? null;
    const mergedAtMs = collapsedAt === null ? ms(yield* DateTime.now) : Date.parse(collapsedAt);
    yield* mirror(lane.id, parentThreadId, items).pipe(
      Effect.catchCause(failed(lane.id, "mirror")),
    );
    const { text, messageCount, leavesWork } = laneMergeText({
      laneThreadId: lane.id,
      items,
      failure: yield* finalFailureOf(last),
    });
    const now = ms(yield* DateTime.now);
    const finishedAtMs = last.completedAt === null ? now : ms(last.completedAt);
    const merge = {
      laneThreadId: lane.id,
      parentThreadId,
      throughRunOrdinal,
      text,
      messageCount,
      leavesWork,
      openedAtMs: ms(lane.createdAt),
      finishedAtMs,
      queuedAtMs: now,
    };
    if (hub.put(merge)) {
      hub.record({
        ...ids(lane, last),
        event: "collapse_queued",
        throughRunOrdinal,
        messageCount,
        characters: text.length,
        finishToQueuedMs: Math.max(0, now - finishedAtMs),
        inTimeOrder: inTimeOrder(items),
        ...(yield* checkMerge({
          laneThreadId: lane.id,
          parentThreadId,
          runIds: merged.map((run) => run.id),
          items,
          text,
          mergedAtMs,
        })),
      });
      hub.reportKept(merge);
      lastCopiedAtMs.delete(lane.id);
    }
    yield* wakeForLeftWork(parentThreadId);
  });

  const reportEnd = Effect.fn("LaneReactor.reportEnd")(function* (
    lane: OrchestrationV2AppThread,
    run: OrchestrationV2Run,
  ) {
    if (endedRuns.has(run.id)) return;
    endedRuns.add(run.id);
    if (run.status === "completed") {
      const { providerTurns } = yield* projections.getThreadRecords(lane.id, ["providerTurns"], {
        providerTurnAttemptIds: run.activeAttemptId === null ? [] : [run.activeAttemptId],
      });
      hub.record({
        ...ids(lane, run),
        event: "finished",
        messageToFinishMs: Math.max(
          0,
          ms(run.completedAt ?? (yield* DateTime.now)) - ms(run.requestedAt),
        ),
        inputTokens: sumTokens(providerTurns, "inputTokens"),
        cachedInputTokens: sumTokens(providerTurns, "cachedInputTokens"),
        outputTokens: sumTokens(providerTurns, "outputTokens"),
        tokens: yield* turnTokens.take(run),
      });
      return;
    }
    const failure = yield* failureOf(run);
    hub.record({
      ...ids(lane, run),
      event: "failed",
      stage: "run",
      reason: failure === undefined ? run.status : `${run.status}: ${failure.class}`,
      tokens: yield* turnTokens.take(run),
    });
  });

  /** Brings the parent chat and the merge queue up to date with the lane. Safe to repeat. */
  const sync = Effect.fn("LaneReactor.sync")(function* (laneThreadId: ThreadId) {
    const { thread: lane, ...records } = yield* projections.getThreadRecords(laneThreadId, [
      "runs",
      "runtimeRequests",
    ]);
    const record = lane.lineage.lane;
    const parentThreadId = lane.lineage.parentThreadId;
    if (record === undefined || parentThreadId === null || lane.deletedAt !== null) return;
    const runs = records.runs.toSorted((left, right) => left.ordinal - right.ordinal);
    if (record.collapsedThroughRunOrdinal > record.deliveredThroughRunOrdinal) {
      yield* queueMerge(
        lane,
        runs,
        record.deliveredThroughRunOrdinal,
        record.collapsedThroughRunOrdinal,
      );
    }
    const latest = runs.findLast((run) => run.status !== "rolled_back");
    if (latest === undefined) return;
    if (runs.some((run) => LIVE_RUN_STATUSES.has(run.status))) {
      if (record.status === "collapsed") {
        yield* engine.dispatch({
          type: "thread.lane.update",
          commandId: CommandId.make(`server:lane-open:${latest.id}`),
          threadId: laneThreadId,
          change: { type: "open" },
        });
      }
      return;
    }
    if (latest.ordinal <= record.collapsedThroughRunOrdinal) return;
    yield* reportEnd(lane, latest);
    if (latest.status !== "completed" && (yield* finalFailureOf(latest)) === undefined) return;
    const waitingFor = records.runtimeRequests.some((request) => request.status === "pending")
      ? "request"
      : ((yield* projections.getThreadShell(laneThreadId))?.pendingBackgroundTasks?.length ?? 0) > 0
        ? "background_work"
        : null;
    if (waitingFor !== null) {
      const key = `${latest.id}:${waitingFor}`;
      if (!held.has(key)) hub.record({ ...ids(lane, latest), event: "collapse_held", waitingFor });
      held.add(key);
      return;
    }
    yield* engine.dispatch({
      type: "thread.lane.update",
      commandId: CommandId.make(`server:lane-collapse:${latest.id}`),
      threadId: laneThreadId,
      change: { type: "collapse", throughRunOrdinal: latest.ordinal },
    });
    const collapsed = yield* projections.getThread(laneThreadId);
    yield* queueMerge(collapsed, runs, record.collapsedThroughRunOrdinal, latest.ordinal);
  });

  const syncLane = (laneThreadId: ThreadId) =>
    sync(laneThreadId).pipe(
      Effect.catchCause(failed(laneThreadId, "collapse")),
      Effect.timed,
      Effect.map(([duration]) => {
        const durationMs = Math.round(Duration.toMillis(duration));
        if (durationMs < SLOW_LANE_STEP_MS) return;
        const mainThreadId = parentOfLane.get(laneThreadId) ?? null;
        hub.record({ event: "slow_step", laneThreadId, mainThreadId, step: "sync", durationMs });
      }),
    );

  const release = (laneThreadId: ThreadId) =>
    engine
      .releaseFinishedLane(laneThreadId)
      .pipe(
        Effect.catchCause((cause) => failed(laneThreadId, "release")(cause).pipe(Effect.as(true))),
      );

  const releaseLater = (laneThreadId: ThreadId) =>
    Effect.sleep(RELEASE_AFTER).pipe(
      Effect.andThen(release(laneThreadId)),
      Effect.repeat({ until: (released) => released }),
      FiberMap.run(releases, laneThreadId),
      Effect.asVoid,
    );

  const reportRunStarted = Effect.fn("LaneReactor.reportRunStarted")(function* (
    run: OrchestrationV2Run,
  ) {
    if ((run.status !== "starting" && run.status !== "running") || startedRuns.has(run.id)) return;
    startedRuns.add(run.id);
    const lane = yield* projections.getThread(run.threadId);
    hub.record({ ...ids(lane, run), event: "lane_run_started" });
  });

  const reportFirstStep = Effect.fn("LaneReactor.reportFirstStep")(function* (
    item: OrchestrationV2TurnItem,
  ) {
    if (item.runId === null || !isAgentStep(item.type) || steppedRuns.has(item.runId)) return;
    steppedRuns.add(item.runId);
    const run = yield* projections.getRun(item.threadId, item.runId);
    if (run === undefined) return;
    hub.record({
      ...ids(yield* projections.getThread(item.threadId), run),
      event: "first_step",
      step: item.type,
      messageToFirstStepMs: Math.max(0, ms(yield* DateTime.now) - ms(run.requestedAt)),
    });
  });

  const reportCompaction = Effect.fn("LaneReactor.reportCompaction")(function* (
    item: Extract<OrchestrationV2TurnItem, { readonly type: "compaction" }>,
  ) {
    const running = item.status === "running" || item.status === "pending";
    if (item.runId === null || (running && compactingItems.has(item.id))) return;
    const run = yield* projections.getRun(item.threadId, item.runId);
    if (run === undefined) return;
    const event = {
      ...ids(yield* projections.getThread(item.threadId), run),
      afterFirstStep: steppedRuns.has(item.runId),
    };
    if (running) {
      compactingItems.add(item.id);
      return hub.record({ ...event, event: "compaction_started" });
    }
    compactingItems.delete(item.id);
    const endedAt = item.completedAt ?? item.updatedAt;
    hub.record({
      ...event,
      event: "compacted",
      status: item.status === "completed" ? "completed" : "failed",
      durationMs: Math.max(0, ms(endedAt) - ms(item.startedAt ?? endedAt)),
      beforeTokens: item.beforeTokenCount ?? null,
      afterTokens: item.afterTokenCount ?? null,
    });
  });

  const reportFirstOutput = Effect.fn("LaneReactor.reportFirstOutput")(function* (
    laneThreadId: ThreadId,
    runId: RunId,
  ) {
    if (answeredRuns.has(runId)) return;
    answeredRuns.add(runId);
    const lane = yield* projections.getThread(laneThreadId);
    const run = yield* projections.getRun(laneThreadId, runId);
    if (run === undefined) return;
    hub.record({
      ...ids(lane, run),
      event: "first_output",
      messageToFirstOutputMs: Math.max(
        0,
        ms(yield* DateTime.now) - (hub.takeRoutedAt(run.userMessageId) ?? ms(run.requestedAt)),
      ),
    });
  });

  const opened = (thread: OrchestrationV2AppThread, openedAtMs: number) =>
    Effect.sync(() => {
      if (thread.lineage.parentThreadId === null) return;
      parentOfLane.set(thread.id, thread.lineage.parentThreadId);
      hub.record({
        ...ids(thread),
        event: "opened",
        openedBy: thread.createdBy,
        openMs: Math.max(0, openedAtMs - ms(thread.createdAt)),
      });
    });

  const handle: LaneReactor["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      if (event.type === "thread.created" && event.payload.lineage.lane !== undefined) {
        return yield* opened(event.payload, ms(yield* DateTime.now));
      }
      if (!parentOfLane.has(event.threadId)) return;
      switch (event.type) {
        case "turn-item.updated": {
          const item = postAsMessage(event.payload);
          yield* reportFirstStep(event.payload);
          if (item.type === "compaction") return yield* reportCompaction(item);
          if (!isLaneMessage(item)) return;
          if (item.type === "assistant_message" && item.runId !== null && item.text.trim() !== "") {
            yield* reportFirstOutput(event.threadId, item.runId);
          }
          if (isSaid(item)) {
            yield* keepPlace(item).pipe(Effect.catchCause(failed(event.threadId, "mirror")));
          }
          if (!isDone(item)) return;
          yield* copyMerged(item).pipe(Effect.catchCause(failed(event.threadId, "mirror")));
          if (event.payload.type === "dynamic_tool") return;
          return yield* syncLane(event.threadId);
        }
        case "thread.deleted":
          parentOfLane.delete(event.threadId);
          return yield* FiberMap.remove(releases, event.threadId);
        case "run.created":
        case "run.updated":
          turnTokens.see(event.payload);
          yield* reportRunStarted(event.payload);
          yield* syncLane(event.threadId);
          return yield* LIVE_RUN_STATUSES.has(event.payload.status)
            ? FiberMap.remove(releases, event.threadId)
            : releaseLater(event.threadId);
        case "runtime-request.updated":
        case "provider-thread.updated":
        case "thread.metadata-updated":
          return yield* syncLane(event.threadId);
        default:
          return;
      }
    },
    (effect, event) => effect.pipe(Effect.catchCause(failed(event.threadId, "watch"))),
  );

  const confirmDelivery = (laneThreadId: ThreadId, throughRunOrdinal: number) =>
    engine
      .dispatch({
        type: "thread.lane.update",
        commandId: CommandId.make(`server:lane-delivered:${laneThreadId}:${throughRunOrdinal}`),
        threadId: laneThreadId,
        change: { type: "delivered", throughRunOrdinal },
      })
      .pipe(Effect.asVoid, Effect.catchCause(failed(laneThreadId, "deliver")));

  /** Tasks filed while posts were not copied point at a message their chat lacks. */
  const copyPostsOfOpenTasks = Effect.fn("LaneReactor.copyPostsOfOpenTasks")(function* (
    parentThreadId: ThreadId,
  ) {
    const { userTasks } = yield* projections.getThread(parentThreadId);
    for (const task of (userTasks ?? []).filter(isOpenUserTask)) {
      const itemId = TurnItemId.make(task.passage.messageId);
      const [holder] = yield* sql<{ readonly thread_id: ThreadId }>`
        SELECT thread_id FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${itemId}
      `;
      if (holder === undefined || parentOfLane.get(holder.thread_id) !== parentThreadId) continue;
      const post = yield* projections.getTurnItem({ threadId: holder.thread_id, itemId });
      if (post !== null) yield* copyMerged(post);
    }
  });

  const start: LaneReactor["Service"]["start"] = Effect.fn("LaneReactor.start")(function* () {
    const record = (event: LaneEvent) =>
      Queue.offerUnsafe(
        outputs,
        Effect.flatMap(DateTime.now, (now) => write(now, event)),
      );
    yield* Effect.addFinalizer(() =>
      Effect.flatMap(DateTime.now, (now) => write(now, { event: "server_stopped" })),
    );
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        hub.attach({
          event: record,
          delivered: (merge, route, handed) => {
            Queue.offerUnsafe(
              outputs,
              Effect.gen(function* () {
                yield* confirmDelivery(merge.laneThreadId, merge.throughRunOrdinal);
                const now = yield* DateTime.now;
                yield* write(now, {
                  event: "collapse_delivered",
                  laneThreadId: merge.laneThreadId,
                  mainThreadId: merge.parentThreadId,
                  throughRunOrdinal: merge.throughRunOrdinal,
                  messageCount: merge.messageCount,
                  ...handed,
                  estimatedTokens: Math.round(handed.characters / LANE_TEXT_CHARS_PER_TOKEN),
                  route,
                  finishToDeliveredMs: Math.max(0, ms(now) - merge.finishedAtMs),
                  queuedToDeliveredMs: Math.max(0, ms(now) - merge.queuedAtMs),
                });
                yield* release(merge.laneThreadId);
              }),
            );
          },
          dropped: (merge) => {
            Queue.offerUnsafe(
              outputs,
              Effect.gen(function* () {
                yield* confirmDelivery(merge.laneThreadId, merge.throughRunOrdinal);
                yield* write(yield* DateTime.now, {
                  event: "collapse_dropped",
                  laneThreadId: merge.laneThreadId,
                  mainThreadId: merge.parentThreadId,
                  throughRunOrdinal: merge.throughRunOrdinal,
                  messageCount: merge.messageCount,
                });
                yield* release(merge.laneThreadId);
              }),
            );
          },
        }),
      ),
      (detach) => Effect.sync(detach),
    );
    yield* Effect.forkScoped(Effect.forever(Effect.flatten(Queue.take(outputs))));

    const reactions = yield* KeyedLock.makeRunner<ThreadId>();
    const findLanes = sql<{ readonly lane_id: ThreadId; readonly parent_id: ThreadId }>`
      SELECT thread_id AS lane_id, json_extract(payload_json, '$.lineage.parentThreadId') AS parent_id
      FROM orchestration_v2_projection_threads
      WHERE json_extract(payload_json, '$.lineage.lane.status') IS NOT NULL
        AND json_extract(payload_json, '$.deletedAt') IS NULL
    `;
    yield* forkParked(
      Effect.gen(function* () {
        const enabled = Effect.map(settings.getSettings, ({ lanesEnabled }) => lanesEnabled).pipe(
          Effect.orElseSucceed(() => true),
        );
        const mainChats = makeMainChatWatch({
          hub,
          lanesEnabled: enabled,
          laneParent: (threadId) => parentOfLane.get(threadId),
          getRunMessage: projections.getRunMessage,
          turnTokens: makeTurnTokenReader(projections),
        });
        const recordState = (event: "server_started" | "alive") =>
          Effect.map(enabled, (lanesEnabled) =>
            hub.record({
              event,
              lanesEnabled,
              lanes: parentOfLane.size,
              mergesQueued: hub.size(),
            }),
          );
        const sequence = yield* eventSink.latestSequence();
        const lanes = yield* findLanes;
        for (const row of lanes) parentOfLane.set(row.lane_id, row.parent_id);
        yield* recordState("server_started");
        yield* Effect.forkScoped(
          recordState("alive").pipe(Effect.schedule(Schedule.spaced(ALIVE_INTERVAL))),
        );
        for (const parentThreadId of new Set(lanes.map((row) => row.parent_id))) {
          yield* reactions.run(
            parentThreadId,
            copyPostsOfOpenTasks(parentThreadId).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("lane posts of open tasks not copied", { parentThreadId, cause }),
              ),
            ),
          );
        }
        for (const row of lanes) {
          yield* reactions.run(row.parent_id, syncLane(row.lane_id));
        }
        yield* Stream.runForEach(engine.streamDomainEventsFrom(sequence), (event) => {
          const parentThreadId =
            parentOfLane.get(event.threadId) ??
            (event.type === "thread.created" && event.payload.lineage.lane !== undefined
              ? event.payload.lineage.parentThreadId
              : null);
          if (event.type === "thread.created" && parentThreadId !== null)
            parentOfLane.set(event.threadId, parentThreadId);
          if (parentThreadId === null) {
            const ended = event.type === "run.updated" && event.payload.status === "completed";
            return ended && hub.waitingWork(event.threadId) !== undefined
              ? mainChats
                  .observe(event)
                  .pipe(
                    Effect.andThen(reactions.run(event.threadId, wakeForLeftWork(event.threadId))),
                  )
              : mainChats.observe(event);
          }
          return reactions.run(parentThreadId, handle(event));
        });
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.sync(() =>
            hub.record({ event: "failed", stage: "watch", reason: laneFailureReason(cause) }),
          ).pipe(Effect.andThen(Effect.logWarning("lane event stream failed", { cause }))),
        ),
      ),
    );
  });

  const drain = Effect.gen(function* () {
    const reached = yield* Deferred.make<void>();
    yield* Queue.offer(outputs, Effect.asVoid(Deferred.succeed(reached, undefined)));
    yield* Deferred.await(reached);
  });

  return { start, handle, drain } satisfies LaneReactor["Service"];
});

export const layer = Layer.effect(LaneReactor, make).pipe(
  Layer.provide(TurnItemPositionStore.layer),
);
