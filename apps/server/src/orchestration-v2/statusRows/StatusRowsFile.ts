// https://github.com/bk-bf/orbit/issues/79
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as OrchestrationEventStore from "../../persistence/OrchestrationEventStore.ts";
import { forkParked } from "../../serverActivation.ts";
import * as ProjectStore from "../ProjectStore.ts";
import * as ProjectionStore from "../ProjectionStore.ts";

export const THREAD_ROWS_FILE = "status-thread-rows.json";
export const ANTIGRAVITY_ROWS_FILE = "status-antigravity-rows.json";
const ROWS_VERSION = 1;
const WRITE_INTERVAL = Duration.seconds(2);
const ANTIGRAVITY_INTERVAL = Duration.minutes(10);

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export const antigravityTurns = (sql: SqlClient.SqlClient) =>
  sql<Record<string, unknown>>`
      SELECT
        pt.started_at AS "startedAt",
        pt.completed_at AS "completedAt",
        json_extract(pt.payload_json, '$.turnTokenUsage') AS "usage",
        coalesce(
          json_extract(r.payload_json, '$.modelSelection.model'),
          json_extract(t.payload_json, '$.modelSelection.model'),
          'antigravity'
        ) AS "model",
        coalesce(t.thread_id, pt.provider_thread_id) AS "threadId",
        t.title AS "title",
        coalesce(json_extract(t.payload_json, '$.worktreePath'), p.workspace_root) AS "cwd",
        p.title AS "project"
      FROM orchestration_v2_projection_provider_turns pt
      LEFT JOIN orchestration_v2_projection_run_attempts ra
        ON ra.attempt_id = pt.run_attempt_id
      LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = ra.run_id
      LEFT JOIN orchestration_v2_projection_provider_threads pth
        ON pth.provider_thread_id = pt.provider_thread_id
      LEFT JOIN orchestration_v2_projection_threads t
        ON t.thread_id = coalesce(r.thread_id, pth.thread_id)
      LEFT JOIN projection_projects p ON p.project_id = t.project_id
      WHERE pt.provider_thread_id IN (
          SELECT provider_thread_id
          FROM orchestration_v2_projection_provider_threads
          WHERE provider = 'antigravity'
        )
        AND json_extract(pt.payload_json, '$.turnTokenUsage') IS NOT NULL
      ORDER BY coalesce(pt.completed_at, pt.started_at) DESC
      LIMIT 1000
    `;

interface LastRun {
  readonly provider: string | null;
  readonly model: string | null;
  readonly requestedAt: string | null;
  readonly completedAt: string | null;
}

interface KeptThread {
  readonly shell: OrchestrationV2ThreadShell;
  readonly lastAssistantText: string | null;
  readonly run: LastRun | null;
}

const iso = (value: DateTime.Utc | null | undefined) =>
  value == null ? null : DateTime.formatIso(value);

const isChild = ({ lineage }: OrchestrationV2ThreadShell) =>
  lineage.relationshipToParent === "subagent" ||
  lineage.sideChat === true ||
  lineage.workflowStep === true;

const isListed = (shell: OrchestrationV2ThreadShell) =>
  shell.deletedAt === null && shell.archivedAt === null && shell.settledOverride !== "settled";

const awaitsWork = (shell: OrchestrationV2ThreadShell) =>
  (shell.pendingBackgroundTasks ?? []).some(
    (task) => task.awaited === true || task.kind === "subagent" || task.kind === "background_task",
  ) ||
  (shell.runningSubagentCount ?? 0) > 0 ||
  (shell.pullRequests ?? []).some(
    (link) =>
      link.watch != null &&
      link.source !== "stack-dismissed" &&
      (link.watch.checksPending !== false ||
        link.watch.until === "merged" ||
        link.snapshot?.state === "merged"),
  );

const threadRow = (
  { shell, lastAssistantText, run }: KeptThread,
  project: OrchestrationProjectShell | undefined,
) => ({
  threadId: shell.id,
  title: shell.title,
  branch: shell.branch,
  cwd: shell.worktreePath ?? project?.workspaceRoot ?? null,
  project: project?.title ?? null,
  createdAt: iso(shell.createdAt),
  updatedAt: iso(shell.updatedAt),
  snoozedUntil: iso(shell.snoozedUntil),
  lastVisitedAt: iso(shell.lastVisitedAt),
  pendingApprovals:
    shell.pendingRuntimeRequest !== null && shell.pendingRuntimeRequest.kind !== "user_input"
      ? 1
      : 0,
  pendingInputs: shell.pendingRuntimeRequest?.kind === "user_input" ? 1 : 0,
  status: shell.status === "idle" ? null : shell.status,
  lastError: shell.lastError ?? null,
  child: isChild(shell),
  lastAssistantText,
  provider: run?.provider ?? null,
  model: run?.model ?? null,
  runRequestedAt: run?.requestedAt ?? null,
  runCompletedAt: run?.completedAt ?? null,
  awaitsWork: awaitsWork(shell),
});

export class StatusRowsFile extends Context.Service<
  StatusRowsFile,
  { readonly start: () => Effect.Effect<void, never, Scope.Scope> }
