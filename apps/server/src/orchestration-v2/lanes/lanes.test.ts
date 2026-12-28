import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  ScheduledTaskId,
  TurnItemId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderFailure,
  OrchestrationV2ServerCommand,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../../../testkit/CapturingCodexAdapter.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as EventSink from "../EventSink.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import * as RuntimeLayer from "../runtimeLayer.ts";
import * as CodexAdapterSupport from "../Adapters/CodexAdapterSupport.ts";
import { claudeTurnContextHooks } from "../Adapters/claudeTurnContextHooks.ts";
import { LANE_EVENTS_FILE } from "./laneEvents.ts";
import { LaneHub, makeLaneHub } from "./LaneHub.ts";
import * as LaneReactor from "./LaneReactor.ts";
import { laneThreadIdFor } from "./laneRecord.ts";
import { LANE_REFUSAL } from "./laneText.ts";
import { sumTurnTokens } from "./turnTokens.ts";

const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const mainId = ThreadId.make("thread:lanes-main");
const origin = { createdBy: "user", creationSource: "web" } as const;
const decodeLine = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

const setup = Effect.fn("lanesTest.setup")(function* (
  lanesEnabled: boolean,
  options: { readonly holdFileSave?: true; readonly processPerThread?: true } = {},
) {
  const working = new Set<ThreadId>();
  const processes: Array<{
    readonly threadId: ThreadId;
    readonly closed: Deferred.Deferred<void>;
  }> = [];
  const resumed: Array<ThreadId> = [];
  const filesSaved = yield* Deferred.make<void>();
  const providerStarted = yield* Deferred.make<void>();
  const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
  const holds = new Map<string, Deferred.Deferred<void>>();
  const replies = new Map<string, string>();
  const failures = new Map<ThreadId, OrchestrationV2ProviderFailure>();
  const failureOf = (providerTurnId: string | null) =>
    [...failures].find(([threadId]) =>
      providerTurnId?.startsWith(`provider-turn:${threadId}:`),
    )?.[1];
  const contexts = new Map<ThreadId, () => string | undefined>();
  const lastLine = (text: string) => text.trim().split("\n").at(-1)!;
  for (const key of ["build", "first", "second"]) holds.set(key, yield* Deferred.make<void>());
  const base = makeCapturingCodexAdapter(captured, {
    modelSelection,
    response: (turn) => replies.get(lastLine(turn.text)) ?? `Answer to ${lastLine(turn.text)}`,
    holdTurn: (turn) => {
      const hold = holds.get(lastLine(turn.text));
      return hold === undefined ? Effect.void : Deferred.await(hold);
    },
  });
  const capabilities = {
    ...CodexAdapterSupport.CodexProviderCapabilities,
    sessions: {
      ...CodexAdapterSupport.CodexProviderCapabilities.sessions,
      supportsMultipleProviderThreadsPerSession: options.processPerThread === undefined,
    },
  };
  const openProcess = Effect.fn("lanesTest.openProcess")(function* (threadId: ThreadId) {
    const closed = yield* Deferred.make<void>();
    processes.push({ threadId, closed });
    yield* Effect.addFinalizer(() => Deferred.succeed(closed, undefined));
  });
  const adapter = {
    ...base,
    getCapabilities: () => Effect.succeed(capabilities),
    openSession: (input) => {
      if (input.takeTurnContext !== undefined) contexts.set(input.threadId, input.takeTurnContext);
      return base.openSession(input).pipe(
        Effect.tap(() => openProcess(input.threadId)),
        Effect.map((session) => ({
          ...session,
          events: session.events.pipe(
            Stream.filter(
              (event) =>
                event.type !== "turn_item.updated" ||
                failureOf(event.turnItem.providerTurnId) === undefined,
            ),
            Stream.map((event) => {
              if (event.type !== "turn.terminal" || event.status !== "completed") return event;
              const failure = failureOf(event.providerTurnId);
              return failure === undefined
                ? event
                : {
                    ...event,
                    status: "failed" as const,
                    failure,
                    failureItemOrdinal: event.runOrdinal * 100 + 1,
                  };
            }),
          ),
          providerSession: { ...session.providerSession, capabilities },
          hasPendingBackgroundWork: Effect.sync(() => working.has(input.threadId)),
          resumeThread: (resume) => {
            resumed.push(input.threadId);
            return session.resumeThread(resume);
          },
          startTurn: (turn) =>
            (lastLine(turn.message.text) === "slow start"
              ? Deferred.await(providerStarted)
              : Effect.void
            ).pipe(Effect.andThen(session.startTurn(turn))),
          rollbackThread: ({ providerThread }) =>
            Effect.succeed({ providerThread, messages: [], runtimeRequests: [] }),
          forkThread: ({ sourceProviderThread, targetThreadId }) =>
            Effect.succeed({
              ...sourceProviderThread,
              id: ProviderThreadId.make(`provider-thread:fork:${targetThreadId}`),
              appThreadId: targetThreadId,
              ownerNodeId: null,
              nativeThreadRef: {
                driver: base.driver,
                nativeId: `native-fork:${targetThreadId}`,
                strength: "strong" as const,
              },
              forkedFrom: null,
              firstRunOrdinal: null,
              lastRunOrdinal: null,
            }),
        })),
      );
    },
  } satisfies ProviderAdapter.ProviderAdapter["Service"];
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerSettings = ServerSettings.layerTest({
    promptSuggestionsEnabled: false,
    responseStreamingMode: "turn",
    lanesEnabled,
  });
  const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-lanes-" });
  const services = yield* LaneReactor.layer.pipe(
    Layer.provideMerge(
      ProviderReplayHarness.layerWithRegistry(
        { name: "lanes" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        {
          databaseLayer: layerDatabase,
          serverSettings: layerSettings,
          ...(options.holdFileSave === undefined
            ? {}
            : {
                wrapProjectionStore: (store) => ({
                  ...store,
                  getCheckpointCaptureContext: (...args) =>
                    Deferred.await(filesSaved).pipe(
                      Effect.andThen(store.getCheckpointCaptureContext(...args)),
                    ),
                }),
              }),
        },
      ),
    ),
    Layer.provideMerge(
      Layer.mergeAll(ProjectionStore.layer, RuntimeLayer.layerEventSink, IdAllocator.layer),
    ),
    Layer.provideMerge(Layer.mergeAll(layerDatabase, layerSettings, layerConfig)),
    Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(Layer.sync(LaneHub, makeLaneHub)),
    Layer.build,
  );
  return yield* Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const reactor = yield* LaneReactor.LaneReactor;
    const settings = yield* ServerSettings.ServerSettingsService;
    const files = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { serverTracePath } = yield* ServerConfig.ServerConfig;
    const reactions = Quiescence.makeController();
    yield* reactor.start().pipe(Effect.provideService(Quiescence.Quiescence, reactions.tracker));

    const until = (matches: (event: OrchestrationV2DomainEvent) => boolean) =>
      orchestrator
        .streamDomainEventsFrom(0)
        .pipe(Stream.filter(matches), Stream.runHead, Effect.map(Option.getOrThrow));
    const send = (
      text: string,
      options: Partial<
        Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }>
      > = {},
    ) =>
      orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`send:${text}`),
          threadId: mainId,
          messageId: MessageId.make(`message:${text}`),
          text,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          ...origin,
          ...options,
        })
        .pipe(Effect.tap(() => TestClock.adjust("1 second")));
    const turnRunning = (threadId: ThreadId) =>
      until(
        (event) =>
          event.type === "provider-turn.updated" &&
          event.threadId === threadId &&
          event.payload.status === "running",
      );
    const laneWas = (text: string, matches: "collapsed" | "delivered") =>
      until(
        (event) =>
          event.type === "thread.metadata-updated" &&
          event.threadId === laneThreadIdFor(MessageId.make(`message:${text}`)) &&
          event.payload.lineage.lane !== undefined &&
          (matches === "collapsed"
            ? event.payload.lineage.lane.collapsedThroughRunOrdinal > 0
            : event.payload.lineage.lane.deliveredThroughRunOrdinal > 0),
      ).pipe(Effect.andThen(reactions.awaitIdle));
    const events = Effect.gen(function* () {
      yield* reactor.drain;
      const text = yield* files.readFileString(
        path.join(path.dirname(serverTracePath), LANE_EVENTS_FILE),
      );
      return yield* Effect.forEach(text.trim().split("\n"), (line) => decodeLine(line));
    });

    const compact = Effect.fn("lanesTest.compact")(function* (
      threadId: ThreadId,
      status: "running" | "completed",
      startedAt: DateTime.Utc,
    ) {
      const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
      const run = runs.at(-1)!;
      const now = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`compaction:${threadId}:${status}`),
            type: "turn-item.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              id: TurnItemId.make(`compaction:${threadId}`),
              threadId,
              runId: run.id,
              nodeId: run.rootNodeId,
              providerThreadId: run.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1_000,
              status,
              title: null,
              startedAt,
              completedAt: status === "completed" ? now : null,
              updatedAt: now,
              type: "compaction",
              driver: null,
              ...(status === "completed"
                ? { beforeTokenCount: 351_232, afterTokenCount: 42_048 }
                : {}),
            } satisfies OrchestrationV2TurnItem,
          },
        ],
      });
    });

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-main"),
      threadId: mainId,
      projectId: ProjectId.make("project:lanes"),
      title: "Main",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      ...origin,
    });
    yield* send("build", { dispatchMode: { type: "start_immediately" } });
    yield* turnRunning(mainId);
    return {
      orchestrator,
      projections,
      eventSink,
      captured,
      working,
      processes: (threadId: ThreadId) =>
        processes.filter((process) => process.threadId === threadId),
      resumed,
      replies,
      failures,
      until,
      send,
      turnRunning,
      laneWas,
      events,
      compact,
      idle: reactions.awaitIdle,
      release: (key: string) =>
        TestClock.adjust("1 second").pipe(
          Effect.andThen(Deferred.succeed(holds.get(key)!, undefined)),
        ),
      endTurn: (key: string) =>
        TestClock.adjust("1 second").pipe(
          Effect.andThen(Deferred.succeed(holds.get(key)!, undefined)),
          Effect.andThen(
            until(
              (event) =>
                event.type === "run.updated" &&
                event.threadId === mainId &&
                event.payload.status === "completed",
            ),
          ),
        ),
      startProvider: Deferred.succeed(providerStarted, undefined),
      saveFiles: Deferred.succeed(filesSaved, undefined).pipe(
        Effect.andThen(
          until(
            (event) =>
              event.type === "run.updated" &&
              event.threadId === mainId &&
              event.payload.checkpointId !== null,
          ),
        ),
      ),
      switchLanesOn: settings.updateSettings({ lanesEnabled: true }),
      takeContext: (threadId: ThreadId) => contexts.get(threadId)?.(),
      main: projections.getThreadProjection(mainId),
      lane: (text: string) => laneThreadIdFor(MessageId.make(`message:${text}`)),
    };
  }).pipe(Effect.provide(services));
});

