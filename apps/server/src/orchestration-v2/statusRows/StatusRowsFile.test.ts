import { assert, it } from "@effect/vitest";
import { EventId, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as OrchestrationEventStore from "../../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProjectStore from "../ProjectStore.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as StatusRowsFile from "./StatusRowsFile.ts";

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const at = DateTime.makeUnsafe("2026-09-04T12:00:00Z");
const providerInstanceId = ProviderInstanceId.make("antigravity");
const modelSelection = { instanceId: providerInstanceId, model: "gemini-test" };

const layer = StatusRowsFile.layer.pipe(
  Layer.provideMerge(OrchestrationEventStore.layer),
  Layer.provideMerge(Layer.merge(ProjectionStore.layer, ProjectStore.layer)),
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-status-rows-" })),
  Layer.provideMerge(NodeServices.layer),
);

const applyThread = Effect.fnUntraced(function* (
  name: string,
  overrides: Partial<OrchestrationV2AppThread> = {},
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = ThreadId.make(`thread:rows:${name}`);
  yield* store.apply({
    id: EventId.make(`event:${name}:${overrides.settledOverride ?? "open"}`),
    type: "thread.created",
    threadId,
    occurredAt: at,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make("project:rows"),
      title: name,
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "feature",
      worktreePath: "/work/tree",
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: at,
      updatedAt: at,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
      ...overrides,
    },
  });
  return threadId;
});

const awaitFile = <A>(fileName: string, ready: (value: A) => boolean) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const file = path.join(config.stateDir, fileName);
    const read = Effect.gen(function* () {
      if (!(yield* fs.exists(file))) return Option.none<A>();
      const value = (yield* decodeJson(yield* fs.readFileString(file))) as A;
      return ready(value) ? Option.some(value) : Option.none<A>();
    });
    const found = yield* Stream.merge(Stream.make(null), fs.watch(config.stateDir)).pipe(
      Stream.mapEffect(() => read),
      Stream.filter(Option.isSome),
      Stream.runHead,
    );
    return Option.getOrThrow(Option.flatten(found));
  });

interface Rows {
  readonly pid: number;
  readonly lastRun: { readonly provider: string } | null;
  readonly threads: ReadonlyArray<Record<string, unknown>>;
}

it.live("writes unsettled threads and follows their changes", () =>
  Effect.gen(function* () {
    const open = yield* applyThread("open");
    yield* applyThread("done", { settledOverride: "settled", settledAt: at });
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const runId = RunId.make("run:rows:1");
    yield* store.apply({
      id: EventId.make("event:run"),
      type: "run.created",
      threadId: open,
      occurredAt: at,
      payload: {
        id: runId,
        threadId: open,
        ordinal: 1,
        providerInstanceId,
        modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make("message:rows:1"),
        rootNodeId: null,
        activeAttemptId: null,
        status: "running",
        requestedAt: at,
        startedAt: at,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
        INSERT INTO orchestration_v2_projection_provider_turns (
          provider_turn_id, thread_id, provider_thread_id, node_id, ordinal, status,
          started_at, completed_at, payload_json
        ) VALUES (
          'turn:rows:1', ${open}, 'provider-thread:rows:1', 'node:rows:1', 1, 'completed',
          '2026-09-04T12:00:00.000Z', '2026-09-04T12:01:00.000Z',
          '{"turnTokenUsage":{"inputTokens":7}}'
        )
      `;
    yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads (
          provider_thread_id, thread_id, provider, status, updated_at, payload_json
        ) VALUES (
          'provider-thread:rows:1', NULL, 'antigravity', 'ready', '2026-09-04T12:00:00.000Z', '{}'
        )
      `;
    yield* (yield* StatusRowsFile.StatusRowsFile).start();

    const first = yield* awaitFile<Rows>(StatusRowsFile.THREAD_ROWS_FILE, () => true);
    assert.strictEqual(first.pid, process.pid);
    assert.deepStrictEqual(
      first.threads.map((row) => [row.title, row.status, row.cwd, row.model]),
      [["open", "running", "/work/tree", "gemini-test"]],
    );
    assert.strictEqual(first.lastRun?.provider, "antigravity");

    yield* applyThread("open", { settledOverride: "settled", settledAt: at });
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    const settled = yield* store.getThread(open);
    yield* events.publishCommitted(
      yield* events.appendAgentEvents({
        events: [
          {
            id: EventId.make("event:published"),
            type: "thread.metadata-updated",
            threadId: open,
            occurredAt: at,
            payload: settled,
          },
        ],
      }),
    );
    yield* awaitFile<Rows>(StatusRowsFile.THREAD_ROWS_FILE, (rows) => rows.threads.length === 0);

    const usage = yield* awaitFile<{ readonly turns: ReadonlyArray<Record<string, unknown>> }>(
      StatusRowsFile.ANTIGRAVITY_ROWS_FILE,
      () => true,
    );
    assert.deepStrictEqual(
      usage.turns.map((turn) => [turn.usage, turn.completedAt]),
      [['{"inputTokens":7}', "2026-09-04T12:01:00.000Z"]],
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("finds Antigravity turns without scanning every provider turn", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const plan = yield* sql<{ readonly detail: string }>`
      EXPLAIN QUERY PLAN ${StatusRowsFile.antigravityTurns(sql)}
    `;
    const turnSteps = plan.map((step) => step.detail).filter((step) => / pt\b/.test(step));
    assert.deepStrictEqual(
      turnSteps.map((step) => step.split(" ")[0]),
      ["SEARCH"],
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