>()("t3/orchestration-v2/statusRows/StatusRowsFile") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const sql = yield* SqlClient.SqlClient;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;

  const threads = new Map<ThreadId, KeptThread>();
  let lastRun: LastRun | null = null;
  const pending = new Set<ThreadId>();

  const writeRows = Effect.fnUntraced(function* (fileName: string, rows: object) {
    const writtenAt = DateTime.formatIso(yield* DateTime.now);
    const contents = yield* encodeJson({
      version: ROWS_VERSION,
      pid: process.pid,
      writtenAt,
      ...rows,
    });
    yield* writeFileStringAtomically({
      filePath: path.join(config.stateDir, fileName),
      contents,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  });

  const readLatest = Effect.fnUntraced(function* (threadId: ThreadId) {
    const [message] = yield* sql<{ readonly text: string | null }>`
      SELECT json_extract(payload_json, '$.text') AS text
      FROM orchestration_v2_projection_messages
      WHERE thread_id = ${threadId} AND role = 'assistant' AND message_id NOT LIKE '%thinking%'
      ORDER BY created_at DESC
      LIMIT 1
    `;
    const [run] = yield* sql<LastRun>`
      SELECT
        provider,
        json_extract(payload_json, '$.modelSelection.model') AS "model",
        requested_at AS "requestedAt",
        completed_at AS "completedAt"
      FROM orchestration_v2_projection_runs
      WHERE thread_id = ${threadId} AND status != 'queued'
      ORDER BY ordinal DESC
      LIMIT 1
    `;
    return { lastAssistantText: message?.text?.slice(0, 400) ?? null, run: run ?? null };
  }, NodeSqliteClient.readOnly);

  const usedAt = (run: LastRun) => run.completedAt ?? run.requestedAt ?? "";

  const keep = Effect.fnUntraced(function* (shell: OrchestrationV2ThreadShell) {
    const latest = yield* readLatest(shell.id);
    if (latest.run !== null && (lastRun === null || usedAt(latest.run) >= usedAt(lastRun))) {
      lastRun = latest.run;
    }
    if (isListed(shell)) threads.set(shell.id, { shell, ...latest });
    else threads.delete(shell.id);
  });

  const writeThreads = Effect.fnUntraced(function* () {
    const projectById = new Map(
      (yield* projects.listShells()).map((project) => [project.id, project]),
    );
    const rows = [...threads.values()]
      .filter(({ shell }) => !isChild(shell) || threads.has(shell.lineage.rootThreadId))
      .toSorted(
        (left, right) =>
          DateTime.toEpochMillis(right.shell.updatedAt) -
          DateTime.toEpochMillis(left.shell.updatedAt),
      )
      .map((kept) => threadRow(kept, projectById.get(kept.shell.projectId)));
    yield* writeRows(THREAD_ROWS_FILE, { lastRun, threads: rows });
  });

  const loadAll = Effect.fnUntraced(function* () {
    const snapshot = yield* projections.getShellSnapshot({ unsettledOnly: true });
    yield* Effect.forEach(snapshot.threads, keep, { discard: true });
    yield* writeThreads();
  });

  const refresh = Effect.fnUntraced(function* (changed: Iterable<ThreadId>) {
    for (const threadId of changed) pending.add(threadId);
    const threadIds = [...pending];
    if (threadIds.length === 0) return;
    const snapshot = yield* projections.getShellSnapshot({ threadIds });
    const found = new Set(snapshot.threads.map((shell) => shell.id));
    for (const threadId of threadIds) if (!found.has(threadId)) threads.delete(threadId);
    yield* Effect.forEach(snapshot.threads, keep, { discard: true });
    yield* writeThreads();
    for (const threadId of threadIds) pending.delete(threadId);
  });

  const writeAntigravity = Effect.fnUntraced(function* () {
    const turns = yield* antigravityTurns(sql).pipe(NodeSqliteClient.readOnly);
    yield* writeRows(ANTIGRAVITY_ROWS_FILE, { turns });
  });

  const logged = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.catchCause((cause) => Effect.logWarning("status rows were not written", cause)),
    );

  const start: StatusRowsFile["Service"]["start"] = Effect.fn("StatusRowsFile.start")(function* () {
    yield* forkParked(
      Effect.gen(function* () {
        const afterSequence = yield* events.latestApplicationSequence;
        yield* logged(loadAll());
        yield* events
          .streamProjectedApplicationEvents({
            afterSequence,
            project: (stored) => ({
              sequence: stored.sequence,
              threadId: "event" in stored ? stored.event.threadId : null,
            }),
          })
          .pipe(
            Stream.groupedWithin(10_000, WRITE_INTERVAL),
            Stream.runForEach((batch) =>
              logged(
                refresh(Array.from(batch, (item) => item.threadId).filter((id) => id !== null)),
              ),
            ),
          );
      }).pipe(logged),
    );
    yield* forkParked(
      logged(writeAntigravity()).pipe(Effect.repeat(Schedule.spaced(ANTIGRAVITY_INTERVAL))),
    );
  });

  return { start } satisfies StatusRowsFile["Service"];
});

export const layer = Layer.effect(StatusRowsFile, make);

export const layerStarted = Layer.effectDiscard(
  Effect.gen(function* () {
    yield* (yield* StatusRowsFile).start();
  }),
).pipe(Layer.provide(layer), Layer.provide(Layer.merge(ProjectionStore.layer, ProjectStore.layer)));
