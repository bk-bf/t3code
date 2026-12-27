import { MessageId, ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { UserTask } from "@t3tools/contracts/userTasks";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Schema from "effect/Schema";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  SecureRandom.SecureRandom,
];

export const LaneOpenTool = Tool.make("t3_lane_open", {
  description:
    "Open a lane: a side chat of this thread with your memory that works on `message` while you carry on. It does the work itself, file changes included, in its own worktree while you use the checkout. When it ends, all of it joins your memory at your next step or turn; it starts a turn only for work it had to leave to you. To wait for it, use `t3_thread_wait` with the returned `threadId`.",
  parameters: Schema.Struct({
    message: TrimmedNonEmptyString,
    title: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Struct({ threadId: ThreadId, link: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "Open a lane")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileLanesOff);

export const UserTaskTool = Tool.make("t3_user_task", {
  description:
    "Tasks for the user: what you need answered or done by them, shown beside this chat until closed. Each points at the passage that explains it: first post it in full with `send_to_user`, unless an earlier reply has it, then `add` with a short `title` and `quote`: the passage's first sentence, copied. `quoteEnd`, its last words, marks everything between. `messageId` only when both occur in several messages. Never repeat the question in short form later; the task leads back to it. The user's answer closes a task and names it. `update` changes title or passage, `close` drops a settled one, `list` shows them, also after a compaction.",
  parameters: Schema.Struct({
    action: Schema.Literals(["add", "update", "close", "list"]),
    title: Schema.optional(UserTask.fields.title),
    quote: Schema.optional(TrimmedNonEmptyString),
    quoteEnd: Schema.optional(TrimmedNonEmptyString),
    messageId: Schema.optional(MessageId),
    taskId: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Struct({
    taskId: Schema.optional(Schema.String),
    tasks: Schema.Array(
      Schema.Struct({
        taskId: Schema.String,
        title: Schema.String,
        messageId: MessageId,
        passage: Schema.String,
        status: Schema.Literals(["open", "answered", "dismissed by the user", "closed"]),
      }),
    ),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "Leave the user a task")
  .annotate(Tool.Strict, true)
  // It writes only a note on the caller's own thread, so a read-only or plan-mode agent can ask too.
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);
