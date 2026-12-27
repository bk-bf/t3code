import { ASSISTANT_CITATION_MAX_TEXT_LENGTH } from "@t3tools/contracts/assistantCitations";
import { MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { UserTask, UserTaskChange, UserTaskPassage } from "@t3tools/contracts/userTasks";
import { createAssistantTextSelector } from "@t3tools/shared/assistantCitations";
import { findPassages, wordText } from "@t3tools/shared/assistantPassages";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";

import { dispatchFailure, newCommandId, readThread, unavailable } from "./threadAccess.ts";

const SEARCH_PAGE = 100;
const SEARCHED_MESSAGES = 1_000;
const PREFILTER_LENGTH = 24;
const PREVIEW_LENGTH = 160;

interface UserTaskInput {
  readonly action: "add" | "update" | "close" | "list";
  readonly title?: string | undefined;
  readonly quote?: string | undefined;
  readonly quoteEnd?: string | undefined;
  readonly messageId?: MessageId | undefined;
  readonly taskId?: string | undefined;
}

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const loadThreadFindText = Effect.promise(() => import("@t3tools/shared/threadFindText"));

const renderText = Effect.fnUntraced(function* (text: string) {
  const { searchableMessageSegments } = yield* loadThreadFindText;
  return searchableMessageSegments({ role: "assistant", text, streaming: false })?.join("\n") ?? "";
});

type ThreadContext = Effect.Success<ReturnType<typeof readThread<never>>>;

/** The agent's messages, newest first, with each message once. */
const recentAnswers = Effect.fnUntraced(function* (
  threads: ThreadContext["threads"],
  threadId: ThreadId,
) {
  const answers = new Map<MessageId, string>();
  let beforePosition = Number.POSITIVE_INFINITY;
  for (let read = 0; read < SEARCHED_MESSAGES; read += SEARCH_PAGE) {
    const page = yield* threads
      .getTimelinePage(threadId, { limit: SEARCH_PAGE, beforePosition, view: "answers" })
      .pipe(Effect.mapError(unavailable));
    for (const { item } of page.items.toReversed()) {
      if (item.type === "assistant_message" && !answers.has(item.messageId)) {
        answers.set(item.messageId, item.text);
      } else if (item.type === "dynamic_tool") {
        const posted = sentMessageFromToolItem(item);
        if (posted !== undefined) answers.set(MessageId.make(item.id), posted);
      }
    }
    const first = page.items[0];
    if (!page.hasEarlier || first === undefined) break;
    beforePosition = first.position;
  }
  return answers;
});

const findPassage = Effect.fn("mcp.findUserTaskPassage")(function* (
  threads: ThreadContext["threads"],
  callerId: ThreadId,
  ownerId: ThreadId,
  input: UserTaskInput & { readonly quote: string },
) {
  const answers = new Map<MessageId, { readonly text: string; readonly threadId: ThreadId }>();
  for (const threadId of new Set([callerId, ownerId])) {
    for (const [id, text] of yield* recentAnswers(threads, threadId))
      answers.set(id, { text, threadId });
  }
  // A quote copied from the message's Markdown can hold a link target, which the rendered text lacks.
  const quotes = [input.quote, yield* renderText(input.quote)];
  const starts = quotes.map((quote) => wordText(quote).slice(0, PREFILTER_LENGTH));
  if (starts.every((start) => start === "")) {
    return yield* invalid("`quote` needs words from the message.");
  }
  const found: Array<UserTaskPassage> = [];
  for (const [messageId, { text: source, threadId }] of answers) {
    if (input.messageId !== undefined && messageId !== input.messageId) continue;
    const words = wordText(source);
    if (!starts.some((start) => start !== "" && words.includes(start))) continue;
    const text = yield* renderText(source);
    const places =
      quotes
        .map((quote) => findPassages(text, quote, input.quoteEnd))
        .find((passages) => passages.length > 0) ?? [];
    for (const { start, end } of places) {
      const selector = createAssistantTextSelector(text, start, end);
      if (selector === null) continue;
      found.push({
        messageId,
        ...selector,
        ...(threadId === ownerId ? {} : { laneThreadId: threadId }),
      });
    }
  }
  const [passage, ...others] = found;
  if (passage === undefined) return Option.none();
  if (others.length > 0) {
    const messageIds = [...new Set(found.map((place) => place.messageId))];
    return yield* invalid(
      messageIds.length === 1
        ? `The quote occurs ${found.length} times in message ${passage.messageId}. Quote more of the passage.`
        : `The quote occurs in ${messageIds.length} messages. Pass the \`messageId\` of the one that explains it, or quote more: ${messageIds.slice(0, 10).join(", ")}`,
    );
  }
  if (passage.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH) {
    return yield* invalid(
      `The passage is ${passage.text.length} characters long; at most ${ASSISTANT_CITATION_MAX_TEXT_LENGTH} can be marked. End it earlier.`,
    );
  }
  return Option.some(passage);
});

const requirePassage = Effect.fnUntraced(function* (
  threads: ThreadContext["threads"],
  callerId: ThreadId,
  ownerId: ThreadId,
  input: UserTaskInput & { readonly quote: string },
) {
  // Text written just before this call can still be on its way into the thread.
  const passage = yield* findPassage(threads, callerId, ownerId, input).pipe(
    Effect.repeat({
      until: Option.isSome,
      schedule: Schedule.spaced("500 millis"),
      times: 4,
    }),
  );
  if (Option.isSome(passage)) return passage.value;
  return yield* invalid(
    `No message of yours in this thread contains this ${input.quoteEnd === undefined ? "quote" : "quote followed by this `quoteEnd`"}${input.messageId === undefined ? "" : ` under message ${input.messageId}`}. Copy the words exactly, capitals too, from what you posted with \`send_to_user\` or from an earlier reply. Text you wrote before a tool call may be stored only as a summary, so post it first; your thinking and other tool calls cannot be quoted.`,
  );
});

const preview = (text: string) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= PREVIEW_LENGTH ? line : `${line.slice(0, PREVIEW_LENGTH)}…`;
};