const takeAll = (take: () => string | undefined) => {
  const parts: Array<string> = [];
  for (let part = take(); part !== undefined; part = take()) parts.push(part);
  return parts;
};

const named = (events: ReadonlyArray<Record<string, unknown>>, laneThreadId: ThreadId) =>
  events.filter((event) => event.laneThreadId === laneThreadId).map((event) => event.event);

it.effect("a lane's answer is copied ahead of other chats' queued snapshots", () =>
  Effect.gen(function* () {
    const test = yield* setup(true);
    const lane = test.lane("first");
    yield* test.send("first");
    yield* test.turnRunning(lane);

    const snapshot = (threadId: string, id: number) => ({
      type: "message.updated" as const,
      message: { id: `${threadId}:${id}`, threadId },
    });
    const backlog = yield* Queue.unbounded<ReturnType<typeof snapshot>>();
    const mainQueued = yield* Deferred.make<void>();
    let stored = 0;
    let mainStored = false;
    let copied = false;
    yield* Queue.offerAll(
      backlog,
      Array.from({ length: 200 }, (_, id) => snapshot("busy", id)),
    );
    yield* test.eventSink
      .consumeProviderEvents(
        Stream.fromQueue(backlog),
        () =>
          Effect.gen(function* () {
            if (stored === 0) yield* Deferred.await(mainQueued);
            stored++;
            if (!copied && stored < 20_000)
              yield* Queue.offer(backlog, snapshot("busy", 200 + stored));
          }),
        Effect.succeed(false),
        Effect.succeed(true),
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* test.eventSink
      .consumeProviderEvents(
        Stream.make(snapshot(mainId, 0)).pipe(Stream.concat(Stream.never)),
        () =>
          Effect.sync(() => {
            mainStored = true;
          }),
        Effect.succeed(false),
        Effect.succeed(true),
        { threadId: mainId, delegated: true },
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* TestClock.adjust(0);
    yield* Deferred.succeed(mainQueued, undefined);
    assert.isFalse(mainStored);

    yield* test.release("first");
    yield* test.until(
      (event) =>
        event.type === "turn-item.updated" &&
        event.threadId === mainId &&
        event.payload.type === "assistant_message" &&
        event.payload.lane?.threadId === lane,
    );
    copied = true;
    assert.isTrue(mainStored);
    assert.isBelow(stored, 20_000);
  }),
);

it.effect("two lanes answer a busy agent and collapse into its running turn", () =>
  Effect.gen(function* () {
    const test = yield* setup(true);
    const longAnswer = `The codeword is heron. ${"x".repeat(20_000)} end of the answer`;
    test.replies.set("second", longAnswer);
    const first = test.lane("first");
    const second = test.lane("second");

    yield* test.send("first");
    yield* test.send("second", { deliveryIntent: "auto" });
    yield* test.turnRunning(first);
    yield* test.turnRunning(second);
    const busy = yield* test.main;
    assert.deepEqual(
      busy.runs.map((run) => run.status),
      ["running"],
    );
    assert.isUndefined(test.takeContext(mainId));

    yield* test.release("second");
    yield* test.laneWas("second", "collapsed");
    yield* test.release("first");
    yield* test.laneWas("first", "collapsed");
    const queued = yield* test.events;
    assert.equal(queued.filter((event) => event.event === "collapse_queued").length, 2);
    const parts = takeAll(() => test.takeContext(mainId));
    assert.isTrue(parts.every((part) => part.length <= 9_000));
    const merged = parts.map((part) => part.replace(/^\[Merged lane .*\]\n/, "")).join("");
    assert.include(merged, longAnswer);
    assert.include(merged, "Answer to first");
    assert.include(merged, "User: second");
    yield* test.laneWas("first", "delivered");
    yield* test.laneWas("second", "delivered");
    assert.isUndefined(test.takeContext(mainId));

    const after = yield* test.main;
    assert.deepEqual(
      after.runs.map((run) => run.status),
      ["running"],
    );
    assert.deepEqual(
      after.turnItems
        .filter((item) => item.lane !== undefined)
        .toSorted((left, right) => left.ordinal - right.ordinal)
        .map((item) => [
          item.type,
          item.lane?.threadId,
          item.type === "user_message" || item.type === "assistant_message" ? item.text : "",
        ]),
      [
        ["user_message", first, "first"],
        ["user_message", second, "second"],
        ["assistant_message", second, longAnswer],
        ["assistant_message", first, "Answer to first"],
      ],
    );
    const shell = yield* test.projections.getThreadShell(first);
    assert.equal(shell?.lineage.parentThreadId, mainId);
    assert.equal(shell?.lineage.lane?.status, "collapsed");

    const events = yield* test.events;
    for (const lane of [first, second]) {
      assert.deepEqual(named(events, lane).toSorted(), [
        "collapse_delivered",
        "collapse_queued",
        "finished",
        "first_output",
        "first_step",
        "lane_run_started",
        "opened",
        "rerouted",
      ]);
    }
    for (const merge of events.filter((event) => event.event === "collapse_queued")) {
      assert.deepInclude(merge, {
        missingMessageCount: 0,
        uncopiedMessageCount: 0,
        copiesInOrder: true,
        inTimeOrder: true,
      });
      const delivered = events.find(
        (event) =>
          event.event === "collapse_delivered" && event.laneThreadId === merge.laneThreadId,
      );
      assert.equal(delivered?.characters, merge.characters);
    }
    assert.deepEqual(
      events
        .filter((event) => String(event.event).startsWith("turn_"))
        .map((event) => event.trigger),
      ["user"],
    );
    assert.isTrue(events.every((event) => event.v === 1 && typeof event.time === "string"));
    assert.notInclude(JSON.stringify(events), "heron");
  }).pipe(Effect.scoped),
);

it.effect.each([0, 1])(
  "a merge counts the %i messages it left out and never T3's note that a helper finished",
  (leftOut) =>
    Effect.gen(function* () {
      const test = yield* setup(true);
      const lane = test.lane("first");
      yield* test.send("first");
      yield* test.turnRunning(lane);
      const parentRun = (yield* test.projections.getThreadProjection(lane)).runs[0]!;
      yield* test.orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate"),
        parentThreadId: lane,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "second",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* test.release("first");
      yield* test.until(
        (event) =>
          event.type === "run.updated" &&
          event.threadId === lane &&
          event.payload.status === "completed",
      );
      if (leftOut === 1) {
        const sent = (yield* test.projections.getThreadProjection(lane)).messages.find(
          (message) => message.id === parentRun.userMessageId,
        )!;
        yield* test.eventSink.write({
          events: [
            {
              id: EventId.make("never-shown"),
              type: "message.updated",
              threadId: lane,
              runId: parentRun.id,
              occurredAt: yield* DateTime.now,
              payload: { ...sent, id: MessageId.make("message:never-shown"), text: "never shown" },
            },
          ],
        });
      }
      yield* test.release("second");
      yield* test.until(
        (event) =>
          event.type === "run.updated" &&
          event.threadId === lane &&
          event.payload.delegatedCompletion?.delivery != null,
      );
      const delivery = (yield* test.projections.getThreadProjection(lane)).runs[0]!
        .delegatedCompletion!.delivery!;
      yield* test.send("wake", {
        threadId: lane,
        messageId: delivery.messageId,
        createdBy: "agent",
        creationSource: "server",
        delegatedCompletion: {
          parentRunId: parentRun.id,
          generation: delivery.generation,
          taskIds: delivery.taskIds,
        },
      });
      yield* test.laneWas("first", "collapsed");

      const { messages, runs } = yield* test.projections.getThreadProjection(lane);
      assert.equal(runs.at(-1)!.userMessageId, delivery.messageId);
      assert.isDefined(
        messages.find((message) => message.id === delivery.messageId)?.delegatedCompletion,
      );
      const merge = (yield* test.events).find((event) => event.event === "collapse_queued");
      assert.deepInclude(merge, { throughRunOrdinal: 2, missingMessageCount: leftOut });
    }).pipe(Effect.scoped),
);

it.effect.each([
  [11, true],
  [9, false],
] as const)(
  "a message sent before a command started and read at minute %i is in time order: %s",
  ([readMinute, inTimeOrder]) =>
    Effect.gen(function* () {
      const test = yield* setup(true);
      const lane = test.lane("first");
      yield* test.send("first");
      yield* test.turnRunning(lane);
      const run = (yield* test.projections.getThreadProjection(lane)).runs[0]!;
      const now = yield* DateTime.now;
      const at = (minutes: number) => DateTime.add(now, { minutes });
      const shared = {
        threadId: lane,
        runId: run.id,
        nodeId: run.rootNodeId,
        providerThreadId: run.providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        status: "completed",
        title: null,
      } as const;
      const items: ReadonlyArray<OrchestrationV2TurnItem> = [
        {
          ...shared,
          id: TurnItemId.make("command"),
          ordinal: 1_000,
          startedAt: at(10),
          completedAt: at(11),
          updatedAt: at(11),
          type: "command_execution",
          input: "pwd",
        },
        {
          ...shared,
          id: TurnItemId.make("steered"),
          ordinal: 1_001,
          startedAt: at(8),
          completedAt: at(readMinute),
          updatedAt: at(readMinute),
          type: "user_message",
          messageId: MessageId.make("message:steered"),
          inputIntent: "steer",
          text: "steered",
          attachments: [],
          createdBy: "agent",
          creationSource: "mcp",
        },
      ];
      yield* test.eventSink.write({
        events: items.map((payload) => ({
          id: EventId.make(payload.id),
          type: "turn-item.updated" as const,
          threadId: lane,
          runId: run.id,
          occurredAt: now,
          payload,
        })),
      });
      yield* TestClock.adjust("20 minutes");
      yield* test.release("first");
      yield* test.laneWas("first", "collapsed");
      const merge = (yield* test.events).find((event) => event.event === "collapse_queued");
      assert.deepInclude(merge, { inTimeOrder });
    }).pipe(Effect.scoped),
);

it.effect.each([
  [8, 11, true],
  [11, 12, false],
] as const)(
  "a message sent at minute %i, above an answer of minute 10 and read at minute %i, is merged in time order: %s",
  ([sentMinute, readMinute, inOrder]) =>
    Effect.gen(function* () {
      const test = yield* setup(true);
      const lane = test.lane("first");
      yield* test.send("first");
      yield* test.turnRunning(lane);
      const run = (yield* test.projections.getThreadProjection(lane)).runs[0]!;
      const now = yield* DateTime.now;
      const at = (minutes: number) => DateTime.add(now, { minutes });
      const shared = {
        threadId: lane,
        runId: run.id,
        nodeId: run.rootNodeId,
        providerThreadId: run.providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        status: "completed",
        title: null,
      } as const;
      const steered = (completedMinute: number): OrchestrationV2TurnItem => ({
        ...shared,
        id: TurnItemId.make("steered"),
        ordinal: 1_000,
        startedAt: at(sentMinute),
        completedAt: at(completedMinute),
        updatedAt: at(completedMinute),
        type: "user_message",
        messageId: MessageId.make("message:steered"),
        inputIntent: "steer",
        text: "steered",
        attachments: [],
        createdBy: "agent",
        creationSource: "mcp",
      });
      const answer: OrchestrationV2TurnItem = {
        ...shared,
        id: TurnItemId.make("answer"),
        ordinal: 1_001,
        startedAt: at(10),
        completedAt: at(10),
        updatedAt: at(10),
        type: "assistant_message",
        messageId: MessageId.make("message:answer"),
        text: "answer",
        streaming: false,
      };
      for (const [index, payload] of [steered(sentMinute), answer, steered(readMinute)].entries()) {
        yield* test.eventSink.write({
          events: [
            {
              id: EventId.make(`item-${index}`),
              type: "turn-item.updated",
              threadId: lane,
              runId: run.id,
              occurredAt: now,
              payload,
            },
          ],
        });
      }
      yield* TestClock.adjust("20 minutes");
      yield* test.release("first");
      yield* test.laneWas("first", "collapsed");
      const merge = (yield* test.events).find((event) => event.event === "collapse_queued");
      assert.deepInclude(merge, { inTimeOrder: inOrder, copiesInOrder: true });
    }).pipe(Effect.scoped),
);

it.effect.each([
  [8, 9, true],
  [11, 9, false],
] as const)(
  "an update stored at minute 10, under a command of minute %i and above its tool call of minute %i, is merged in time order: %s",
  ([commandMinute, callMinute, inTimeOrder]) =>
    Effect.gen(function* () {
      const test = yield* setup(true);
      const lane = test.lane("first");
      yield* test.send("first");
      yield* test.turnRunning(lane);
      const run = (yield* test.projections.getThreadProjection(lane)).runs[0]!;
      const now = yield* DateTime.now;
      const at = (minutes: number) => DateTime.add(now, { minutes });
      const shared = (id: string, ordinal: number, minute: number) =>
        ({
          id: TurnItemId.make(id),
          ordinal,
          threadId: lane,
          runId: run.id,
          nodeId: run.rootNodeId,
          providerThreadId: run.providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          status: "completed",
          title: null,
          startedAt: at(minute),
          completedAt: at(minute),
          updatedAt: at(minute),
        }) as const;
      const items: ReadonlyArray<OrchestrationV2TurnItem> = [
        { ...shared("command", 1_000, commandMinute), type: "command_execution", input: "pwd" },
        {
          ...shared("update", 1_001, 10),
          type: "assistant_message",
          messageId: MessageId.make("message:update"),
          text: "update",
          streaming: false,
        },
        {
          ...shared("call", 1_002, callMinute),
          type: "dynamic_tool",
          toolName: "t3_thread_send",
          input: {},
        },
      ];
      yield* test.eventSink.write({
        events: items.map((payload) => ({
          id: EventId.make(payload.id),
          type: "turn-item.updated" as const,
          threadId: lane,
          runId: run.id,
          occurredAt: now,
          payload,
        })),
      });
      yield* TestClock.adjust("20 minutes");
      yield* test.release("first");
      yield* test.laneWas("first", "collapsed");
      const merge = (yield* test.events).find((event) => event.event === "collapse_queued");
      assert.deepInclude(merge, { inTimeOrder });
    }).pipe(Effect.scoped),
);

it.effect("a main chat's step stored late still says when its tool call ended", () =>
  Effect.gen(function* () {
    const test = yield* setup(true);
    yield* test.send("first");
    yield* test.release("first");
    yield* test.laneWas("first", "collapsed");
    const run = (yield* test.main).runs[0]!;
    const endedAt = yield* DateTime.now;
    yield* TestClock.adjust("6 minutes");
    yield* test.eventSink.write({
      events: [
        {
          id: EventId.make("late-step"),
          type: "turn-item.updated",
          threadId: mainId,
          runId: run.id,
          occurredAt: yield* DateTime.now,
          payload: {
            id: TurnItemId.make("late-step"),
            threadId: mainId,
            runId: run.id,
            nodeId: run.rootNodeId,
            providerThreadId: run.providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1_000,
            status: "completed",
            title: null,
            startedAt: endedAt,
            completedAt: endedAt,
            updatedAt: endedAt,
            type: "command_execution",
            input: "pwd",
          } satisfies OrchestrationV2TurnItem,
        },
      ],
    });
    yield* test.send("second");
    yield* test.release("second");
    yield* test.laneWas("second", "collapsed");
    const step = (yield* test.events).find((event) => event.event === "main_step");
    assert.deepInclude(step, { mainThreadId: mainId, endedAt: DateTime.formatIso(endedAt) });
    assert.isTrue(String(step?.time) > DateTime.formatIso(endedAt));
  }).pipe(Effect.scoped),
);

it.effect("a lane that compacts before its first step says so and for how long", () =>
  Effect.gen(function* () {
    const test = yield* setup(true);
    yield* test.send("first");
    const lane = test.lane("first");
    yield* test.turnRunning(lane);
    const startedAt = yield* DateTime.now;
    yield* test.compact(lane, "running", startedAt);
    yield* TestClock.adjust("80 seconds");
    yield* test.compact(lane, "completed", startedAt);
    yield* test.idle;
    const events = (yield* test.events).filter((event) => event.laneThreadId === lane);
    assert.deepInclude(
      events.find((event) => event.event === "compaction_started"),
      { mainThreadId: mainId, afterFirstStep: false },
    );
    assert.deepInclude(
      events.find((event) => event.event === "compacted"),
      {
        mainThreadId: mainId,
        status: "completed",
        durationMs: 80_000,
        beforeTokens: 351_232,
        afterTokens: 42_048,
        afterFirstStep: false,
      },
    );
    assert.notInclude(named(events, lane), "first_step");
  }).pipe(Effect.scoped),
);

it.effect("a lane that ends after the agent waits for its next message and starts no turn", () =>
  Effect.gen(function* () {
    const test = yield* setup(true);
    yield* test.send("first");
    yield* test.release("build");
    yield* test.until(
      (event) =>
        event.type === "run.updated" &&
        event.threadId === mainId &&
        event.payload.status === "completed",
    );
    yield* test.release("first");
    yield* test.laneWas("first", "collapsed");
    yield* test.events;
    assert.equal((yield* test.main).runs.length, 1);

    yield* test.send("next");
    yield* test.laneWas("first", "delivered");
    const turn = (yield* Ref.get(test.captured)).findLast((entry) => entry.threadId === mainId);
    assert.include(turn?.text, "Answer to first");
    assert.isTrue(turn?.text.endsWith("next"));
  }).pipe(Effect.scoped),
);

it.effect("a lane cannot message its main chat, but may message any other", () =>
  Effect.gen(function* () {
    const test = yield* setup(true);
    const other = ThreadId.make("thread:lanes-other");
    yield* test.orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-other"),
      threadId: other,
      projectId: ProjectId.make("project:lanes"),
      title: "Other",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      ...origin,
    });
    yield* test.send("first");
    const lane = test.lane("first");
    yield* test.turnRunning(lane);
    const running = (yield* test.main).runs[0]!;
    const fromLane = { createdBy: "agent", creationSource: "mcp", senderThreadId: lane } as const;

    for (const [text, options] of [
      ["plain", { deliveryIntent: "auto" }],
      ["steer", { dispatchMode: { type: "steer_active", targetRunId: running.id } }],
      ["restart", { dispatchMode: { type: "restart_active", targetRunId: running.id } }],
    ] as const) {
      const error = yield* test.send(text, { ...options, ...fromLane }).pipe(Effect.flip);
      assert.deepInclude(error, { _tag: "OrchestratorDispatchError", cause: LANE_REFUSAL });
    }
    const main = yield* test.main;
    assert.deepEqual(
      main.runs.map((run) => run.status),
      ["running"],
    );
    assert.deepEqual(
      main.messages.filter((message) => message.role === "user").map((message) => message.text),
      ["build", "first"],
    );

    yield* test.send("launch", {
      ...fromLane,
      threadId: other,
      dispatchMode: { type: "start_immediately" },
    });
    yield* test.idle;
    assert.deepEqual(
      (yield* test.events)
        .filter((event) => event.event === "message_to_main")
        .map((event) => [event.refused, event.laneThreadId, event.mainThreadId]),
      Array.from({ length: 3 }, () => [true, lane, mainId]),
    );
  }).pipe(Effect.scoped),
);

