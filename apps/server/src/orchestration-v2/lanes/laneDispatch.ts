import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2ServerCommand,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { ServerSettingsService } from "../../serverSettings.ts";
import { isActiveRun } from "../CommandPolicy.ts";
import type { CommandReceiptStoreV2 } from "../CommandReceiptStore.ts";
import type { EffectOutboxV2 } from "../EffectOutbox.ts";
import type { makeMessageFollowUps } from "../messageFollowUps.ts";
import type { OrchestratorV2DispatchResult, OrchestratorV2Error } from "../Orchestrator.ts";
import type { ProjectionStoreV2Shape } from "../ProjectionStore.ts";
import type { EmitEvent, FailsDispatch } from "../threadChanges.ts";
import { LaneHub } from "./LaneHub.ts";
import { KEPT_WORK_PREFIX } from "./laneRecord.ts";
import { laneParentRow, makeLaneRouter, RoutedLaneMessage } from "./LaneRouter.ts";
import { LANE_REFUSAL } from "./laneText.ts";

type MessageCommand = Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }>;
type ForkCommand = Extract<OrchestrationV2ServerCommand, { readonly type: "thread.fork" }>;

/** Work a lane left to the main chat continues its conversation, unlike other wakes. */
export const isKeptLaneWork = (messageId: MessageCommand["messageId"]) =>
  messageId.startsWith(KEPT_WORK_PREFIX);

export const refuseLaneFork = Effect.fnUntraced(function* (
  command: ForkCommand,
  serverSettings: ServerSettingsService["Service"],
) {
  if (command.lane !== true) return;
  if (command.sideChat !== true) {
    return yield* Effect.fail("A lane is a side chat; fork it with `sideChat`.");
  }
  if ((yield* serverSettings.getSettings.pipe(Effect.orDie)).lanesEnabled) return;
  return yield* Effect.fail(
    "Lanes are off on this machine. The user can turn them on in its Settings → Labs.",
  );
});

/** Records a message its lane already took in the main chat. False: the message goes its own way. */
export const recordRoutedMessage = Effect.fnUntraced(function* <E>(
  command: MessageCommand,
  projection: Pick<OrchestrationV2ThreadProjection, "runs">,
  row: {
    readonly itemId: Parameters<typeof laneParentRow>[0]["itemId"];
    readonly ordinal: Effect.Effect<number, E>;
    readonly emit: EmitEvent;
  },
) {
  const routed = yield* RoutedLaneMessage;
  if (routed?.messageId !== command.messageId) return false;
  const now = yield* DateTime.now;
  const run = projection.runs.find(isActiveRun) ?? latestExecutedRun(projection.runs);
  const { message, item } = laneParentRow({
    command,
    laneThreadId: routed.laneThreadId,
    run: run ?? undefined,
    itemId: row.itemId,
    ordinal: yield* row.ordinal,
    now,
  });
  const place = {
    threadId: command.threadId,
    ...(message.runId === null ? {} : { runId: message.runId }),
    ...(message.nodeId === null ? {} : { nodeId: message.nodeId }),
    occurredAt: now,
  };
  yield* row.emit({ type: "message.updated", ...place, payload: message });
  yield* row.emit({ type: "turn-item.updated", ...place, payload: item });
  return true;
});

/** Wraps the orchestrator's dispatch: messages to a busy chat open lanes, answers close tasks. */
export const makeLaneDispatch = Effect.fnUntraced(function* (deps: {
  readonly projections: ProjectionStoreV2Shape;
  readonly serverSettings: ServerSettingsService["Service"];
  readonly commandReceipts: CommandReceiptStoreV2["Service"];
  readonly effectOutbox: EffectOutboxV2["Service"];
  readonly awaitsCheckpointCapture: (run: OrchestrationV2Run) => Effect.Effect<boolean>;
  readonly followUps: Effect.Success<ReturnType<typeof makeMessageFollowUps<OrchestratorV2Error>>>;
  readonly failsDispatch: FailsDispatch;
  readonly dispatch: (
    command: OrchestrationV2ServerCommand,
  ) => Effect.Effect<OrchestratorV2DispatchResult, OrchestratorV2Error>;
}) {
  const { projections, dispatch, failsDispatch } = deps;
  const router = makeLaneRouter({
    hub: yield* LaneHub,
    projections,
    lanesEnabled: deps.serverSettings.getSettings.pipe(
      Effect.map((settings) => settings.lanesEnabled),
      Effect.orElseSucceed(() => false),
    ),
    hasReceipt: (commandId) =>
      deps.commandReceipts.getByCommandId(commandId).pipe(Effect.map(Option.isSome)),
    dispatch,
    runSavingFiles: Effect.fnUntraced(function* (threadId) {
      const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
        runStatuses: [],
        includeLatestExecutedRun: true,
      });
      const latest = runs[0];
      return latest !== undefined && (yield* deps.awaitsCheckpointCapture(latest))
        ? latest
        : undefined;
    }),
    awaitFilesSaved: (runId) =>
      deps.effectOutbox.awaitSettled(`effect:checkpoint.capture:${runId}`),
  });
  const routing = yield* KeyedLock.make<ThreadId>();

  const throughLanes = Effect.fnUntraced(function* (command: MessageCommand) {
    const laneThreadId = yield* router.route(command);
    if (laneThreadId === undefined) return yield* dispatch(command);
    return yield* dispatch(command).pipe(
      Effect.provideService(RoutedLaneMessage, { messageId: command.messageId, laneThreadId }),
      Effect.tapCause(router.recordFailed(command, laneThreadId)),
    );
  });

  const send = Effect.fnUntraced(function* (message: MessageCommand) {
    return yield* (yield* router.considers(message))
      ? routing.withLock(message.threadId, throughLanes(message))
      : throughLanes(message);
  });

  return Effect.fnUntraced(function* (
    command: OrchestrationV2ServerCommand,
  ): Effect.fn.Return<OrchestratorV2DispatchResult, OrchestratorV2Error> {
    if (command.type === "thread.merge_back") {
      const collapse = yield* router.collapseInstead(command).pipe(failsDispatch(command));
      return yield* dispatch(collapse ?? command);
    }
    if (command.type !== "message.dispatch") return yield* dispatch(command);
    if (yield* router.refusesOwnLane(command).pipe(failsDispatch(command))) {
      return yield* Effect.fail(LANE_REFUSAL).pipe(failsDispatch(command));
    }
    return yield* deps.followUps.sendAnswering(command, send, dispatch);
  });
});
