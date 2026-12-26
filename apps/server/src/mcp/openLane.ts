import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import { firstLineTitle } from "./firstLineTitle.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { dispatchFailure, newCommandId, readThread } from "./threadAccess.ts";

export const openLaneFromAgent = Effect.fn("mcp.openLane")(function* (input: {
  readonly message: string;
  readonly title?: string | undefined;
}) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.lanes !== true) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Lanes are off on this machine. The user can turn them on in its Settings → Labs.",
    });
  }
  const { threads, projection } = yield* readThread(undefined);
  const parent = projection.thread;
  const commandId = yield* newCommandId();
  const threadId = ThreadId.make(`${commandId}:lane`);
  const title = firstLineTitle(input.title ?? input.message) ?? "Lane";
  const origin = { createdBy: "agent", creationSource: "mcp" } as const;
  yield* threads
    .dispatch({
      ...origin,
      type: "thread.fork",
      commandId,
      sourceThreadId: parent.id,
      targetThreadId: threadId,
      sourcePoint: { type: "latest_stable" },
      sideChat: true,
      lane: true,
      title,
    })
    .pipe(Effect.mapError(dispatchFailure));
  yield* threads
    .dispatch({
      ...origin,
      type: "message.dispatch",
      commandId: yield* newCommandId(),
      threadId,
      messageId: MessageId.make(`${commandId}:message`),
      senderThreadId: parent.id,
      text: input.message,
      attachments: [],
      ...(input.title === undefined ? { titleSeed: title } : {}),
      dispatchMode: { type: "start_immediately" },
    })
    .pipe(Effect.mapError(dispatchFailure));
  return { threadId, link: McpInvocationContext.threadLinkFor(scope, threadId, title) };
});