const LEFT = "Launched the session.\n\nLeft for the main chat: rename `x` in a.ts";

it.effect("a busy agent takes up what a lane left for it, and no turn starts for it", () =>
  Effect.gen(function* () {
    const test = yield* setup(true);
    test.replies.set("first", LEFT);
    yield* test.send("first");
    yield* test.release("first");
    yield* test.laneWas("first", "collapsed");
    const merged = takeAll(() => test.takeContext(mainId)).join("");
    assert.include(merged, "rename `x` in a.ts");
    assert.include(merged, "Take it up after your current step");
    yield* test.endTurn("build");
    yield* test.idle;
    assert.equal((yield* test.main).runs.length, 1);
  }).pipe(Effect.scoped),
);

it.effect.each(["before", "after"] as const)(
  "work a lane left starts one turn when the lane ends %s the agent",
  (laneEnds) =>
    Effect.gen(function* () {
      const test = yield* setup(true);
      test.replies.set("first", LEFT);
      yield* test.send("first");
      yield* test.turnRunning(test.lane("first"));
      if (laneEnds === "after") yield* test.endTurn("build");
      yield* test.release("first");
      if (laneEnds === "before") {
        yield* test.laneWas("first", "collapsed");
        yield* test.endTurn("build");
      }
      yield* test.laneWas("first", "delivered");
      yield* test.until(
        (event) =>
          event.type === "run.updated" &&
          event.threadId === mainId &&
          event.payload.ordinal === 2 &&
          event.payload.status === "completed",
      );
      yield* test.idle;
      const turns = (yield* Ref.get(test.captured)).filter((turn) => turn.threadId === mainId);
      assert.equal(turns.length, 2);
      assert.include(turns[1]?.text, "rename `x` in a.ts");
      assert.equal((yield* test.main).runs.length, 2);
      assert.deepEqual(
        (yield* test.events)
          .filter((event) => event.event === "turn_started")
          .map((event) => event.trigger),
        ["user", "lane_left"],
      );
    }).pipe(Effect.scoped),
);

