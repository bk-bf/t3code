import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { ProviderEventLoggers } from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as PortScanner from "../../preview/PortScanner.ts";
import {
  ClaudeAgentSdkQueryRunner,
  type ClaudeAgentSdkBindings,
  makeLayerQueryRunner,
} from "./ClaudeAdapter.ts";

const FORK_SESSION_ID = "11111111-1111-4111-8111-111111111111";

const sessionEntry = (uuid: string, parentUuid: string | null, message: unknown) => ({
  type: parentUuid === null ? "user" : "assistant",
  uuid,
  parentUuid,
  sessionId: FORK_SESSION_ID,
  cwd: "/repo",
  isSidechain: false,
  timestamp: "2026-10-01T00:00:00.000Z",
  message,
});

const writeClaudeSession = Effect.fnUntraced(function* (
  configDir: string,
  entries: ReadonlyArray<unknown> = [
    sessionEntry("aaaaaaaa-0000-4000-8000-000000000001", null, { role: "user", content: "hello" }),
    sessionEntry("aaaaaaaa-0000-4000-8000-000000000002", "aaaaaaaa-0000-4000-8000-000000000001", {
      role: "assistant",
      content: [{ type: "text", text: "hi" }],
    }),
  ],
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projectDir = path.join(configDir, "projects", "-repo");
  yield* fileSystem.makeDirectory(projectDir, { recursive: true });
  yield* fileSystem.writeFileString(
    path.join(projectDir, `${FORK_SESSION_ID}.jsonl`),
    entries.map((line) => JSON.stringify(line)).join("\n"),
  );
  return projectDir;
});

const makeTestQueryRunner = (sdk: ClaudeAgentSdkBindings = {}) =>
  makeLayerQueryRunner(sdk).pipe(
    Layer.provide(PortScanner.layerTest),
    Layer.provide(Layer.succeed(ProviderEventLoggers, { native: undefined, canonical: undefined })),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

it.effect.each([
  { kind: "keeps the last compaction and what it refers to", rewound: false },
  { kind: "is the whole active branch when the chat was rewound past it", rewound: true },
])("a lane's copy $kind", ({ rewound }) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const configDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-lane-copy-" });
    const uuid = (index: number) => `aaaaaaaa-0000-4000-8000-${String(index).padStart(12, "0")}`;
    const entry = (index: number, parent: number | null, text: string, fields: object = {}) => ({
      ...sessionEntry(uuid(index), parent === null ? null : uuid(parent), {
        role: index % 2 === 1 ? "user" : "assistant",
        content: [{ type: "text", text }],
      }),
      type: index % 2 === 1 ? "user" : "assistant",
      ...fields,
    });
    const projectDir = yield* writeClaudeSession(configDir, [
      entry(1, null, "summarized"),
      entry(2, 1, "also summarized"),
      entry(3, 2, "running prompt"),
      entry(4, 3, "preserved"),
      { type: "content-replacement", sessionId: FORK_SESSION_ID, replacements: [] },
      entry(5, null, "boundary", {
        type: "system",
        subtype: "compact_boundary",
        logicalParentUuid: uuid(4),
        compactMetadata: {
          trigger: "auto",
          preservedMessages: { anchorUuid: uuid(7), uuids: [uuid(4)], allUuids: [uuid(4)] },
        },
      }),
      entry(7, 5, "summary", { isCompactSummary: true, summarizedTurnPromptUuids: [uuid(3)] }),
      entry(8, rewound ? 2 : 7, "after the compaction"),
    ]);
    const runner = yield* ClaudeAgentSdkQueryRunner.pipe(Effect.provide(makeTestQueryRunner()));
    const forked = yield* runner.forkSession({
      sessionId: FORK_SESSION_ID,
      options: { upToMessageId: uuid(8) },
      sinceCompaction: true,
      environment: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
      threadId: ThreadId.make("thread-lane-copy"),
      providerSessionId: ProviderSessionId.make("session-lane-copy"),
    });
    const copied = (yield* fileSystem.readFileString(
      path.join(projectDir, `${forked.sessionId}.jsonl`),
    ))
      .split("\n")
      .flatMap((line) => /"messageUuid":"[^"]*?(\d+)"/.exec(line)?.[1] ?? [])
      .map(Number);
    assert.deepEqual(copied, rewound ? [1, 2, 3, 4, 8] : [3, 4, 5, 7, 8]);
    assert.isString(forked.headMessageId);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
