// oxlint-disable effecttsgo/node-builtin-import -- the lane fixtures write transcripts where the Claude CLI does
import * as NodePath from "node:path";
import * as NodePerfHooks from "node:perf_hooks";
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import { assert, describe, it, vi } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type OrchestrationV2AppThread,
  type OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as PortScanner from "../../preview/PortScanner.ts";
import { type ClaudeModelCatalog } from "../../provider/ClaudeModelCatalog.ts";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import * as ClaudeAdapter from "./ClaudeAdapter.ts";
import {
  ClaudeSdkFrames,
  makeFakeClaudeQueryRunner,
  type FakeClaudeQueryController,
  type FakeClaudeQueryOptions,
} from "./ClaudeQueryFake.ts";

const layerAdapterTest = AdapterHarness.testLayer();

const DEFAULT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});

const CLAUDE_TEST_MODEL_SELECTION: ModelSelection = {
  instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
  model: "claude-sonnet-4-6",
  options: [{ id: "effort", value: "ultrathink" }],
};

const CLAUDE_TEST_RUNTIME_POLICY = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
});

const NATIVE_SESSION = "11111111-1111-4111-8111-111111111111";

const NOOP_RESOLVE_SETTINGS: typeof ClaudeSdk.resolveSettings = async () => ({
  effective: {},
  provenance: {},
  sources: [],
});

const encodeJsonString = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const F = ClaudeSdkFrames;

interface ClaudeHarnessOptions {
  readonly settings?: ClaudeSettings;
  readonly environment?: NodeJS.ProcessEnv;
  readonly modelCatalog?: Effect.Effect<ClaudeModelCatalog>;
  readonly routeModelCatalog?: ClaudeAdapter.ClaudeAdapterOptions["routeModelCatalog"];
  readonly onSessionInit?: ClaudeAdapter.ClaudeAdapterOptions["onSessionInit"];
  readonly installationGate?: ProviderInstallationGate.ProviderInstallationGate["Service"];
  readonly resolveSettings?: typeof ClaudeSdk.resolveSettings;
  readonly fileSystem?: FileSystem.FileSystem;
  readonly query?: FakeClaudeQueryOptions;
  readonly threadId?: ThreadId;
  readonly title?: string;
  readonly modelSelection?: ModelSelection;
  readonly runtimePolicy?: Partial<ProviderAdapter.ProviderAdapterRuntimePolicy>;
  readonly promptSuggestions?: Effect.Effect<boolean>;
  readonly backgroundCompaction?: boolean;
}

interface ClaudeTurnOptions {
  readonly attemptId?: RunAttemptId;
  readonly runId?: RunId;
  readonly providerTurnOrdinal?: number;
  readonly nativeThreadHasTurns?: boolean;
  readonly title?: string;
  readonly attachments?: ProviderAdapter.ProviderAdapterTurnMessage["attachments"];
  readonly modelSelection?: ModelSelection;
  readonly runtimePolicy?: Partial<ProviderAdapter.ProviderAdapterRuntimePolicy>;
  readonly providerThread?: OrchestrationV2ProviderThread;
  readonly appThread?: Partial<OrchestrationV2AppThread>;
  readonly appContext?: ProviderAdapter.ProviderAdapterTurnInput["appContext"];
  readonly inlineContextLength?: number;
  readonly createdBy?: ProviderAdapter.ProviderAdapterTurnMessage["createdBy"];
  readonly creationSource?: ProviderAdapter.ProviderAdapterTurnMessage["creationSource"];
}