it.effect("work a lane left waits when the user stopped the agent", () =>
  Effect.gen(function* () {
    const test = yield* setup(true);
    test.replies.set("first", LEFT);
    yield* test.send("first");
    yield* test.turnRunning(test.lane("first"));
    yield* test.orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-main"),
      threadId: mainId,
    });
    yield* test.until(
      (event) =>
        event.type === "run.updated" &&
        event.threadId === mainId &&
        event.payload.status === "interrupted",
    );
    yield* test.release("first");
    yield* test.laneWas("first", "collapsed");
    yield* test.events;
    assert.equal((yield* test.main).runs.length, 1);
    yield* test.send("next");
    yield* test.laneWas("first", "delivered");
    const turn = (yield* Ref.get(test.captured)).findLast((entry) => entry.threadId === mainId);
    assert.include(turn?.text, "Take it up after your current step");
  }).pipe(Effect.scoped),
);

it.effect("a lane that says nothing is left starts no turn", () =>
  Effect.gen(function* () {
    const test = yield* setup(true);
    test.replies.set("first", "Done.\n\n**Left for the main chat:** nothing.");
    yield* test.send("first");
    yield* test.turnRunning(test.lane("first"));
    yield* test.endTurn("build");
    yield* test.release("first");
    yield* test.laneWas("first", "collapsed");
    yield* test.events;
    assert.equal((yield* test.main).runs.length, 1);
  }).pipe(Effect.scoped),
);