const statusOf = ({ closed }: UserTask): "open" | "answered" | "dismissed by the user" | "closed" =>
  closed === undefined
    ? "open"
    : closed.by === "answer"
      ? "answered"
      : closed.by === "user"
        ? "dismissed by the user"
        : "closed";

const listed = (tasks: ReadonlyArray<UserTask> | undefined) =>
  (tasks ?? []).map((task) => ({
    taskId: task.id,
    title: task.title,
    messageId: task.passage.messageId,
    passage: preview(task.passage.text),
    status: statusOf(task),
  }));

export const userTaskFromAgent = Effect.fn("mcp.userTask")(function* (input: UserTaskInput) {
  const context = yield* readThread(undefined);
  const { threads, projection } = context;
  const { lineage, id: callerId } = projection.thread;
  // A lane merges into its main chat, where the user looks for what waits for them.
  const owner =
    lineage.lane !== undefined && lineage.parentThreadId !== null
      ? (yield* readThread(lineage.parentThreadId)).projection.thread
      : projection.thread;
  if (input.action === "list") return { tasks: listed(owner.userTasks) };

  const commandId = yield* newCommandId();
  const { quote } = input;
  const passage =
    quote === undefined || input.action === "close"
      ? undefined
      : yield* requirePassage(threads, callerId, owner.id, { ...input, quote });
  const taskId = input.action === "add" ? commandId.slice(-8) : input.taskId;
  if (taskId === undefined) return yield* invalid(`${input.action} needs \`taskId\`.`);
  let change: UserTaskChange;
  if (input.action === "close") change = { type: "close", id: taskId, by: "agent" };
  else if (input.action === "update") {
    if (input.title === undefined && passage === undefined) {
      return yield* invalid("update needs a new `title` or `quote`.");
    }
    change = { type: "edit", id: taskId, title: input.title, passage };
  } else {
    if (input.title === undefined || passage === undefined) {
      return yield* invalid("add needs `title` and `quote`.");
    }
    change = { type: "add", id: taskId, title: input.title, passage };
  }
  yield* threads
    .dispatch({ type: "thread.user-task.update", commandId, threadId: owner.id, change })
    .pipe(Effect.mapError(dispatchFailure));
  const { projection: after } = yield* readThread(owner.id);
  return { taskId, tasks: listed(after.thread.userTasks) };
});
