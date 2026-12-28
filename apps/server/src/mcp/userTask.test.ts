import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UserTask } from "@t3tools/contracts/userTasks";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../../testkit/CapturingCodexAdapter.ts";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as LaneReactor from "../orchestration-v2/lanes/LaneReactor.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";

const environmentId = EnvironmentId.make("env-local");
const threadId = ThreadId.make("thread:user-tasks");
const laneId = ThreadId.make("thread:user-tasks-lane");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const origin = { createdBy: "user", creationSource: "web" } as const;

const explanation = `## Which \`cache\` stays?

There are **two** caches today, and [the old one](https://example.test/old_cache) fills the disk:

1. The old one keeps every tile, 14 GB by now.
2. The new one keeps a week.

Should the old cache go? Say *yes* and I delete it.

Unrelated closing words.`;
const answers: Record<string, string> = {
  explain: explanation,
  repeat: "Both caches keep a week. Both caches keep a week.",
  again: "Unrelated closing words.",
};

const lastLine = (text: string) => text.trim().split("\n").at(-1)!;

const server = Effect.fn("userTaskTest.server")(function* (
  database: string,
  { restarted = false, lanesEnabled = false, mergesLanes = false } = {},
) {
  const held = yield* Deferred.make<void>();
  const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
  const adapter = makeCapturingCodexAdapter(turns, {
    modelSelection,
    response: (turn) => answers[lastLine(turn.text)] ?? "Done.",
    holdTurn: (turn) =>
      lastLine(turn.text).startsWith("work") ? Deferred.await(held) : Effect.void,
  });
  const posts = yield* PubSub.unbounded<ProviderAdapter.ProviderAdapterEvent>();
  const heldTurns = new Map([
    [threadId, yield* Deferred.make<ProviderAdapter.ProviderAdapterTurnInput>()],
    [laneId, yield* Deferred.make<ProviderAdapter.ProviderAdapterTurnInput>()],
  ]);
  const postToUser = Effect.fnUntraced(function* (
    id: string,
    sentMessage: string,
    from = threadId,
  ) {
    const turn = yield* Deferred.await(heldTurns.get(from)!);
    const now = yield* DateTime.now;
    yield* PubSub.publish(posts, {
      type: "turn_item.updated",
      driver: adapter.driver,
      turnItem: {
        id: TurnItemId.make(id),
        threadId: turn.threadId,
        runId: turn.runId,
        nodeId: turn.rootNodeId,
        providerThreadId: turn.providerThread.id,
        providerTurnId: ProviderTurnId.make(`provider-turn:${turn.threadId}:${turn.runOrdinal}`),
        nativeItemRef: null,
        parentItemId: null,
        ordinal: turn.runOrdinal * 100,
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "dynamic_tool",
        toolName: "mcp__t3-code__send_to_user",
        input: { message: sentMessage },
        output: { sentMessage, message: "Shown to the user. Don't repeat it." },
      },
    });
  });
  const forking = {
    ...adapter,
    openSession: (input) =>
      adapter.openSession(input).pipe(
        Effect.map((session) => ({
          ...session,
          events: Stream.merge(session.events, Stream.fromPubSub(posts)),
          startTurn: (turn) =>
            session
              .startTurn(turn)
              .pipe(
                Effect.tap(() =>
                  lastLine(turn.message.text).startsWith("work")
                    ? Deferred.succeed(heldTurns.get(turn.threadId)!, turn)
                    : Effect.void,
                ),
              ),
          steerTurn: (steer) =>
            PubSub.publish(posts, {
              type: "steer.updated",
              driver: adapter.driver,
              threadId: steer.threadId,
              runId: steer.runId,
              messageId: steer.message.messageId,
              status: "pending",
            }).pipe(Effect.asVoid),
          forkThread: ({ sourceProviderThread, targetThreadId }) =>
            Effect.succeed({
              ...sourceProviderThread,
              id: ProviderThreadId.make(`provider-thread:fork:${targetThreadId}`),
              appThreadId: targetThreadId,
              ownerNodeId: null,
              nativeThreadRef: {
                driver: adapter.driver,
                nativeId: `native-fork:${targetThreadId}`,
                strength: "strong" as const,
              },
              forkedFrom: null,
              firstRunOrdinal: null,
              lastRunOrdinal: null,
            }),
        })),
      ),
  } satisfies ProviderAdapter.ProviderAdapter["Service"];
  const services = yield* Layer.merge(McpHttpServer.layerThreadToolkit, LaneReactor.layer).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(
      McpToolkitSupport.makeMcpTestBaseLayer({
        name: "user-tasks",
        databaseLayer: SqlitePersistence.layerFromPath(database).pipe(
          Layer.provide(NodeServices.layer),
        ),
        adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([forking]),
        providerRegistry: ProviderRegistry.layerEmpty,
        runEffectWorker: true,
        recoverOnStartup: restarted,
        settings: { lanesEnabled },
      }),
    ),
    Layer.build,
  );
  return yield* Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const mcp = yield* McpServer.McpServer;
    const reactor = yield* LaneReactor.LaneReactor;
    const reactions = Quiescence.makeController();
    if (mergesLanes) {
      yield* reactor.start().pipe(Effect.provideService(Quiescence.Quiescence, reactions.tracker));
    }
    const ended = (messageId: MessageId, status: "running" | "completed") =>
      orchestrator.streamDomainEventsFrom(0).pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.userMessageId === messageId &&
            event.payload.status === status,
        ),
        Stream.runHead,
      );
    const send = Effect.fnUntraced(function* (
      text: string,
      options: Partial<
        Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }>
      > = {},
    ) {
      const messageId = options.messageId ?? MessageId.make(`message:${text.slice(-24).trim()}`);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`send:${messageId}`),
        threadId,
        messageId,
        text,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        ...origin,
        ...options,
      });
      return messageId;
    });
    const call = (args: Record<string, unknown>, caller = threadId) =>
      mcp.callTool({ name: "t3_user_task", arguments: args }).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          environmentId,
          requestNamespace: "user-task-test",
          thread: {
            threadId: caller,
            providerSessionId: "user-task-test",
            providerInstanceId: modelSelection.instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 1,
        }),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.map((result) => ({
          failed: result.isError === true,
          text: JSON.stringify(result.content),
          value: result.structuredContent as { taskId?: string; tasks: Array<UserTaskView> },
        })),
      );
    return {
      dispatch: orchestrator.dispatch,
      turns: Ref.get(turns),
      release: Deferred.succeed(held, undefined),
      ended,
      send,
      call,
      postToUser,
      openLane: Effect.gen(function* () {
        yield* orchestrator.dispatch({
          type: "thread.fork",
          commandId: CommandId.make("fork"),
          sourceThreadId: threadId,
          targetThreadId: laneId,
          sourcePoint: { type: "latest_stable" },
          sideChat: true,
          lane: true,
          title: "Lane",
          ...origin,
        });
        const messageId = yield* send("work in the lane", { threadId: laneId });
        yield* ended(messageId, "running");
        return messageId;
      }),
      laneCollapsed: orchestrator.streamDomainEventsFrom(0).pipe(
        Stream.filter(
          (event) =>
            event.type === "thread.metadata-updated" &&
            event.threadId === laneId &&
            event.payload.lineage.lane?.status === "collapsed",
        ),
        Stream.runHead,
        Effect.andThen(reactions.awaitIdle),
      ),
      mainChatTexts: threads
        .getThreadProjection(threadId)
        .pipe(
          Effect.map(({ turnItems }) =>
            turnItems.flatMap((item) => (item.type === "assistant_message" ? [item.text] : [])),
          ),
        ),
      inMainChat: (messageId: string) =>
        orchestrator.streamDomainEventsFrom(0).pipe(
          Stream.filterMap((event) =>
            event.type === "turn-item.updated" &&
            event.threadId === threadId &&
            event.payload.type === "assistant_message" &&
            event.payload.messageId === messageId
              ? Result.succeed(event.payload)
              : Result.failVoid,
          ),
          Stream.runHead,
          Effect.timeout("20 seconds"),
          Effect.map(Option.getOrThrow),
        ),
      ask: (text: string) =>
        send(text).pipe(Effect.flatMap((messageId) => ended(messageId, "completed"))),
      startWork: send("work").pipe(Effect.flatMap((messageId) => ended(messageId, "running"))),
      steer: Effect.fnUntraced(function* (text: string, thread: ThreadId) {
        const { runs } = yield* threads.getThreadProjection(thread);
        const messageId = yield* send(text, {
          threadId: thread,
          dispatchMode: { type: "steer_active", targetRunId: runs.at(-1)!.id },
        });
        yield* orchestrator.streamDomainEventsFrom(0).pipe(
          Stream.filter(
            (event) =>
              event.type === "turn-item.updated" &&
              event.payload.type === "user_message" &&
              event.payload.messageId === messageId &&
              event.payload.status === "pending",
          ),
          Stream.runHead,
        );
        return messageId;
      }),
      stop: (thread: ThreadId) =>
        orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop"),
          threadId: thread,
        }),
      sendNow: Effect.fnUntraced(function* (messageId: MessageId, thread: ThreadId) {
        const { runs } = yield* threads.getThreadProjection(thread);
        const run = runs.find((candidate) => candidate.userMessageId === messageId)!;
        yield* orchestrator.dispatch({
          type: "queued-run.start",
          commandId: CommandId.make("send-now"),
          threadId: thread,
          runId: run.id,
        });
      }),
      tasksWaiting: (count: number) =>
        orchestrator.streamDomainEventsFrom(0).pipe(
          Stream.filter((event) => event.type === "thread.metadata-updated"),
          Stream.mapEffect(() => threads.getThreadShell(threadId)),
          Stream.filter((shell) => shell?.openUserTaskCount === count),
          Stream.runHead,
        ),
      laneOf: (thread: ThreadId) =>
        threads.getThreadProjection(thread).pipe(Effect.map((view) => view.thread.lineage.lane)),
      cancelQueued: Effect.fnUntraced(function* (messageId: MessageId) {
        const { runs } = yield* threads.getThreadProjection(threadId);
        yield* orchestrator.dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make(`cancel:${messageId}`),
          threadId,
          runId: runs.find((run) => run.userMessageId === messageId)!.id,
        });
      }),
      tasks: threads
        .getThreadProjection(threadId)
        .pipe(Effect.map(({ thread }) => thread.userTasks ?? [])),
      waiting: threads
        .getThreadShell(threadId)
        .pipe(Effect.map((shell) => shell?.openUserTaskCount)),
      summary: threads
        .getThreadShell(threadId)
        .pipe(Effect.map((shell) => shell?.openUserTasks)),
      waitingWhenSettling: projections
        .getSettlementCandidates(threadId)
        .pipe(Effect.map(([candidate]) => candidate?.openUserTaskCount)),
      start: orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId,
        projectId: ProjectId.make("project:user-tasks"),
        title: "User tasks",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        ...origin,
      }),
    };
  }).pipe(Effect.provide(services));
});