it.effect("a turn the provider started itself leaves a lane waiting for the next prompt", () =>
  Effect.gen(function* () {
    const test = yield* setup(true);
    const lane = test.lane("first");
    yield* test.send("first");
    yield* test.turnRunning(lane);
    yield* test.endTurn("build");
    yield* test.release("first");
    yield* test.laneWas("first", "collapsed");

    const mainTurnEnded = (ordinal: number) =>
      test.until(
        (event) =>
          event.type === "run.updated" &&
          event.threadId === mainId &&
          event.payload.ordinal === ordinal &&
          event.payload.status === "completed",
      );
    const delivered = Effect.map(test.events, (events) =>
      events.filter((event) => event.event === "collapse_delivered"),
    );
    yield* test.send("woke", { createdBy: "agent", creationSource: "provider" });
    yield* mainTurnEnded(2);
    assert.lengthOf(yield* delivered, 0);

    yield* test.send("next");
    yield* mainTurnEnded(3);
    yield* test.laneWas("first", "delivered");
    const turns = (yield* Ref.get(test.captured)).filter((turn) => turn.threadId === mainId);
    assert.deepEqual(
      turns.map((turn) => turn.text.includes("Answer to first")),
      [false, false, true],
    );
    assert.deepEqual(
      (yield* delivered).map((event) => [event.laneThreadId, event.route]),
      [[lane, "turn_start"]],
    );
  }).pipe(Effect.scoped),
);

const routine = {
  scheduledTaskId: ScheduledTaskId.make("nightly"),
  freshContext: true,
  createdBy: "agent",
  creationSource: "server",
} as const;

const mainRunIs = (
  test: Effect.Success<ReturnType<typeof setup>>,
  ordinal: number,
  status: "running" | "completed",
) =>
  test.until(
    (event) =>
      event.type === "run.updated" &&
      event.threadId === mainId &&
      event.payload.ordinal === ordinal &&
      event.payload.status === status,
  );

const mainTurns = (test: Effect.Success<ReturnType<typeof setup>>) =>
  Effect.map(Ref.get(test.captured), (turns) => turns.filter((turn) => turn.threadId === mainId));

const outcomes = (test: Effect.Success<ReturnType<typeof setup>>) =>
  Effect.map(test.events, (events) =>
    events.flatMap((event) =>
      event.event === "collapse_delivered" ||
      event.event === "collapse_kept" ||
      event.event === "collapse_dropped"
        ? [[event.event, event.laneThreadId, event.route]]
        : [],
    ),
  );

it.effect("a merge that waits when a routine starts reaches the main agent's next own turn", () =>
  Effect.gen(function* () {
    const test = yield* setup(true);
    const lane = test.lane("first");
    yield* test.send("first");
    yield* test.turnRunning(lane);
    yield* test.endTurn("build");
    yield* test.release("first");
    yield* test.laneWas("first", "collapsed");

    yield* test.send("second", routine);
    yield* mainRunIs(test, 2, "running");
    yield* test.until(
      (event) =>
        event.type === "provider-turn.updated" &&
        event.threadId === mainId &&
        event.payload.ordinal === 2 &&
        event.payload.status === "running",
    );
    assert.isUndefined(test.takeContext(mainId));
    yield* test.release("second");
    yield* mainRunIs(test, 2, "completed");
    yield* test.send("next");
    yield* mainRunIs(test, 3, "completed");
    yield* test.laneWas("first", "delivered");

    const turns = yield* mainTurns(test);
    assert.deepEqual(
      turns.map((turn) => turn.text.includes("Answer to first")),
      [false, false, true],
    );
    assert.equal(turns[2]?.providerThreadId, turns[0]?.providerThreadId);
    assert.deepEqual(yield* outcomes(test), [
      ["collapse_kept", lane, undefined],
      ["collapse_delivered", lane, "turn_start"],
    ]);
  }).pipe(Effect.scoped),
);

it.effect("a merge that waits at a /clear is dropped and says so", () =>
  Effect.gen(function* () {
    const test = yield* setup(true);
    yield* test.send("first");
    yield* test.turnRunning(test.lane("first"));
    yield* test.endTurn("build");
    yield* test.release("first");
    yield* test.laneWas("first", "collapsed");

    yield* test.send("start over", { freshContext: true });
    yield* mainRunIs(test, 2, "completed");
    yield* test.laneWas("first", "delivered");
    yield* test.send("next");
    yield* mainRunIs(test, 3, "completed");

    assert.isFalse((yield* mainTurns(test)).some((turn) => turn.text.includes("Answer to first")));
    assert.deepEqual(yield* outcomes(test), [["collapse_dropped", test.lane("first"), undefined]]);
  }).pipe(Effect.scoped),
);

it.effect("a routine takes the lane opened out of its own turn and leaves an older one", () =>
  Effect.gen(function* () {
    const test = yield* setup(true);
    const older = test.lane("first");
    const own = test.lane("quick");
    yield* test.send("second", routine);
    yield* test.send("first");
    yield* test.turnRunning(older);
    yield* test.endTurn("build");
    yield* mainRunIs(test, 2, "running");
    yield* test.release("first");
    yield* test.laneWas("first", "collapsed");
    yield* test.send("quick");
    yield* test.laneWas("quick", "collapsed");

    const taken = takeAll(() => test.takeContext(mainId)).join("");
    assert.include(taken, "Answer to quick");
    assert.notInclude(taken, "Answer to first");
    yield* test.laneWas("quick", "delivered");
    yield* test.release("second");
    yield* mainRunIs(test, 2, "completed");
    yield* test.send("next");
    yield* test.laneWas("first", "delivered");
    assert.include((yield* mainTurns(test)).at(-1)?.text, "Answer to first");
    assert.deepEqual(yield* outcomes(test), [
      ["collapse_kept", older, undefined],
      ["collapse_delivered", own, "tool_step"],
      ["collapse_delivered", older, "turn_start"],
    ]);
  }).pipe(Effect.scoped),
);

it.effect("work left by a lane that a routine passed by wakes the main agent's own session", () =>
  Effect.gen(function* () {
    const test = yield* setup(true);
    test.replies.set("first", LEFT);
    yield* test.send("first");
    yield* test.turnRunning(test.lane("first"));
    yield* test.endTurn("build");
    yield* test.send("second", routine);
    yield* mainRunIs(test, 2, "running");
    yield* test.release("first");
    yield* test.laneWas("first", "collapsed");
    yield* test.release("second");
    yield* mainRunIs(test, 3, "completed");

    const turns = yield* mainTurns(test);
    assert.include(turns[2]?.text, "rename `x` in a.ts");
    assert.equal(turns[2]?.providerThreadId, turns[0]?.providerThreadId);
    assert.notEqual(turns[1]?.providerThreadId, turns[0]?.providerThreadId);
    yield* test.idle;
    assert.equal((yield* test.main).runs.length, 3);
  }).pipe(Effect.scoped),
);

const closes = (process: { readonly closed: Deferred.Deferred<void> } | undefined) =>
  process === undefined
    ? Effect.succeed(false)
    : Deferred.await(process.closed).pipe(
        Effect.as(true),
        Effect.timeoutOrElse({ duration: "20 seconds", orElse: () => Effect.succeed(false) }),
        TestClock.withLive,
      );

it.effect(
  "a finished lane closes its process unless work still runs in it, and resumes later",
  () =>
    Effect.gen(function* () {
      const test = yield* setup(true, { processPerThread: true });
      const first = test.lane("first");
      const second = test.lane("second");
      yield* test.send("first");
      yield* test.send("second");
      yield* test.turnRunning(first);
      yield* test.turnRunning(second);

      yield* test.release("first");
      yield* test.laneWas("first", "collapsed");
      assert.isFalse(yield* Deferred.isDone(test.processes(first)[0]!.closed));
      yield* TestClock.adjust("61 seconds");
      assert.isTrue(yield* closes(test.processes(first)[0]), "a minute after its last turn");

      test.working.add(second);
      yield* test.release("second");
      yield* test.laneWas("second", "collapsed");
      takeAll(() => test.takeContext(mainId));
      yield* test.laneWas("second", "delivered");
      yield* test.events;
      assert.isFalse(yield* Deferred.isDone(test.processes(second)[0]!.closed));
      test.working.delete(second);
      yield* TestClock.adjust("61 seconds");
      assert.isTrue(yield* closes(test.processes(second)[0]), "once its work ended");

      const sendToFirst = (text: string) =>
        test.send(text, { threadId: first, dispatchMode: { type: "start_immediately" } });
      yield* sendToFirst("again");
      yield* test.until(
        (event) =>
          event.type === "run.updated" &&
          event.threadId === first &&
          event.payload.ordinal === 2 &&
          event.payload.status === "completed",
      );
      assert.equal(test.processes(first).length, 2);
      assert.include(test.resumed, first);
      const turns = (yield* Ref.get(test.captured)).filter((turn) => turn.threadId === first);
      assert.deepEqual(
        turns.map((turn) => turn.providerThreadId),
        [turns[0]?.providerThreadId, turns[0]?.providerThreadId],
      );
      yield* test.idle;
      takeAll(() => test.takeContext(mainId));
      yield* test.events;
      assert.isTrue(yield* closes(test.processes(first)[1]), "once its answer is merged");
      assert.isFalse(yield* Deferred.isDone(test.processes(mainId)[0]!.closed));
    }).pipe(Effect.scoped),
);