const makeClaudeHarness = Effect.fn("ClaudeAdapter.test.makeHarness")(function* (
  options: ClaudeHarnessOptions = {},
) {
  const fileSystem = options.fileSystem ?? (yield* FileSystem.FileSystem);
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-v2-" });
  const fake = yield* makeFakeClaudeQueryRunner({
    sessionId: NATIVE_SESSION,
    manual: true,
    ...options.query,
  });

  const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
  const continuationChanges = yield* PubSub.unbounded<void>();
  const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
    instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
    settings: options.settings ?? DEFAULT_CLAUDE_SETTINGS,
    environment: options.environment ?? {},
    attachmentsDir,
    fileSystem,
    path,
    random,
    idAllocator,
    queryRunner: fake.runner,
    resolveSettings: options.resolveSettings ?? NOOP_RESOLVE_SETTINGS,
    ...(options.modelCatalog === undefined ? {} : { modelCatalog: options.modelCatalog }),
    ...(options.routeModelCatalog === undefined
      ? {}
      : { routeModelCatalog: options.routeModelCatalog }),
    ...(options.onSessionInit === undefined ? {} : { onSessionInit: options.onSessionInit }),
    ...(options.installationGate === undefined
      ? {}
      : { installationGate: options.installationGate }),
    continuationRequests: {
      offer: (request) =>
        Effect.sync(() => {
          continuationRequests.push(request);
        }).pipe(Effect.andThen(PubSub.publish(continuationChanges, undefined)), Effect.asVoid),
    },
  });

  const threadId = options.threadId ?? ThreadId.make("thread-claude-test");
  const baseModelSelection = options.modelSelection ?? CLAUDE_TEST_MODEL_SELECTION;
  const baseRuntimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
    ...CLAUDE_TEST_RUNTIME_POLICY,
    ...options.runtimePolicy,
  });

  const harness = yield* AdapterHarness.open(adapter, {
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-claude-test"),
    modelSelection: baseModelSelection,
    runtimePolicy: baseRuntimePolicy,
    promptSuggestions: options.promptSuggestions ?? Effect.succeed(false),
    backgroundCompaction: Effect.succeed(options.backgroundCompaction === true),
  });
  const thread = yield* harness.ensureThread({
    threadId,
    title: options.title ?? "Claude test thread",
    modelSelection: baseModelSelection,
    runtimePolicy: baseRuntimePolicy,
  });

  let nextOrdinal = 0;
  const buildTurnInput = (text: string, opts: ClaudeTurnOptions = {}) =>
    Effect.gen(function* () {
      const ordinal = opts.providerTurnOrdinal ?? ++nextOrdinal;
      const attemptId = opts.attemptId ?? RunAttemptId.make(`attempt-${threadId}-${ordinal}`);
      const runId = opts.runId ?? RunId.make(`run-${attemptId}`);
      const policy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
        ...baseRuntimePolicy,
        ...opts.runtimePolicy,
      });
      const modelSelection = opts.modelSelection ?? baseModelSelection;
      const providerThread = opts.providerThread ?? thread.currentProviderThread();
      const now = yield* DateTime.now;
      const appThread: OrchestrationV2AppThread = {
        ...thread.appThread,
        title: opts.title ?? thread.appThread.title,
        runtimeMode: policy.runtimeMode,
        interactionMode: policy.interactionMode,
        modelSelection,
        activeProviderThreadId: providerThread.id,
        updatedAt: now,
        ...opts.appThread,
      };
      return {
        appThread,
        threadId: appThread.id,
        runId,
        runOrdinal: ordinal,
        providerTurnOrdinal: ordinal,
        attemptId,
        rootNodeId: NodeId.make(`node-${attemptId}`),
        providerThread,
        message: {
          createdBy: opts.createdBy ?? "user",
          creationSource: opts.creationSource ?? "web",
          messageId: MessageId.make(`message-${attemptId}`),
          text,
          attachments: opts.attachments ?? [],
        },
        modelSelection,
        runtimePolicy: policy,
        ...(opts.nativeThreadHasTurns === undefined
          ? {}
          : { nativeThreadHasTurns: opts.nativeThreadHasTurns }),
        ...(opts.appContext === undefined ? {} : { appContext: opts.appContext }),
        ...(opts.inlineContextLength === undefined
          ? {}
          : { inlineContextLength: opts.inlineContextLength }),
      } satisfies ProviderAdapter.ProviderAdapterTurnInput;
    });

  const startTurn = (text: string, opts: ClaudeTurnOptions = {}) =>
    Effect.gen(function* () {
      const input = yield* buildTurnInput(text, opts);
      yield* harness.session.startTurn(input);
      return input;
    });

  const startWakeTurn = (text = "Background task completed.", opts: ClaudeTurnOptions = {}) =>
    startTurn(text, { createdBy: "agent", creationSource: "provider", ...opts });

  const steerTurn = (
    turn: ProviderAdapter.ProviderAdapterTurnInput,
    text: string,
    opts: {
      readonly messageId?: MessageId;
      readonly attachments?: ProviderAdapter.ProviderAdapterTurnMessage["attachments"];
      readonly modelSelection?: ModelSelection;
      readonly appContext?: ProviderAdapter.ProviderAdapterTurnInput["appContext"];
      readonly creationSource?: ProviderAdapter.ProviderAdapterTurnMessage["creationSource"];
      readonly scheduledTaskId?: ScheduledTaskId;
      readonly requeuedIfUnread?: boolean;
    } = {},
  ) =>
    harness.session.steerTurn({
      threadId: turn.threadId,
      runId: turn.runId,
      providerThread: turn.providerThread,
      providerTurnId: idAllocator.derive.providerTurn({
        driver: ClaudeAdapter.CLAUDE_PROVIDER,
        nativeTurnId: `turn:${turn.attemptId}`,
      }),
      ...(opts.requeuedIfUnread === undefined ? {} : { requeuedIfUnread: opts.requeuedIfUnread }),
      message: {
        createdBy: "user",
        creationSource: opts.creationSource ?? "web",
        ...(opts.scheduledTaskId === undefined ? {} : { scheduledTaskId: opts.scheduledTaskId }),
        messageId:
          opts.messageId ??
          MessageId.make(`steer-${turn.attemptId}-${fake.controller.offers().length}`),
        text,
        attachments: opts.attachments ?? [],
      },
      ...(opts.modelSelection === undefined ? {} : { modelSelection: opts.modelSelection }),
      ...(opts.appContext === undefined ? {} : { appContext: opts.appContext }),
    });

  const awaitTerminal = (count: number) =>
    harness
      .awaitMatchingEvent(() => harness.terminals().length >= count, `terminal #${count}`)
      .pipe(Effect.map(() => harness.terminals()[count - 1]!));

  const awaitContinuation = (count: number) =>
    Effect.scoped(
      Effect.gen(function* () {
        const sub = yield* PubSub.subscribe(continuationChanges);
        while (continuationRequests.length < count) yield* PubSub.take(sub);
        return continuationRequests[count - 1]!;
      }),
    );

  const lastProviderThread = (): OrchestrationV2ProviderThread =>
    harness.eventsOf("provider_thread.updated").at(-1)?.providerThread ??
    thread.currentProviderThread();

  const lastProviderTurn = () => {
    const event = harness.eventsOf("provider_turn.updated").at(-1);
    if (event === undefined) throw new Error("Expected a provider_turn.updated event.");
    return event.providerTurn;
  };

  const publishedRoster = (): ReadonlyArray<OrchestrationV2PendingBackgroundTask> =>
    harness.eventsOf("provider_thread.updated").at(-1)?.providerThread.pendingBackgroundTasks ?? [];

  const finishTurn = (resultText = "Done.") =>
    Effect.gen(function* () {
      const target = harness.terminals().length + 1;
      yield* fake.controller.emitAndWait(F.result({ result: resultText }));
      return yield* awaitTerminal(target);
    });

  return {
    adapter,
    harness,
    runtime: harness.session,
    thread,
    threadId,
    providerThread: thread.currentProviderThread(),
    attachmentsDir,
    claude: fake.controller as FakeClaudeQueryController,
    continuationRequests,
    hasPendingBackgroundWork: harness.session.hasPendingBackgroundWork!,
    buildTurnInput,
    startTurn,
    startWakeTurn,
    steerTurn,
    finishTurn,
    awaitTerminal,
    awaitContinuation,
    lastProviderThread,
    lastProviderTurn,
    publishedRoster,
  };
});