interface UserTaskView {
  readonly taskId: string;
  readonly title: string;
  readonly status: string;
  readonly passage: string;
}

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const database = Effect.gen(function* () {
  const files = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return path.join(yield* files.makeTempDirectoryScoped({ prefix: "t3-user-tasks-" }), "t3.sqlite");
});

const citing = ({ passage }: UserTask, comment: string) =>
  `${serializeAssistantCitation({
    version: 1,
    environmentId,
    threadId,
    ...passage,
    comment,
  })} `;

it.live("a task keeps its passage over a restart and closes on the user's answer", () =>
  Effect.gen(function* () {
    const path = yield* database;
    yield* Effect.gen(function* () {
      const test = yield* server(path);
      yield* test.start;
      yield* test.ask("explain");
      yield* test.startWork;
      const added = yield* test.call({
        action: "add",
        title: "Delete the old cache?",
        quote: "There are **two** caches today, and [the old one](https://example.test/old_cache)",
        quoteEnd: "I delete it.",
      });
      assert.isFalse(added.failed, added.text);
      const [task] = yield* test.tasks;
      assert.strictEqual(
        task?.passage.text,
        "There are two caches today, and the old one fills the disk:\nThe old one keeps every tile, 14 GB by now.\nThe new one keeps a week.\nShould the old cache go? Say yes and I delete it.",
      );
      yield* test.release;
      yield* test.ended(MessageId.make("message:work"), "completed");
    }).pipe(Effect.scoped);

    const test = yield* server(path, { restarted: true });
    const [task] = yield* test.tasks;
    assert.strictEqual(yield* test.waiting, 1);
    assert.strictEqual(yield* test.waitingWhenSettling, 1);
    assert.deepStrictEqual(yield* test.summary, [{ id: task!.id, title: task!.title }]);
    const answerId = yield* test.send(citing(task!, "yes, delete it"));
    yield* test.ended(answerId, "completed");
    const [answered] = yield* test.tasks;
    assert.deepInclude(answered?.closed, { by: "answer", messageId: answerId });
    assert.strictEqual(yield* test.waiting, 0);
    assert.deepStrictEqual(yield* test.summary, []);
    const received = (yield* test.turns).at(-1)!.text;
    assert.include(received, "yes, delete it");
    assert.include(received, `your task "Delete the old cache?" (${task!.id}), now closed`);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("a task points at a message posted in the same turn", () =>
  Effect.gen(function* () {
    const test = yield* server(yield* database);
    yield* test.start;
    yield* test.ask("again");
    yield* test.startWork;
    yield* test.postToUser("turn-item:posted", explanation);
    const add = (title: string, quote: string, more: object = {}) =>
      test.call({ action: "add", title, quote, ...more });

    const added = yield* add("Delete?", "Should the old cache go?", { quoteEnd: "I delete it." });
    assert.isFalse(added.failed, added.text);
    const [task] = yield* test.tasks;
    assert.strictEqual(task?.passage.messageId, "turn-item:posted");

    const repeated = yield* add("Which", "Unrelated closing words.");
    assert.include(repeated.text, "occurs in 2 messages");
    for (const messageId of ["turn-item:posted", `message:${threadId}:1:assistant`]) {
      assert.include(repeated.text, messageId);
      const picked = yield* add("Which", "Unrelated closing words.", { messageId });
      assert.isFalse(picked.failed, picked.text);
    }

    yield* test.send(citing(task!, "yes"));
    assert.deepInclude((yield* test.tasks)[0]?.closed, { by: "answer" });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("the tool says why a passage cannot be marked, and manages the tasks it left", () =>
  Effect.gen(function* () {
    const test = yield* server(yield* database);
    yield* test.start;
    for (const text of ["explain", "repeat", "again"]) yield* test.ask(text);
    yield* test.startWork;
    const add = (title: string, quote: string, more: object = {}) =>
      test.call({ action: "add", title, quote, ...more });

    assert.include((yield* add("Missing", "Never written here")).text, "No message of yours");
    assert.include((yield* add("Twice", "Both caches keep a week.")).text, "occurs 2 times");
    const ambiguous = yield* add("Which", "Unrelated closing words.");
    assert.include(ambiguous.text, "occurs in 2 messages");
    const [, messageId] = ambiguous.text.match(/quote more: ([^,"]+)/) ?? [];
    assert.isFalse((yield* add("Which", "Unrelated closing words.", { messageId })).failed);

    const first = yield* add("Delete?", "Should the old cache go?");
    assert.include(
      (yield* add("Again", "Should the old cache go?")).text,
      "already points at this passage",
    );
    const { taskId } = first.value;
    yield* test.call({ action: "update", taskId, title: "Delete the old cache?" });
    assert.strictEqual(yield* test.waiting, 2);
    yield* test.call({ action: "close", taskId });
    assert.include((yield* test.call({ action: "close", taskId: "none" })).text, "has no task");
    assert.deepEqual(
      (yield* test.call({ action: "list" })).value.tasks.map(({ title, status }) => [
        title,
        status,
      ]),
      [
        ["Which", "open"],
        ["Delete the old cache?", "closed"],
      ],
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("cancelling a queued answer leaves the task waiting", () =>
  Effect.gen(function* () {
    const test = yield* server(yield* database);
    yield* test.start;
    yield* test.ask("explain");
    yield* test.startWork;
    yield* test.call({ action: "add", title: "Delete?", quote: "Should the old cache go?" });
    const messageId = yield* test.send(citing((yield* test.tasks)[0]!, "no"));
    assert.strictEqual(yield* test.waiting, 0);
    yield* test.cancelQueued(messageId);
    assert.strictEqual(yield* test.waiting, 1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("a lane's task waits on the main chat, and an answer in the lane closes it", () =>
  Effect.gen(function* () {
    const test = yield* server(yield* database, { lanesEnabled: true });
    yield* test.start;
    yield* test.ask("explain");
    yield* test.startWork;
    yield* test.openLane;
    const added = yield* test.call(
      { action: "add", title: "Delete?", quote: "Should the old cache go?" },
      laneId,
    );
    assert.isFalse(added.failed, added.text);
    const [task] = yield* test.tasks;
    assert.strictEqual(task?.id, added.value.taskId);
    yield* test.send(citing(task!, "yes"), { threadId: laneId });
    assert.strictEqual(yield* test.waiting, 0);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("a task on what a lane posted names the lane, and the merge brings the post once", () =>
  Effect.gen(function* () {
    const test = yield* server(yield* database, { lanesEnabled: true, mergesLanes: true });
    yield* test.start;
    yield* test.ask("hello");
    yield* test.startWork;
    const inLane = yield* test.openLane;
    yield* test.postToUser("turn-item:lane-post", explanation, laneId);
    const add = (quote: string, caller: ThreadId) =>
      test.call({ action: "add", title: "Delete?", quote }, caller);
    const added = yield* add("Should the old cache go?", laneId);
    assert.isFalse(added.failed, added.text);

    const [task] = yield* test.tasks;
    assert.strictEqual(task!.passage.laneThreadId, laneId);
    assert.notInclude(yield* test.mainChatTexts, explanation);
    for (const [quote, caller] of [
      ["The new one keeps a week.", laneId],
      ["Unrelated closing words.", threadId],
    ] as const) {
      const again = yield* add(quote, caller);
      assert.strictEqual(again.failed, caller === threadId, again.text);
    }

    yield* test.release;
    yield* test.ended(inLane, "completed");
    yield* test.ended(MessageId.make("message:work"), "completed");
    yield* test.laneCollapsed;
    const copy = yield* test.inMainChat(task!.passage.messageId);
    assert.strictEqual(copy.text, explanation);
    assert.deepEqual(copy.lane, { threadId: laneId });
    yield* test.ask("next");
    const told = (yield* test.turns).at(-1)!.text;
    assert.strictEqual(told.split(explanation).length - 1, 1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("a task filed before posts were copied opens after a restart", () =>
  Effect.gen(function* () {
    const path = yield* database;
    yield* Effect.gen(function* () {
      const test = yield* server(path, { lanesEnabled: true });
      yield* test.start;
      yield* test.ask("hello");
      yield* test.startWork;
      const inLane = yield* test.openLane;
      yield* test.postToUser("turn-item:lane-post", explanation, laneId);
      const added = yield* test.call(
        { action: "add", title: "Delete?", quote: "Should the old cache go?" },
        laneId,
      );
      assert.isFalse(added.failed, added.text);
      yield* test.release;
      yield* test.ended(inLane, "completed");
      yield* test.ended(MessageId.make("message:work"), "completed");
      for (const type of ["collapse", "delivered"] as const) {
        yield* test.dispatch({
          type: "thread.lane.update",
          commandId: CommandId.make(type),
          threadId: laneId,
          change: { type, throughRunOrdinal: 1 },
        });
      }
    }).pipe(Effect.scoped);

    const test = yield* server(path, { restarted: true, lanesEnabled: true, mergesLanes: true });
    const [task] = yield* test.tasks;
    assert.strictEqual((yield* test.inMainChat(task!.passage.messageId)).text, explanation);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live.each(["main", "lane"] as const)(
  "an answer Stop left unread in the %s chat reopens its task until it is sent",
  (where) =>
    Effect.gen(function* () {
      const test = yield* server(yield* database, { lanesEnabled: where === "lane" });
      yield* test.start;
      yield* test.ask("explain");
      yield* test.startWork;
      yield* test.call({ action: "add", title: "Delete?", quote: "Should the old cache go?" });
      const thread = where === "lane" ? laneId : threadId;
      if (where === "lane") yield* test.openLane;
      const answerId = yield* test.steer(citing((yield* test.tasks)[0]!, "yes"), thread);
      yield* test.tasksWaiting(0);
      assert.strictEqual(yield* test.waiting, 0);

      yield* test.stop(thread);
      yield* test.tasksWaiting(1);
      assert.strictEqual(yield* test.waiting, 1);
      if (where === "lane") assert.strictEqual((yield* test.laneOf(laneId))?.status, "open");

      yield* test.sendNow(answerId, thread);
      yield* test.ended(answerId, "completed");
      yield* test.tasksWaiting(0);
      assert.deepInclude((yield* test.tasks)[0]?.closed, { by: "answer", messageId: answerId });
      assert.lengthOf(
        (yield* test.turns).filter((turn) => turn.text.includes("this message answers")),
        1,
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