const mainTexts = (main: Effect.Success<Effect.Success<ReturnType<typeof setup>>["main"]>) =>
  main.turnItems
    .toSorted((left, right) => left.ordinal - right.ordinal)
    .flatMap((item) =>
      item.type === "user_message" || item.type === "assistant_message" ? [item.text] : [],
    );

it.effect("messages open lanes while the files of the last turn are still being saved", () =>
  Effect.gen(function* () {
    const test = yield* setup(true, { holdFileSave: true });
    yield* test.endTurn("build");
    yield* TestClock.adjust("2 seconds");
    yield* test.send("first");
    yield* test.send("second");
    for (const text of ["first", "second"]) yield* test.turnRunning(test.lane(text));
    const saving = yield* test.main;
    assert.deepEqual(
      saving.runs.map((run) => [run.status, run.checkpointId]),
      [["completed", null]],
    );
    const lane = (yield* Ref.get(test.captured)).find(
      (turn) => turn.threadId === test.lane("first"),
    );
    assert.include(lane?.text, "Answer to build");

    yield* test.release("first");
    yield* test.laneWas("first", "collapsed");
    yield* test.release("second");
    yield* test.laneWas("second", "collapsed");
    yield* test.saveFiles;
    yield* test.send("next");
    yield* test.until(
      (event) =>
        event.type === "run.updated" &&
        event.threadId === mainId &&
        event.payload.ordinal === 2 &&
        event.payload.checkpointId !== null,
    );
    yield* test.idle;
    const after = yield* test.main;
    assert.deepEqual(mainTexts(after), [
      "build",
      "Answer to build",
      "first",
      "second",
      "Answer to first",
      "Answer to second",
      "next",
      "Answer to next",
    ]);
    const rerouted = (yield* test.events).filter((event) => event.event === "rerouted");
    assert.deepEqual(
      rerouted.map((event) => event.savingFiles),
      [true, true],
    );

    const [built, next] = after.runs;
    const checkpointOf = (id: typeof built) =>
      after.checkpoints.find((checkpoint) => checkpoint.id === id?.checkpointId)!;
    assert.notEqual(built?.checkpointId, next?.checkpointId);
    assert.isTrue(after.checkpoints.every((checkpoint) => checkpoint.status === "ready"));
    const { id: checkpointId, scopeId } = checkpointOf(built);
    yield* test.orchestrator.dispatch({
      type: "checkpoint.rollback",
      commandId: CommandId.make("restore-build"),
      threadId: mainId,
      scopeId,
      checkpointId,
      restoreFiles: false,
    });
    yield* test.until(
      (event) =>
        event.type === "run.updated" &&
        event.threadId === mainId &&
        event.payload.status === "rolled_back",
    );
    const restored = yield* test.main;
    assert.deepEqual(
      restored.runs.map((run) => run.status),
      ["completed", "rolled_back"],
    );
    const kept = restored.turnItems.filter((item) => item.runId === built?.id);
    assert.sameMembers(
      kept.flatMap((item) => (item.lane === undefined || !("text" in item) ? [] : [item.text])),
      ["first", "second", "Answer to first", "Answer to second"],
    );
  }).pipe(Effect.scoped),
);

it.effect("a short file save starts the main chat, and the message behind it opens a lane", () =>
  Effect.gen(function* () {
    const test = yield* setup(true, { holdFileSave: true });
    yield* test.endTurn("build");
    const first = yield* Effect.forkChild(test.send("first"), { startImmediately: true });
    const second = yield* Effect.forkChild(test.send("second"), { startImmediately: true });
    yield* test.saveFiles;
    yield* Fiber.join(first);
    yield* Fiber.join(second);
    yield* test.turnRunning(test.lane("second"));
    assert.isNull(yield* test.projections.findThread(test.lane("first")));
    const main = yield* test.main;
    assert.equal(main.runs[1]?.userMessageId, "message:first");
    assert.notInclude(
      main.runs.map((run) => run.status),
      "queued",
    );
    assert.deepEqual(mainTexts(main), ["build", "Answer to build", "first", "second"]);
  }).pipe(Effect.scoped),
);

it.effect("a message between a turn and the queued one behind it opens a lane", () =>
  Effect.gen(function* () {
    const test = yield* setup(true, { holdFileSave: true });
    yield* test.send("second", { creationSource: "server" });
    yield* test.endTurn("build");
    const first = yield* Effect.forkChild(test.send("first"), { startImmediately: true });
    yield* test.saveFiles;
    yield* Fiber.join(first);
    yield* test.turnRunning(test.lane("first"));
    const main = yield* test.main;
    assert.deepEqual(
      main.runs.map((run) => run.userMessageId),
      ["message:build", "message:second"],
    );
  }).pipe(Effect.scoped),
);

it.effect("a turn that follows a stop is busy before its provider has started", () =>
  Effect.gen(function* () {
    const test = yield* setup(true);
    yield* test.orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-main"),
      threadId: mainId,
    });
    yield* test.until(
      (event) =>
        event.type === "run.updated" &&
        event.threadId === mainId &&
        event.payload.status === "interrupted",
    );
    yield* test.send("slow start");
    yield* test.until(
      (event) =>
        event.type === "run.updated" &&
        event.threadId === mainId &&
        event.payload.ordinal === 2 &&
        event.payload.status === "running",
    );
    const starting = yield* test.main;
    const attemptId = starting.runs[1]?.activeAttemptId;
    assert.isFalse(starting.providerTurns.some((turn) => turn.runAttemptId === attemptId));

    yield* test.send("first", { createdBy: "agent", creationSource: "mcp" });
    yield* test.turnRunning(test.lane("first"));
    assert.deepEqual(
      (yield* test.main).runs.map((run) => run.status),
      ["interrupted", "running"],
    );
    yield* test.startProvider;
  }).pipe(Effect.scoped),
);

it.effect("with lanes off a message waits in the queue as before", () =>
  Effect.gen(function* () {
    const test = yield* setup(false);
    yield* test.send("first");
    assert.deepEqual(
      (yield* test.main).runs.map((run) => run.status),
      ["running", "queued"],
    );
    assert.isNull(yield* test.projections.findThread(test.lane("first")));
    const refused = yield* test.orchestrator
      .dispatch({
        type: "thread.fork",
        commandId: CommandId.make("lane-while-off"),
        sourceThreadId: mainId,
        targetThreadId: ThreadId.make("thread:lane-while-off"),
        sourcePoint: { type: "latest_stable" },
        sideChat: true,
        lane: true,
        ...origin,
      })
      .pipe(Effect.flip);
    assert.equal(refused._tag, "OrchestratorDispatchError");
    yield* test.release("build");
    yield* test.release("first");
    yield* test.until(
      (event) =>
        event.type === "run.updated" &&
        event.payload.ordinal === 2 &&
        event.payload.status === "completed",
    );
    assert.isUndefined(test.takeContext(mainId));
    const answer = { mainThreadId: mainId, delivery: "queued", answered: true };
    assert.deepInclude(
      (yield* test.events).find((event) => event.event === "lanes_off_answer"),
      answer,
    );
  }).pipe(Effect.scoped),
);

it.effect("an agent whose session opened with lanes off takes a lane at its next tool call", () =>
  Effect.gen(function* () {
    const test = yield* setup(false);
    const lane = test.lane("first");
    assert.isUndefined(test.takeContext(mainId));
    yield* test.switchLanesOn;

    yield* test.send("first");
    yield* test.turnRunning(lane);
    yield* test.release("first");
    yield* test.laneWas("first", "collapsed");

    const parts = takeAll(() => test.takeContext(mainId));
    assert.include(parts.join(""), "Answer to first");
    yield* test.laneWas("first", "delivered");
    assert.deepEqual(
      (yield* test.events)
        .filter((event) => event.event === "collapse_delivered")
        .map((event) => [event.laneThreadId, event.route]),
      [[lane, "tool_step"]],
    );
  }).pipe(Effect.scoped),
);