describe("lanes", () => {
  const laneRecord = {
    status: "open",
    openedAt: "2026-12-23T00:00:00.000Z",
    collapsedAt: null,
    collapsedThroughRunOrdinal: 0,
    deliveredThroughRunOrdinal: 0,
  } as const;

  it.effect("a lane compacts at the model's window, its main chat at the configured one", () =>
    Effect.gen(function* () {
      const windowOf = Effect.fnUntraced(function* (lane: boolean) {
        const h = yield* makeClaudeHarness({
          settings: { ...DEFAULT_CLAUDE_SETTINGS, autoCompactWindow: "400000" },
        });
        yield* h.startTurn("Continue.", {
          appThread: {
            lineage: {
              parentThreadId: ThreadId.make("thread-claude-main"),
              relationshipToParent: "fork",
              rootThreadId: ThreadId.make("thread-claude-main"),
              ...(lane ? { sideChat: true, lane: laneRecord } : {}),
            },
          },
        });
        const settings = h.claude.openedInputs()[0]?.options.settings;
        return typeof settings === "object"
          ? settings.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW
          : undefined;
      });
      assert.equal(yield* windowOf(true), "1000000");
      assert.equal(yield* windowOf(false), "400000");
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("a lane starts where the main chat's latest call stored the conversation", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const configDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-lane-" });
      const projectDir = NodePath.join(configDir, "projects", "-workspace");
      yield* fileSystem.makeDirectory(projectDir, { recursive: true });
      const sourceId = "55555555-5555-4555-8555-555555555555";
      const uuid = (index: number) => `eeeeeeee-0000-4000-8000-${String(index).padStart(12, "0")}`;
      const row = (index: number, fields: object, parent: number | null = index - 1) =>
        encodeJsonString({
          uuid: uuid(index),
          parentUuid: parent === null ? null : uuid(parent),
          sessionId: sourceId,
          isSidechain: false,
          ...fields,
        });
      const prompt = (index: number, parent?: null) =>
        row(index, { type: "user", message: { role: "user", content: "Work" } }, parent);
      const hookNote = (index: number, parent?: number) =>
        row(index, { type: "attachment", attachment: { type: "hook_additional_context" } }, parent);
      const answer = (index: number) =>
        row(index, {
          type: "assistant",
          message: { id: `msg-${index}`, stop_reason: "end_turn", content: [] },
        });
      const call = (index: number, message: string) =>
        row(index, {
          type: "assistant",
          message: {
            id: message,
            stop_reason: "tool_use",
            content: [{ type: "tool_use", id: `tool-${index}`, name: "Bash", input: {} }],
          },
        });
      const result = (index: number, tool: number) =>
        row(
          index,
          {
            type: "user",
            message: {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: `tool-${tool}`, content: "ok" }],
            },
          },
          tool,
        );
      const h = yield* makeClaudeHarness({
        environment: { CLAUDE_CONFIG_DIR: configDir },
        runtimePolicy: { cwd: "/workspace" },
        query: {
          sessionId: sourceId,
          onForkSession: () =>
            Effect.succeed({ sessionId: "77777777-7777-4777-8777-777777777777" }),
        },
      });
      yield* h.startTurn("Work");
      yield* h.claude.emitAll([
        F.assistantText("Done.", { uuid: uuid(2) }),
        F.result({ result: "Done." }),
      ]);
      yield* h.awaitTerminal(1);
      const cut = Effect.fnUntraced(function* (
        rows: ReadonlyArray<string>,
        options: { readonly lane?: false; readonly rewound?: true } = {},
      ) {
        yield* fileSystem.writeFileString(
          NodePath.join(projectDir, `${sourceId}.jsonl`),
          `${rows.join("\n")}\n`,
        );
        const turn = h.lastProviderTurn();
        const source = h.lastProviderThread();
        yield* h.runtime.forkThread({
          sourceProviderThread:
            options.rewound === undefined
              ? source
              : {
                  ...source,
                  nativeConversationHeadRef: {
                    driver: source.driver,
                    nativeId: uuid(2),
                    strength: "weak",
                  },
                },
          sourceProviderTurns: [turn],
          providerTurnId: turn.id,
          targetThreadId: ThreadId.make("thread-claude-lane"),
          ...(options.lane === false ? {} : { lane: {} }),
        });
        return h.claude.forkCalls().at(-1)!.options.upToMessageId;
      });

      const unanswered = [prompt(1, null), answer(2), prompt(3), hookNote(4)];
      const firstCall = [...unanswered, call(5, "msg-a"), call(6, "msg-a")];
      const secondCall = [
        ...firstCall,
        result(7, 5),
        result(8, 6),
        hookNote(9, 8),
        call(10, "msg-b"),
      ];
      assert.equal(yield* cut(unanswered), uuid(2));
      assert.equal(yield* cut(firstCall), uuid(4));
      assert.equal(yield* cut(secondCall), uuid(9));
      assert.equal(yield* cut([...secondCall, result(11, 10), answer(12)]), uuid(12));
      assert.equal(yield* cut(secondCall, { rewound: true }), uuid(2));
      assert.equal(yield* cut(secondCall, { lane: false }), uuid(2));
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("a lane from a 300 MB transcript opens without blocking the event loop", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const configDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-long-" });
      const projectDir = NodePath.join(configDir, "projects", "-workspace");
      yield* fileSystem.makeDirectory(projectDir, { recursive: true });
      const uuid = (index: number) => `eeeeeeee-0000-4000-8000-${String(index).padStart(12, "0")}`;
      const transcriptBytes = 300_000_000;
      const output = encodeJsonString('a "quoted" line of tool output\n'.repeat(400));
      const rowBytes = output.length + 400;
      const rows = 2 * Math.ceil(transcriptBytes / rowBytes / 2);
      const boundary = rows - 9;
      const row = (index: number) => {
        const link = `"uuid":"${uuid(index)}","parentUuid":${index === 1 || index === boundary ? "null" : `"${uuid(index - 1)}"`}`;
        const common = `${link},"sessionId":"${NATIVE_SESSION}","cwd":"/workspace","isSidechain":false,"timestamp":"2026-10-01T00:00:00.000Z"`;
        if (index === boundary) {
          return `{${common},"type":"system","subtype":"compact_boundary","compactMetadata":{"trigger":"auto","preservedMessages":{"anchorUuid":"${uuid(index + 1)}","uuids":["${uuid(index - 1)}"],"allUuids":["${uuid(index - 1)}"]}}}\n`;
        }
        if (index === boundary + 1) {
          return `{${common},"type":"user","isCompactSummary":true,"message":{"role":"user","content":"Summary"}}\n`;
        }
        return index % 2 === 1
          ? `{${common},"type":"assistant","message":{"id":"msg-${index}","role":"assistant","stop_reason":"tool_use","content":[{"type":"tool_use","id":"tool-${index}","name":"Bash","input":{"command":${output}}}]}}\n`
          : `{${common},"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"tool-${index - 1}","content":${output}}]}}\n`;
      };
      const loopDelay = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const histogram = NodePerfHooks.monitorEventLoopDelay({ resolution: 10 });
          histogram.enable();
          return histogram;
        }),
        (histogram) => Effect.sync(() => histogram.disable()),
      );
      yield* Stream.range(1, rows, 32).pipe(
        Stream.map(row),
        Stream.encodeText,
        Stream.run(fileSystem.sink(NodePath.join(projectDir, `${NATIVE_SESSION}.jsonl`))),
      );
      yield* Effect.acquireRelease(
        Effect.sync(() => vi.stubEnv("CLAUDE_CONFIG_DIR", configDir)),
        () => Effect.sync(() => vi.unstubAllEnvs()),
      );
      const realRunner = yield* ClaudeAdapter.ClaudeAgentSdkQueryRunner.pipe(
        Effect.provide(
          ClaudeAdapter.layerQueryRunner.pipe(
            Layer.provide(PortScanner.layerTest),
            Layer.provide(
              Layer.succeed(
                ProviderEventLoggers.ProviderEventLoggers,
                ProviderEventLoggers.NoOpProviderEventLoggers,
              ),
            ),
          ),
        ),
      );
      const h = yield* makeClaudeHarness({
        environment: { CLAUDE_CONFIG_DIR: configDir },
        runtimePolicy: { cwd: "/workspace" },
        query: { onForkSession: realRunner.forkSession },
      });
      yield* h.startTurn("Work");
      yield* h.claude.emitAll([
        F.assistantText("Done.", { uuid: uuid(rows - 3) }),
        F.result({ result: "Done." }),
      ]);
      yield* h.awaitTerminal(1);
      const turn = h.lastProviderTurn();
      const forked = yield* h.runtime.forkThread({
        sourceProviderThread: h.lastProviderThread(),
        sourceProviderTurns: [turn],
        providerTurnId: turn.id,
        targetThreadId: ThreadId.make("thread-claude-lane"),
        lane: {},
      });

      assert.equal(h.claude.forkCalls().at(-1)!.options.upToMessageId, uuid(rows - 2));
      const copy = yield* fileSystem.stat(
        NodePath.join(projectDir, `${forked.nativeThreadRef?.nativeId}.jsonl`),
      );
      assert.isBelow(Number(copy.size), 1_000_000);
      assert.isBelow(loopDelay.max / 1_000_000, 500);
    }).pipe(Effect.provide(layerAdapterTest)),
  );

  it.effect("a lane too large for its model starts from a compaction the main chat has", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const configDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-lane-" });
      const projectDir = NodePath.join(configDir, "projects", "-workspace");
      yield* fileSystem.makeDirectory(projectDir, { recursive: true });
      const sourceId = "55555555-5555-4555-8555-555555555555";
      const uuid = (index: number) => `eeeeeeee-0000-4000-8000-${String(index).padStart(12, "0")}`;
      const row = (index: number, fields: object, parent: number | null = index - 1) =>
        encodeJsonString({
          uuid: uuid(index),
          parentUuid: parent === null ? null : uuid(parent),
          sessionId: sourceId,
          isSidechain: false,
          ...fields,
        });
      const beforeCompaction = [
        row(1, { type: "user", message: { role: "user", content: "Work" } }, null),
        row(2, { type: "assistant", message: { role: "assistant", content: [] } }),
        row(3, { type: "user", message: { role: "user", content: "More work" } }),
      ];
      const compaction = [
        row(4, { type: "system", subtype: "compact_boundary" }, null),
        row(5, { type: "user", isCompactSummary: true, message: { role: "user", content: "S" } }),
        row(6, { type: "attachment", attachment: { type: "skill_listing" } }),
        row(7, { type: "assistant", message: { id: "msg-7", content: [] } }),
      ];
      const h = yield* makeClaudeHarness({
        environment: { CLAUDE_CONFIG_DIR: configDir },
        runtimePolicy: { cwd: "/workspace" },
        modelSelection: { ...CLAUDE_TEST_MODEL_SELECTION, model: "claude-haiku-4-5" },
        query: {
          sessionId: sourceId,
          onForkSession: () =>
            Effect.succeed({ sessionId: "77777777-7777-4777-8777-777777777777" }),
        },
      });
      yield* h.startTurn("Work");
      yield* h.claude.emitAll([
        F.assistantText("Working.", { uuid: uuid(2) }),
        F.result({ result: "Done." }),
      ]);
      yield* h.awaitTerminal(1);
      const fork = Effect.fnUntraced(function* (
        usedTokens: number,
        rows: ReadonlyArray<string>,
        lane?: NonNullable<ProviderAdapter.ProviderAdapterForkThreadInput["lane"]>,
      ) {
        yield* fileSystem.writeFileString(
          NodePath.join(projectDir, `${sourceId}.jsonl`),
          `${rows.join("\n")}\n`,
        );
        const turn = {
          ...h.lastProviderTurn(),
          tokenUsage: { usedTokens, updatedAt: "2026-12-23T00:00:00.000Z" },
        };
        yield* h.runtime.forkThread({
          sourceProviderThread: h.lastProviderThread(),
          sourceProviderTurns: [turn],
          providerTurnId: turn.id,
          targetThreadId: ThreadId.make("thread-claude-lane"),
          ...(lane === undefined ? {} : { lane }),
        });
        const call = h.claude.forkCalls().at(-1)!;
        return [call.sessionId, call.options.upToMessageId];
      });
      const prepared = {
        nativeThreadId: "66666666-6666-4666-8666-666666666666",
        sourceNativeThreadId: sourceId,
        cutPoint: uuid(2),
      };
      const compacted = [...beforeCompaction, ...compaction];
      assert.deepEqual(yield* fork(120_000, compacted, { prepared }), [sourceId, uuid(6)]);
      assert.deepEqual(yield* fork(150_000, compacted), [sourceId, uuid(2)]);
      assert.deepEqual(yield* fork(150_000, compacted, { prepared }), [sourceId, uuid(6)]);
      assert.deepEqual(yield* fork(150_000, beforeCompaction, { prepared }), [
        prepared.nativeThreadId,
        undefined,
      ]);
      assert.deepEqual(yield* fork(150_000, beforeCompaction, {}), [sourceId, uuid(2)]);
    }).pipe(Effect.provide(layerAdapterTest)),
  );
});

