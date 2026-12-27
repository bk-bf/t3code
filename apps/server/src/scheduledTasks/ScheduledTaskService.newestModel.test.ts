import { assert, it } from "@effect/vitest";
import { EventId, ProjectId, ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import { makeThread } from "../../testkit/PersistenceFixtures.ts";
import {
  makeScheduledTaskServiceLayer,
  makeStubLaunchResult,
} from "../../testkit/ScheduledTaskHarness.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

const seedThread = (
  threadId: ThreadId,
  projectId: ProjectId,
  overrides: Parameters<typeof makeThread>[2] = {},
) =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`seed:thread:${threadId}:${DateTime.toEpochMillis(now)}`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: makeThread(threadId, now, { projectId, ...overrides }),
        },
      ],
    });
  });

const insertRow = (
  sql: SqlClient.SqlClient,
  row: {
    id: string | null;
    next: string | null;
    enabled: number;
    status: string;
    scheduleJson?: string;
    prompt?: string;
  },
  now: string,
) =>
  sql`INSERT INTO scheduled_tasks ${sql.insert({
    task_id: row.id,
    title: "task",
    prompt: row.prompt ?? "Run task",
    enabled: row.enabled,
    schedule_json: row.scheduleJson ?? '{"type":"interval","everyMs":60000}',
    project_id: "project:test",
    thread_id: null,
    workspace_strategy_json: '{"type":"root"}',
    model_selection_json: '{"instanceId":"codex","model":"gpt-5"}',
    runtime_mode: "full-access",
    interaction_mode: "default",
    created_by: "user",
    creation_source: "web",
    created_at: now,
    updated_at: now,
    next_run_at: row.next,
    last_run_at: null,
    last_run_status: row.status,
    last_run_error: null,
    run_count: 0,
  })}`;

const claudeInstanceId = ProviderInstanceId.make("claudeAgent");

const claudeProvider = (newestOpus: string, pastOpus: string): ServerProvider => ({
  instanceId: claudeInstanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  status: "ready",
  version: null,
  auth: { status: "authenticated" },
  checkedAt: "2026-12-25T00:00:00Z",
  models: [
    { slug: newestOpus, name: "New", aliases: ["opus"], isCustom: false, capabilities: null },
    { slug: pastOpus, name: "Past", isCustom: false, capabilities: null },
  ],
  slashCommands: [],
  skills: [],
});

it.effect("each run starts on the newest model of the stored family, in the project checkout", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-12-25T12:00:00.000Z";
    const launched = yield* Ref.make<
      ReadonlyArray<{ readonly model: string; readonly workspace: string }>
    >([]);
    const catalog = yield* Ref.make<ReadonlyArray<ServerProvider>>([
      claudeProvider("claude-opus-5-6", "claude-opus-5-5"),
    ]);
    const layer = makeScheduledTaskServiceLayer({
      sql,
      providers: Ref.get(catalog),
      decorateLaunch: (real) => ({
        ...real,
        launch: (input) =>
          Ref.update(launched, (all) => [
            ...all,
            {
              model: input.modelSelection.model,
              workspace: input.workspaceStrategy?.type ?? "none",
            },
          ]).pipe(Effect.as(makeStubLaunchResult(ThreadId.make("thread:newest"), input))),
      }),
    });
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const id = ScheduledTaskId.make("task:past-opus");
      yield* insertRow(sql, { id, next: null, enabled: 1, status: "never" }, now);
      const stored = JSON.stringify({ instanceId: claudeInstanceId, model: "claude-opus-5-5" });
      yield* sql`UPDATE scheduled_tasks SET model_selection_json = ${stored} WHERE task_id = ${id}`;
      yield* service.runNow({ id });
      yield* Ref.set(catalog, [claudeProvider("claude-opus-6", "claude-opus-5-6")]);
      yield* service.runNow({ id });
      yield* Ref.set(catalog, []);
      yield* service.runNow({ id });
      assert.deepEqual(yield* Ref.get(launched), [
        { model: "claude-opus-5-6", workspace: "root" },
        { model: "claude-opus-6", workspace: "root" },
        { model: "claude-opus-5-5", workspace: "root" },
      ]);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([
  { threadMode: "fresh_session", sent: "claude-opus-5-6" },
  { threadMode: "continue", sent: undefined },
] as const)("a $threadMode run in a bound thread sends model $sent", ({ threadMode, sent }) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:test");
    const threadId = ThreadId.make("thread:bound-opus");
    const modelSelection = { instanceId: claudeInstanceId, model: "claude-opus-5-5" };
    const models = yield* Ref.make<ReadonlyArray<string | undefined>>([]);
    const layer = makeScheduledTaskServiceLayer({
      sql,
      providers: Effect.succeed([claudeProvider("claude-opus-5-6", "claude-opus-5-5")]),
      decorateThreadManagement: (real) => ({
        ...real,
        sendToThread: (input) =>
          Ref.update(models, (all) => [...all, input.modelSelection?.model]).pipe(
            Effect.andThen(Effect.die("captured")),
          ),
      }),
    });
    yield* Effect.gen(function* () {
      yield* seedThread(threadId, projectId, {
        providerInstanceId: claudeInstanceId,
        modelSelection,
      });
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        title: "Bound",
        prompt: "Check progress",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        threadId,
        threadMode,
        workspaceStrategy: { type: "root" },
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      yield* service.runNow({ id: task.id });
      assert.deepEqual(yield* Ref.get(models), [sent]);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