it.effect("with lanes on a slash command waits in the queue and its answer is reported", () =>
  Effect.gen(function* () {
    const test = yield* setup(true);
    yield* test.send("/status");
    assert.deepInclude(
      (yield* test.events).find((event) => event.event === "message_waiting"),
      { mainThreadId: mainId, messageId: "message:/status", delivery: "queued" },
    );
    yield* test.release("build");
    yield* test.until(
      (event) =>
        event.type === "run.updated" &&
        event.payload.ordinal === 2 &&
        event.payload.status === "completed",
    );
    yield* test.idle;
    assert.deepInclude(
      (yield* test.events).find((event) => event.event === "message_settled"),
      { mainThreadId: mainId, messageId: "message:/status", answered: true },
    );
  }).pipe(Effect.scoped),
);

it.effect("a stopped lane stays open and reports the failure until it is merged by hand", () =>
  Effect.gen(function* () {
    const test = yield* setup(true);
    yield* test.send("first");
    const lane = test.lane("first");
    yield* test.turnRunning(lane);
    yield* test.orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-lane"),
      threadId: lane,
    });
    yield* test.until(
      (event) =>
        event.type === "run.updated" &&
        event.threadId === lane &&
        event.payload.status === "interrupted",
    );
    yield* test.idle;
    assert.equal((yield* test.projections.getThread(lane)).lineage.lane?.status, "open");
    assert.isUndefined(takeAll(() => test.takeContext(mainId))[0]);
    yield* test.orchestrator.dispatch({
      type: "thread.merge_back",
      commandId: CommandId.make("merge-lane"),
      sourceThreadId: lane,
      targetThreadId: mainId,
      sourcePoint: { type: "latest_stable" },
      ...origin,
    });
    yield* test.laneWas("first", "collapsed");
    yield* test.events;
    assert.deepInclude(
      (yield* test.events).find((event) => event.event === "failed"),
      { stage: "run", reason: "interrupted", laneThreadId: lane, mainThreadId: mainId },
    );
  }).pipe(Effect.scoped),
);

const failure = (failureClass: OrchestrationV2ProviderFailure["class"]) => ({
  class: failureClass,
  message: "getaddrinfo ENOTFOUND api.example.invalid",
  code: null,
  retryable: null,
});

const failLane = Effect.fn("lanesTest.failLane")(function* (
  test: Effect.Success<ReturnType<typeof setup>>,
  failureClass: OrchestrationV2ProviderFailure["class"],
) {
  const lane = test.lane("first");
  yield* test.turnRunning(lane);
  test.failures.set(lane, failure(failureClass));
  yield* test.release("first");
  yield* test.until(
    (event) =>
      event.type === "run.updated" &&
      event.threadId === lane &&
      event.payload.status === "failed",
  );
  yield* test.idle;
});

const assertFailedLane = (text: string | undefined, failureClass: string) => {
  assert.include(text, "User: first");
  assert.include(text, `Why it failed: ${failureClass}: getaddrinfo ENOTFOUND`);
  assert.include(text, "Nobody else answers its last message, so that is yours");
  assert.notInclude(text, "do not reply to it");
};

it.effect.each(["provider_error", "transport_error"] as const)(
  "a busy agent gets the message of a lane that failed with a %s, and no turn starts for it",
  (failureClass) =>
    Effect.gen(function* () {
      const test = yield* setup(true);
      yield* test.send("first");
      yield* failLane(test, failureClass);
      assertFailedLane(takeAll(() => test.takeContext(mainId)).join(""), failureClass);
      yield* test.endTurn("build");
      yield* test.idle;
      assert.equal((yield* test.main).runs.length, 1);

      const lane = test.lane("first");
      test.failures.delete(lane);
      yield* test.send("go on", { threadId: lane });
      yield* test.until(
        (event) =>
          event.type === "thread.metadata-updated" &&
          event.threadId === lane &&
          event.payload.lineage.lane?.collapsedThroughRunOrdinal === 2,
      );
      yield* test.idle;
      const later = takeAll(() => test.takeContext(mainId)).join("");
      assert.include(later, "Answer to go on");
      assert.include(later, "Nothing in it is left for you");
      assert.notInclude(later, "User: first");
      assert.equal((yield* test.main).runs.length, 1);
    }).pipe(Effect.scoped),
);

it.effect("an idle agent is woken once for the message of a lane that failed", () =>
  Effect.gen(function* () {
    const test = yield* setup(true);
    yield* test.send("first");
    yield* test.turnRunning(test.lane("first"));
    yield* test.endTurn("build");
    yield* failLane(test, "provider_error");
    yield* test.laneWas("first", "delivered");
    yield* test.until(
      (event) =>
        event.type === "run.updated" &&
        event.threadId === mainId &&
        event.payload.ordinal === 2 &&
        event.payload.status === "completed",
    );
    yield* test.idle;
    const turns = (yield* Ref.get(test.captured)).filter((turn) => turn.threadId === mainId);
    assert.equal(turns.length, 2);
    assertFailedLane(turns[1]?.text, "provider_error");
    assert.equal((yield* test.main).runs.length, 2);
  }).pipe(Effect.scoped),
);

it.effect("a lane at a usage limit stays open and wakes nobody", () =>
  Effect.gen(function* () {
    const test = yield* setup(true);
    yield* test.send("first");
    yield* test.turnRunning(test.lane("first"));
    yield* test.endTurn("build");
    yield* failLane(test, "usage_limit");
    const events = yield* test.events;
    assert.deepInclude(
      events.find((event) => event.event === "failed"),
      { stage: "run", reason: "failed: usage_limit" },
    );
    assert.isUndefined(events.find((event) => event.event === "collapse_queued"));
    assert.equal(
      (yield* test.projections.getThread(test.lane("first"))).lineage.lane?.status,
      "open",
    );
    assert.equal((yield* test.main).runs.length, 1);
  }).pipe(Effect.scoped),
);

it.effect("the main chat holds an open lane's opening message alone until each merge", () =>
  Effect.gen(function* () {
    const test = yield* setup(true);
    const lane = test.lane("first");
    const inMainChat = test.main.pipe(
      Effect.map(({ turnItems }) =>
        turnItems
          .filter((item) => item.lane?.threadId === lane)
          .toSorted((left, right) => left.ordinal - right.ordinal)
          .flatMap((item) =>
            item.type === "user_message" || item.type === "assistant_message" ? [item.text] : [],
          ),
      ),
    );
    const runWas = (text: string, status: "running" | "completed" | "interrupted") =>
      test
        .until(
          (event) =>
            event.type === "run.updated" &&
            event.threadId === lane &&
            event.payload.userMessageId.endsWith(`message:${text}`) &&
            event.payload.status === status,
        )
        .pipe(Effect.andThen(test.idle));

    yield* test.send("first");
    yield* test.turnRunning(lane);
    yield* test.send("second", { threadId: lane });
    yield* test.release("first");
    yield* runWas("first", "completed");
    assert.deepEqual(yield* inMainChat, ["first"]);

    yield* test.release("second");
    yield* test.laneWas("first", "collapsed");
    const merged = ["first", "Answer to first", "second", "Answer to second"];
    assert.deepEqual(yield* inMainChat, merged);
    const mergedAt = (yield* test.projections.getThread(lane)).lineage.lane?.collapsedAt ?? null;
    assert.isString(mergedAt);

    yield* TestClock.adjust("10 minutes");
    yield* test.send("build", {
      threadId: lane,
      commandId: CommandId.make("send:follow-up"),
      messageId: MessageId.make("message:follow-up"),
    });
    yield* runWas("follow-up", "running");
    assert.deepEqual(yield* inMainChat, merged);
    assert.deepInclude((yield* test.projections.getThread(lane)).lineage.lane, {
      status: "open",
      collapsedAt: mergedAt,
    });
    yield* test.orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-lane"),
      threadId: lane,
    });
    yield* runWas("follow-up", "interrupted");
    assert.deepEqual(yield* inMainChat, merged);

    yield* TestClock.adjust("10 minutes");
    yield* test.send("go on", { threadId: lane });
    yield* runWas("go on", "completed");
    assert.deepEqual(yield* inMainChat, [...merged, "build", "go on", "Answer to go on"]);
    const merges = (yield* test.events).filter((event) => event.event === "collapse_queued");
    assert.isAtLeast(merges.length, 2);
    for (const merge of merges) {
      assert.deepInclude(merge, { uncopiedMessageCount: 0, copiesInOrder: true });
      assert.isBelow(Number(merge.slowestCopyMs), 10_000);
    }
  }).pipe(Effect.scoped),
);

