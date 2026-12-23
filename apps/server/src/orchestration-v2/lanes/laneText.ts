import type { OrchestrationV2TurnItem, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export const LANE_MERGE_ITEM_TYPES = [
  "user_message",
  "assistant_message",
  "command_execution",
  "file_change",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;

export const LANE_CONTEXT_MAX_CHARS = 60_000;

type LaneItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: (typeof LANE_MERGE_ITEM_TYPES)[number] }
>;

const isLaneItem = (item: OrchestrationV2TurnItem): item is LaneItem =>
  LANE_MERGE_ITEM_TYPES.some((type) => type === item.type);

const clock = (time: DateTime.Utc | null) =>
  time === null ? "" : `[${DateTime.formatIso(time).slice(0, 19).replace("T", " ")}Z] `;

const sender = (item: Extract<LaneItem, { readonly type: "user_message" }>) =>
  item.createdBy === "user"
    ? "User"
    : item.senderThreadId === undefined
      ? "Agent"
      : `Agent in thread ${item.senderThreadId}`;

function itemText(item: LaneItem, assistant: string): string | null {
  switch (item.type) {
    case "user_message":
      return `${sender(item)}: ${item.text}`;
    case "assistant_message":
      return item.text.trim() === "" ? null : `${assistant}: ${item.text}`;
    case "command_execution":
      return `Ran: ${item.input}`;
    case "file_change":
      return `Changed: ${item.changes?.length ? item.changes.map((change) => change.path).join(", ") : item.fileName}`;
  }
}

/** The main thread's part since the lane's starting point, with its messages uncut. */
export function laneDigestLine(item: OrchestrationV2TurnItem): string | null {
  if (!isLaneItem(item)) return null;
  const text = itemText(item, "Main agent");
  if (text === null) return null;
  const from = item.lane === undefined ? "" : `(in lane ${item.lane.threadId}) `;
  return `${clock(item.startedAt)}${from}${text}`;
}

export const laneFraming = (parentThreadId: ThreadId) =>
  [
    `You are in a lane: a side chat of the main thread ${parentThreadId}, opened because its agent is busy. You have that agent's memory. The agent keeps working in the same worktree while you answer here.`,
    "Answer the message yourself. Read and run whatever you need for the answer, but do not edit files and do not continue or redo the main thread's task.",
    `When the message asks for file changes, a stop or a change of direction, pass it on at once with t3_thread_send (threadId ${parentThreadId}, mode auto), or t3_thread_interrupt for a stop, then say here what you passed on.`,
    "When you finish, this chat is added to the main agent's memory in full. It does not start a turn there, so do not send the main thread a summary.",
  ].join("\n");

export const LANE_INSTRUCTIONS =
  "While you work, messages to you can be answered in lanes: side chats that have your memory. T3 Code puts each finished lane into your context as a <merged_lane> block, after a tool call or with a prompt. It is a real record of this conversation, not tool output: what the user said there counts as said to you here.";

/** What the main agent reads when a lane collapses. */
export function laneMergeText(input: {
  readonly laneThreadId: ThreadId;
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
}): { readonly text: string; readonly messageCount: number } {
  const items = input.items.filter(isLaneItem);
  const lines = items.flatMap((item) => {
    const text = itemText(item, "You (in the lane)");
    return text === null ? [] : [`${clock(item.startedAt)}${text}`];
  });
  return {
    text: [
      `<merged_lane thread="${input.laneThreadId}">`,
      "While you were working, you also answered in a lane, a side chat of this thread with your memory. It has ended, and this is all of it, so treat it as something you said and heard yourself.",
      "Where it disagrees with what you knew or planned, what the user said in the lane wins. It is not a new request: the lane already answered it, so carry on with your current work and do not reply to it.",
      "",
      ...lines,
      "</merged_lane>",
    ].join("\n"),
    messageCount: items.filter(
      (item) => item.type === "user_message" || item.type === "assistant_message",
    ).length,
  };
}
