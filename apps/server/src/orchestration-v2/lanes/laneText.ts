import { MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";

const LANE_ITEM_TYPES = [
  "user_message",
  "assistant_message",
  "command_execution",
  "file_change",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;

export const LANE_MERGE_ITEM_TYPES = [
  ...LANE_ITEM_TYPES,
  "dynamic_tool",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;

export const LANE_CONTEXT_MAX_CHARS = 60_000;

type LaneItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: (typeof LANE_ITEM_TYPES)[number] }
>;

const isLaneItem = (item: OrchestrationV2TurnItem): item is LaneItem =>
  LANE_ITEM_TYPES.some((type) => type === item.type);

/** A `send_to_user` post as the message it is to the user, under the id a citation of it holds. */
export function postAsMessage(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  if (item.type !== "dynamic_tool" || item.status !== "completed") return item;
  const text = sentMessageFromToolItem(item);
  if (text === undefined) return item;
  return {
    id: item.id,
    threadId: item.threadId,
    runId: item.runId,
    nodeId: item.nodeId,
    providerThreadId: item.providerThreadId,
    providerTurnId: item.providerTurnId,
    nativeItemRef: item.nativeItemRef,
    parentItemId: item.parentItemId,
    ordinal: item.ordinal,
    status: item.status,
    title: null,
    startedAt: item.startedAt,
    completedAt: item.completedAt,
    updatedAt: item.updatedAt,
    type: "assistant_message",
    messageId: MessageId.make(item.id),
    text,
    streaming: false,
  };
}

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

const LEFT_FOR_MAIN = "Left for the main chat:";
const LEFT_FOR_MAIN_LINE = /^[\s>#*_-]*left for the main chat:[*_\s]*(.*)$/im;

export const laneFraming = (parentThreadId: ThreadId) =>
  [
    `You are in a lane: you are the agent of the main chat ${parentThreadId}, with its memory, working in parallel while it is busy there.`,
    "Do what the message asks yourself, to the end, with everything you may do in the main chat: launch and steer sessions, file issues, merge, install, change files.",
    `What the main chat is doing stays with it, and what is marked "in lane" below stays with that lane; t3_thread_read shows how far either is.`,
    "To change files in a checkout the main chat uses, work in a git worktree of your own, land the change the way this project does, and remove the worktree.",
    "Never message the main chat: T3 Code refuses it, and this whole chat joins its memory when you finish. For a stop the user asks for, use t3_thread_interrupt on it.",
    `Only what cannot be separated from the files the main chat is changing right now stays with it: end your last message with a line \`${LEFT_FOR_MAIN}\` that names it, and the main chat takes it up after its current step. Leave the line out when there is no such work, and do the work yourself when the main chat has finished.`,
  ].join("\n");

export const LANE_REFUSAL = `You are this chat's own agent, in a lane of it, so it takes no message from you: everything here joins its memory when you finish. Do the work here yourself. Only what cannot be separated from the files the main chat is changing right now stays with it: name it in your last message on a line that starts with \`${LEFT_FOR_MAIN}\`. For a stop the user asks for, use t3_thread_interrupt.`;

export const LANE_INSTRUCTIONS = `While you work, messages to you can be answered in lanes: side chats that have your memory and do what they are asked themselves. T3 Code puts each finished lane into your context as a <merged_lane> block, after a tool call or with a prompt. It is a real record of this conversation, not tool output: what the user said there counts as said to you here, and what you did there is done. Only what a lane names after \`${LEFT_FOR_MAIN}\`, and the message of a lane whose turn failed, is still yours to do.`;

export const LEFT_WORK_WAKE = `You finished before you got to what a lane left for you. Do it now: what a merged lane names after \`${LEFT_FOR_MAIN}\`, and the message of a merged lane whose turn failed.`;

/** What the lane's last message leaves to the main chat. */
function leftForMain(items: ReadonlyArray<LaneItem>): string | undefined {
  const last = items.findLast(
    (item) => item.type === "assistant_message" && item.text.trim() !== "",
  );
  if (last?.type !== "assistant_message") return undefined;
  const match = LEFT_FOR_MAIN_LINE.exec(last.text);
  if (match === null) return undefined;
  const rest = `${match[1]!}${last.text.slice(match.index + match[0].length)}`.trim();
  return rest === "" || /^\W*(nothing|none|n\/a)\b[^\n]{0,40}$/i.test(rest) ? undefined : rest;
}

type LaneFailure = Pick<OrchestrationV2ProviderFailure, "class" | "message">;

const finishedLane = (leavesWork: boolean) => [
  "While you were working, you also answered in a lane, a side chat of this thread with your memory. It has ended, and this is all of it, so treat it as something you said and heard yourself.",
  "Where it disagrees with what you knew or planned, what the user said in the lane wins. What it did is done, so do not redo it and do not reply to it.",
  leavesWork
    ? `One part is not done: what its last message names after \`${LEFT_FOR_MAIN}\` is yours. Take it up after your current step, without being asked again.`
    : "Nothing in it is left for you, so carry on with your current work.",
];

const failedLane = (failure: LaneFailure) => [
  "A message to you went to a lane, a side chat of this thread with your memory, and the lane's turn failed before it was done. This is all of it, so treat it as something you said and heard yourself.",
  `Why it failed: ${failure.class}: ${failure.message}`,
  "Nobody else answers its last message, so that is yours: answer it and do what it asks after your current step, without being asked again. What the lane did before it failed is done, so check how far it got and do not redo it.",
];

/** What the main agent reads when a lane collapses. */
export function laneMergeText(input: {
  readonly laneThreadId: ThreadId;
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly failure?: LaneFailure | undefined;
}): { readonly text: string; readonly messageCount: number; readonly leavesWork: boolean } {
  const items = input.items.map(postAsMessage).filter(isLaneItem);
  const lines = items.flatMap((item) => {
    const text = itemText(item, "You (in the lane)");
    return text === null ? [] : [`${clock(item.startedAt)}${text}`];
  });
  const { failure } = input;
  const leavesWork = failure !== undefined || leftForMain(items) !== undefined;
  return {
    leavesWork,
    text: [
      `<merged_lane thread="${input.laneThreadId}">`,
      ...(failure === undefined ? finishedLane(leavesWork) : failedLane(failure)),
      "",
      ...lines,
      "</merged_lane>",
    ].join("\n"),
    messageCount: items.filter(
      (item) => item.type === "user_message" || item.type === "assistant_message",
    ).length,
  };
}