const inMainChatOrder = (test: Effect.Success<ReturnType<typeof setup>>) =>
  test.main.pipe(
    Effect.map(({ visibleTurnItems, runs }) =>
      visibleTurnItems.flatMap(({ item }) =>
        item.type === "user_message" || item.type === "assistant_message"
          ? [
              {
                text: item.text,
                startedAt: DateTime.toEpochMillis(item.startedAt!),
                run: runs.find((run) => run.id === item.runId)?.ordinal,
              },
            ]
          : [],
      ),
    ),
  );

const mainSays = Effect.fn("lanesTest.mainSays")(function* (
  test: Effect.Success<ReturnType<typeof setup>>,
  text: string,
) {
  yield* test.idle;
  yield* TestClock.adjust("1 second");
  const run = (yield* test.main).runs.at(-1)!;
  const now = yield* DateTime.now;
  yield* test.eventSink.write({
    events: [
      {
        id: EventId.make(`says:${text}`),
        type: "turn-item.updated",
        threadId: mainId,
        runId: run.id,
        occurredAt: now,
        payload: {
          id: TurnItemId.make(`turn-item:${text}`),
          threadId: mainId,
          runId: run.id,
          nodeId: run.rootNodeId,
          providerThreadId: run.providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "assistant_message",
          messageId: MessageId.make(`says:${text}`),
          text,
          streaming: false,
        } satisfies OrchestrationV2TurnItem,
      },
    ],
  });
  yield* TestClock.adjust("1 second");
});

const laneRunIs = (
  test: Effect.Success<ReturnType<typeof setup>>,
  lane: ThreadId,
  text: string,
  status: "running" | "completed",
) =>
  test
    .until(
      (event) =>
        event.type === "run.updated" &&
        event.threadId === lane &&
        event.payload.userMessageId.endsWith(`message:${text}`) &&
        event.payload.status === status,
    )
    .pipe(Effect.andThen(test.idle));

it.effect("merged messages of two lanes stand in time order among the main chat's own", () =>
  Effect.gen(function* () {
    const test = yield* setup(true);
    const lane = test.lane("first");
    yield* test.send("first");
    yield* test.turnRunning(lane);
    yield* test.send("second", { threadId: lane });
    yield* mainSays(test, "main 1");
    yield* test.release("first");
    yield* laneRunIs(test, lane, "first", "completed");
    yield* laneRunIs(test, lane, "second", "running");
    yield* mainSays(test, "main 2");
    yield* test.send("other lane");
    yield* test.laneWas("other lane", "collapsed");
    yield* mainSays(test, "main 3");
    assert.notInclude(
      (yield* inMainChatOrder(test)).map(({ text }) => text),
      "Answer to first",
    );
    yield* test.release("second");
    yield* test.laneWas("first", "collapsed");
    yield* mainSays(test, "main 4");
    yield* test.send("follow-up", { threadId: lane });
    yield* laneRunIs(test, lane, "follow-up", "completed");
    yield* mainSays(test, "main 5");

    const chat = yield* inMainChatOrder(test);
    assert.deepEqual(
      chat.map(({ text }) => text),
      [
        "build",
        "first",
        "main 1",
        "Answer to first",
        "second",
        "main 2",
        "other lane",
        "Answer to other lane",
        "main 3",
        "Answer to second",
        "main 4",
        "follow-up",
        "Answer to follow-up",
        "main 5",
      ],
    );
    const times = chat.map(({ startedAt }) => startedAt);
    assert.deepEqual(
      times,
      times.toSorted((left, right) => left - right),
    );
    for (const merge of (yield* test.events).filter(({ event }) => event === "collapse_queued")) {
      assert.deepInclude(merge, { uncopiedMessageCount: 0, copiesInOrder: true });
    }
  }).pipe(Effect.scoped),
);

it.effect("a lane that merges in a later turn leaves its earlier messages in the earlier one", () =>
  Effect.gen(function* () {
    const test = yield* setup(true);
    const lane = test.lane("first");
    yield* test.send("first");
    yield* test.turnRunning(lane);
    yield* test.send("second", { threadId: lane });
    yield* test.release("first");
    yield* laneRunIs(test, lane, "first", "completed");
    yield* mainSays(test, "main 1");
    yield* test.endTurn("build");
    yield* test.send("next turn");
    yield* test.until(
      (event) =>
        event.type === "run.updated" &&
        event.threadId === mainId &&
        event.payload.ordinal === 2 &&
        event.payload.status === "completed",
    );
    yield* test.release("second");
    yield* test.laneWas("first", "collapsed");

    const chat = yield* inMainChatOrder(test);
    const placeOf = (text: string) => {
      const index = chat.findIndex((message) => message.text === text);
      return { index, run: chat[index]?.run };
    };
    assert.isBelow(placeOf("Answer to first").index, placeOf("main 1").index);
    assert.equal(placeOf("Answer to first").run, 1);
    assert.isBelow(placeOf("next turn").index, placeOf("Answer to second").index);
    assert.equal(placeOf("Answer to second").run, 2);
  }).pipe(Effect.scoped),
);

it.effect("Claude gets a merge after its own tool calls, not after a subagent's", () =>
  Effect.gen(function* () {
    const parts = ["part one", "part two"];
    const [hook] = claudeTurnContextHooks(() => parts.shift())!;
    const call = (agentId?: string) =>
      Effect.promise(async () =>
        hook!(
          {
            hook_event_name: "PostToolUseFailure",
            session_id: "session",
            transcript_path: "/transcript",
            cwd: "/",
            tool_name: "Bash",
            tool_input: {},
            tool_use_id: "tool",
            error: "exit 1",
            ...(agentId === undefined ? {} : { agent_id: agentId }),
          },
          "tool",
          { signal: new AbortController().signal },
        ),
      );
    assert.deepEqual(yield* call("subagent"), {});
    assert.deepEqual(yield* call(), {
      hookSpecificOutput: { hookEventName: "PostToolUseFailure", additionalContext: "part one" },
    });
    yield* call();
    assert.deepEqual(yield* call(), {});
  }),
);

it.effect("a message whose lane cannot open is queued instead", () =>
  Effect.gen(function* () {
    const test = yield* setup(true);
    yield* test.orchestrator.dispatch({
      type: "thread.visit",
      commandId: CommandId.make("send:first:lane"),
      threadId: mainId,
      visitedAt: "1970-01-01T00:00:09.000Z",
    });
    yield* test.send("first");
    assert.deepEqual(
      (yield* test.main).runs.map((run) => run.status),
      ["running", "queued"],
    );
    assert.deepInclude(
      (yield* test.events).find((event) => event.event === "failed"),
      { stage: "open", mainThreadId: mainId },
    );
  }).pipe(Effect.scoped),
);

it("a turn's tokens are the sum of its calls, with compactions apart", () => {
  const usage = {
    usageStatus: "complete",
    usageScope: "main_agent",
    hasSubagents: false,
    modelCalls: 3,
    inputTokens: 196_203,
    cachedInputTokens: 152_421,
    cacheCreationTokens: 43_776,
    outputTokens: 1_402,
  } as const;
  const compacted = {
    ...usage,
    otherUsage: {
      inputTokens: 367_458,
      cachedInputTokens: 365_561,
      cacheCreationTokens: 0,
      outputTokens: 7_631,
    },
  };
  const own = {
    cacheReadTokens: 152_421,
    cacheWriteTokens: 43_776,
    uncachedInputTokens: 6,
    outputTokens: 1_402,
  };
  assert.deepEqual(sumTurnTokens([{ turnTokenUsage: compacted }]), {
    ...own,
    calls: 3,
    complete: true,
    other: {
      cacheReadTokens: 365_561,
      cacheWriteTokens: 0,
      uncachedInputTokens: 1_897,
      outputTokens: 7_631,
    },
  });
  assert.deepInclude(sumTurnTokens([{ turnTokenUsage: usage }, { turnTokenUsage: usage }]), {
    cacheReadTokens: 304_842,
    calls: 6,
    other: null,
  });
  assert.deepInclude(sumTurnTokens([{ turnTokenUsage: usage }, {}]), { complete: false });
  assert.isNull(sumTurnTokens([{}]));
});
