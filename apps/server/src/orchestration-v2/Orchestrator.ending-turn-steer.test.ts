import type * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import { assert, it } from "@effect/vitest";
import { CommandId, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ClaudeAdapter from "./Adapters/ClaudeAdapter.ts";
import { ClaudeSdkFrames, makeFakeClaudeQueryRunner } from "./Adapters/ClaudeQueryFake.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";

const threadId = ThreadId.make("thread:ending-turn-steer");
const steerId = MessageId.make("message:late");
const DEFAULT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});
const steerText = "One more thing";
const modelSelection = {
  instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
  model: "claude-sonnet-4-6",
};
const senders = {
  user: { createdBy: "user", creationSource: "web" },
  agent: {
    createdBy: "agent",
    creationSource: "mcp",
    senderThreadId: ThreadId.make("thread:sender"),
  },
} as const;

const endsTurn = (event: ProviderAdapter.ProviderAdapterEvent) =>
  event.type === "turn.terminal" ||
  (event.type === "provider_turn.updated" && event.providerTurn.status !== "running");

const setup = Effect.fn("endingTurnSteerTest.setup")(function* () {
  const turnStored = yield* Deferred.make<void>();
  const fake = yield* makeFakeClaudeQueryRunner({ manual: true });
  const resolveSettings: typeof ClaudeSdk.resolveSettings = async () => ({
    effective: {},
    provenance: {},
    sources: [],
  });
  const claude = yield* ClaudeAdapter.makeClaudeAdapter({
    instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
    settings: DEFAULT_CLAUDE_SETTINGS,
    environment: {},
    attachmentsDir: yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped(),
    fileSystem: yield* FileSystem.FileSystem,
    path: yield* Path.Path,
    random: yield* SecureRandom.SecureRandom,
    idAllocator: yield* IdAllocator.IdAllocatorV2,
    queryRunner: fake.runner,
    resolveSettings,
    continuationRequests: { offer: () => Effect.void },
  });
  const adapter = {
    ...claude,
    openSession: (input) =>
      claude.openSession(input).pipe(
        Effect.map((session) => ({
          ...session,
          events: session.events.pipe(
            Stream.mapEffect((event) =>
              endsTurn(event)
                ? Deferred.await(turnStored).pipe(Effect.as(event))
                : Effect.succeed(event),
            ),
          ),
        })),
      ),
  } satisfies ProviderAdapter.ProviderAdapter["Service"];
  const layerDatabase = SqlitePersistence.layerMemory;
  const services = yield* ProviderReplayHarness.layerWithRegistry(
    { name: "ending-turn-steer" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase },
  ).pipe(Layer.provideMerge(ProjectionStore.layer), Layer.provideMerge(layerDatabase), Layer.build);
  return { claude: fake.controller, turnStored, services };
});

it.effect.each(["user", "agent"] as const)(
  "a steer from the %s is answered once when Claude ends the turn before it is stored",
  (sender) =>
    Effect.gen(function* () {
      const { claude, turnStored, services } = yield* setup();
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const until = (matches: (event: OrchestrationV2DomainEvent) => boolean) =>
          orchestrator
            .streamDomainEventsFrom(0)
            .pipe(Stream.filter(matches), Stream.runHead, Effect.map(Option.getOrThrow));
        const turnRunning = (runOrdinal: number) =>
          until(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.payload.ordinal === runOrdinal &&
              event.payload.status === "running",
          );
        const runCompleted = (runOrdinal: number) =>
          until(
            (event) =>
              event.type === "run.updated" &&
              event.payload.ordinal === runOrdinal &&
              event.payload.status === "completed",
          );
        const answer = Effect.fnUntraced(function* (prompt: number, text: string) {
          const userMessageUuid = claude.promptUuid(prompt);
          yield* claude.emitAndWait(
            ClaudeSdkFrames.assistantText(text, { userMessageUuids: [userMessageUuid] }),
          );
          yield* claude.emitAndWait(ClaudeSdkFrames.result({ result: text, userMessageUuid }));
        });

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create"),
          threadId,
          projectId: ProjectId.make("project:ending-turn-steer"),
          title: "Ending turn",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          ...senders.user,
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("start"),
          threadId,
          messageId: MessageId.make("message:start"),
          text: "Build it",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          ...senders.user,
        });
        yield* turnRunning(1);
        yield* answer(0, "Built");

        const ending = yield* projections.getThreadProjection(threadId);
        assert.deepEqual(
          ending.runs.map((run) => run.status),
          ["running"],
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("steer"),
          threadId,
          messageId: steerId,
          text: steerText,
          attachments: [],
          dispatchMode: {
            type: "steer_active",
            targetRunId: RunId.make(ending.runs[0]!.id),
          },
          ...senders[sender],
        });
        yield* orchestrator.awaitActiveSteerDelivery(threadId);
        assert.lengthOf(claude.offers(), 1);
        const waiting = yield* projections.getThreadProjection(threadId);
        assert.deepEqual(
          waiting.runs.map((run) => [run.status, run.userMessageId]),
          [
            ["running", MessageId.make("message:start")],
            ["queued", steerId],
          ],
        );

        yield* Deferred.succeed(turnStored, undefined);
        yield* turnRunning(2);
        yield* answer(1, "Added");
        yield* runCompleted(2);

        const after = yield* projections.getThreadProjection(threadId);
        assert.deepEqual(
          after.runs.map((run) => run.status),
          ["completed", "completed"],
        );
        assert.lengthOf(claude.offers(), 2);
        assert.include(JSON.stringify(claude.offers()[1]?.message.content), steerText);
        assert.deepEqual(
          after.turnItems
            .toSorted((left, right) => left.ordinal - right.ordinal)
            .flatMap((item) =>
              item.type === "user_message" || item.type === "assistant_message" ? [item.text] : [],
            ),
          ["Build it", "Built", steerText, "Added"],
        );
      }).pipe(Effect.provide(services));
    }).pipe(Effect.scoped, Effect.provide(AdapterHarness.testLayer())),
);