describe("Stop", () => {
  it.effect.each([true, false])(
    "[t3code-server#32] a user's Stop leaves the unread steer to the queue (confirmed: %s)",
    (confirmed) =>
      Effect.gen(function* () {
        const h = yield* makeClaudeHarness({
          query: {
            onInterrupt: (claude) =>
              confirmed
                ? claude.emitAndWait(F.commandLifecycle(claude.promptUuid(1), "cancelled"))
                : Effect.void,
          },
        });
        const turn = yield* h.startTurn("Run the slow build.");
        yield* h.claude.emitAndWait(
          F.assistantText("Building.", { userMessageUuids: [h.claude.promptUuid(0)] }),
        );
        const steered = h.harness.eventsOf("steer.updated").length;
        yield* h.steerTurn(turn, "Also run the tests.");
        yield* h.runtime.interruptTurn({
          providerThread: h.providerThread,
          providerTurnId: h.lastProviderTurn().id,
          requestRuntimeRestart: true,
        });
        assert.equal((yield* h.awaitTerminal(1)).status, "interrupted");
        assert.isFalse(
          h.harness
            .events()
            .some((e) => e.type === "turn_item.updated" && e.turnItem.type === "system_notice"),
        );
        assert.deepEqual(
          h.harness
            .eventsOf("steer.updated")
            .slice(steered)
            .map((e) => e.status),
          confirmed ? ["pending", "cancelled"] : ["pending"],
        );
      }).pipe(Effect.provide(layerAdapterTest)),
  );
});
