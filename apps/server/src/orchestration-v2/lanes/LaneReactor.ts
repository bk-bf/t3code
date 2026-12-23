import {
  CommandId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  type RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { forkParked } from "../../serverActivation.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as EventSink from "../EventSink.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import { LaneHub } from "./LaneHub.ts";
import {
  type LaneEvent,
  laneFailureReason,
  type LaneFailureStage,
  makeLaneEventLog,
} from "./laneEvents.ts";
import { isRoutedLaneMessage } from "./laneRecord.ts";
import { LIVE_RUN_STATUSES } from "./LaneRouter.ts";
import { makeLanesOffWatch } from "./lanesOffWatch.ts";
import { LANE_MERGE_ITEM_TYPES, laneMergeText } from "./laneText.ts";

type LaneMessage = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "user_message" | "assistant_message" }
>;

const isLaneMessage = (item: OrchestrationV2TurnItem): item is LaneMessage =>
  item.type === "user_message" || item.type === "assistant_message";

const ms = DateTime.toEpochMillis;

const isDone = (item: LaneMessage) =>
  item.type === "user_message"
    ? item.status !== "pending" && item.status !== "cancelled"
    : !item.streaming && item.text.trim() !== "" && item.status !== "running";

const inTimeOrder = (items: ReadonlyArray<OrchestrationV2TurnItem>) => {
  const times = items.flatMap((item) => (item.startedAt === null ? [] : [ms(item.startedAt)]));
  return times.every((time, index) => index === 0 || times[index - 1]! <= time);
};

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
    id: TurnItemId.make(`lane-copy:${item.id}`),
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
  const write = yield* makeLaneEventLog;
  const outputs = yield* Queue.unbounded<Effect.Effect<void>>();

  const parentOfLane = new Map<ThreadId, ThreadId>();
  const mirrored = new Set<TurnItemId>();
  const answeredRuns = new Set<RunId>();
  const endedRuns = new Set<RunId>();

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

  const mirror = Effect.fn("LaneReactor.mirror")(function* (
    laneThreadId: ThreadId,
    parentThreadId: ThreadId,
    items: ReadonlyArray<OrchestrationV2TurnItem>,
  ) {
    const missing = items
      .filter(isLaneMessage)
      .filter(
        (item) => isDone(item) && !mirrored.has(item.id) && !isRoutedLaneMessage(item.messageId),
      );
    if (missing.length === 0) return;
    const parent = yield* projections.getThreadRecords(parentThreadId, ["runs"], {
      runStatuses: ["preparing", "starting", "running", "waiting"],
      includeLatestExecutedRun: true,
    });
    if (parent.thread.deletedAt !== null) return;
    const run =
      parent.runs.find((candidate) => LIVE_RUN_STATUSES.has(candidate.status)) ??
      latestExecutedRun(parent.runs);
    if (run === null || run === undefined) return;
    for (const item of missing) {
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
      }
      mirrored.add(item.id);
    }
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
    const { turnItems } = yield* projections.getThreadRecords(lane.id, ["turnItems"], {
      turnItemRunIds: merged.map((run) => run.id),
      turnItemTypes: LANE_MERGE_ITEM_TYPES,
    });
    const items = turnItems.toSorted((left, right) => left.ordinal - right.ordinal);
    const { text, messageCount } = laneMergeText({ laneThreadId: lane.id, items });
    const now = ms(yield* DateTime.now);
    const last = merged.at(-1)!;
    const finishedAtMs = last.completedAt === null ? now : ms(last.completedAt);
    if (
      hub.put({
        laneThreadId: lane.id,
        parentThreadId,
        throughRunOrdinal,
        text,
        messageCount,
        finishedAtMs,
        queuedAtMs: now,
      })
    ) {
      hub.record({
        ...ids(lane, last),
        event: "collapse_queued",
        throughRunOrdinal,
        messageCount,
        characters: text.length,
        finishToQueuedMs: Math.max(0, now - finishedAtMs),
        inTimeOrder: inTimeOrder(items),
      });
    }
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
      });
      return;
    }
    const { turnItems } = yield* projections.getThreadRecords(lane.id, ["turnItems"], {
      turnItemRunIds: [run.id],
      turnItemTypes: ["error"],
    });
    const error = turnItems.findLast((item) => item.type === "error");
    hub.record({
      ...ids(lane, run),
      event: "failed",
      stage: "run",
      reason: error === undefined ? run.status : `${run.status}: ${error.failure.class}`,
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
    const { turnItems } = yield* projections.getThreadRecords(laneThreadId, ["turnItems"], {
      turnItemRunIds: runs
        .filter((run) => run.ordinal > record.deliveredThroughRunOrdinal)
        .map((run) => run.id),
      turnItemTypes: ["user_message", "assistant_message"],
    });
    yield* mirror(
      laneThreadId,
      parentThreadId,
      turnItems.toSorted((left, right) => left.ordinal - right.ordinal),
    ).pipe(Effect.catchCause(failed(laneThreadId, "mirror")));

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
    if (
      latest.status !== "completed" ||
      records.runtimeRequests.some((request) => request.status === "pending") ||
      ((yield* projections.getThreadShell(laneThreadId))?.pendingBackgroundTasks?.length ?? 0) > 0
    )
      return;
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
    sync(laneThreadId).pipe(Effect.catchCause(failed(laneThreadId, "collapse")));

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
          const item = event.payload;
          if (!isLaneMessage(item)) return;
          if (item.type === "assistant_message" && item.runId !== null && item.text.trim() !== "") {
            yield* reportFirstOutput(event.threadId, item.runId);
          }
          return yield* isDone(item) ? syncLane(event.threadId) : Effect.void;
        }
        case "thread.deleted":
          parentOfLane.delete(event.threadId);
          return;
        case "run.updated":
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

  const start: LaneReactor["Service"]["start"] = Effect.fn("LaneReactor.start")(function* () {
    const record = (event: LaneEvent) =>
      Queue.offerUnsafe(
        outputs,
        Effect.flatMap(DateTime.now, (now) => write(now, event)),
      );
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        hub.attach({
          event: record,
          delivered: (merge, route, parts) => {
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
                  parts,
                  route,
                  finishToDeliveredMs: Math.max(0, ms(now) - merge.finishedAtMs),
                  queuedToDeliveredMs: Math.max(0, ms(now) - merge.queuedAtMs),
                });
              }),
            );
          },
        }),
      ),
      (detach) => Effect.sync(detach),
    );
    yield* Effect.forkScoped(Effect.forever(Effect.flatten(Queue.take(outputs))));

    const reactions = yield* KeyedLock.makeRunner<ThreadId>();
    const lanesOff = makeLanesOffWatch(hub.record);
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
        const sequence = yield* eventSink.latestSequence();
        for (const row of yield* findLanes) {
          parentOfLane.set(row.lane_id, row.parent_id);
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
          return parentThreadId === null
            ? lanesOff.observe(event, enabled)
            : reactions.run(parentThreadId, handle(event));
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

export const layer = Layer.effect(LaneReactor, make);
