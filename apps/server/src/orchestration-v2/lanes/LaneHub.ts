import type { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";

import type { LaneEvent } from "./laneEvents.ts";
import type { RoutineTurn } from "./routineTurn.ts";

/** Claude Code moves one hook text over about 10,000 characters to a file the agent never opens. */
const LANE_PART_MAX_CHARS = 9_000;

export interface LaneMerge {
  readonly laneThreadId: ThreadId;
  readonly parentThreadId: ThreadId;
  readonly throughRunOrdinal: number;
  readonly text: string;
  readonly messageCount: number;
  /** The lane named work that only the main chat can do. */
  readonly leavesWork: boolean;
  readonly openedAtMs: number;
  readonly finishedAtMs: number;
  readonly queuedAtMs: number;
}

export type LaneDeliveryRoute = "tool_step" | "turn_start";

export interface LaneListener {
  readonly event: (event: LaneEvent) => void;
  readonly delivered: (
    merge: LaneMerge,
    route: LaneDeliveryRoute,
    handed: { readonly parts: number; readonly characters: number },
  ) => void;
  readonly dropped: (merge: LaneMerge) => void;
}

interface QueuedMerge {
  readonly merge: LaneMerge;
  readonly parts: ReadonlyArray<string>;
  next: number;
  /** Counted as the text leaves, so it can be held against what the lane put in. */
  handed: number;
}

export interface LaneTake {
  readonly text: string;
  readonly delivered: () => void;
  readonly restore: () => void;
}

function splitLaneText(text: string, maxChars: number): ReadonlyArray<string> {
  const parts: Array<string> = [];
  let start = 0;
  while (text.length - start > maxChars) {
    const newline = text.lastIndexOf("\n", start + maxChars);
    let end = newline > start + maxChars / 2 ? newline + 1 : start + maxChars;
    const last = text.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end--;
    parts.push(text.slice(start, end));
    start = end;
  }
  parts.push(text.slice(start));
  return parts;
}

/**
 * Collapsed lanes wait here for their parent's agent. In memory only: the lane's record on its
 * thread says what was delivered, and the reactor queues the rest again after a restart.
 */
export function makeLaneHub() {
  const queues = new Map<ThreadId, Array<QueuedMerge>>();
  const taken = new Map<ThreadId, number>();
  const routines = new Map<ThreadId, RoutineTurn>();
  const routedAtMs = new Map<MessageId, number>();
  const routedMessages = new Set<MessageId>();
  const midTurnTakers = new Set<ThreadId>();
  let listener: LaneListener | undefined;
  let backlog: Array<(attached: LaneListener) => void> = [];

  const notify = (send: (attached: LaneListener) => void) => {
    if (listener !== undefined) send(listener);
    else if (backlog.length < 1_000) backlog.push(send);
  };
  const isKept = (merge: LaneMerge) => {
    const routine = routines.get(merge.parentThreadId);
    return routine !== undefined && merge.openedAtMs < routine.sessionStartedAtMs;
  };
  const reportKept = (merge: LaneMerge) => {
    if (!isKept(merge)) return;
    const { laneThreadId, parentThreadId: mainThreadId, throughRunOrdinal } = merge;
    const mainRunId = routines.get(mainThreadId)!.runId;
    notify((attached) =>
      attached.event({
        event: "collapse_kept",
        laneThreadId,
        mainThreadId,
        mainRunId,
        throughRunOrdinal,
      }),
    );
  };
  const ready = (parentThreadId: ThreadId) =>
    (queues.get(parentThreadId) ?? []).filter(({ merge }) => !isKept(merge));
  const takeReady = (parentThreadId: ThreadId) => {
    const entries = ready(parentThreadId);
    for (const entry of entries) drop(parentThreadId, entry);
    return entries;
  };
  const restorer = (parentThreadId: ThreadId, entries: ReadonlyArray<QueuedMerge>) => {
    let restored = false;
    return () => {
      if (restored) return;
      restored = true;
      queues.set(parentThreadId, [...entries, ...(queues.get(parentThreadId) ?? [])]);
      for (const { merge } of entries)
        notify((attached) =>
          attached.event({
            event: "collapse_restored",
            laneThreadId: merge.laneThreadId,
            mainThreadId: merge.parentThreadId,
            throughRunOrdinal: merge.throughRunOrdinal,
          }),
        );
    };
  };
  const drop = (parentThreadId: ThreadId, entry: QueuedMerge) => {
    const rest = (queues.get(parentThreadId) ?? []).filter((candidate) => candidate !== entry);
    if (rest.length === 0) queues.delete(parentThreadId);
    else queues.set(parentThreadId, rest);
  };
  const partText = (entry: QueuedMerge, index: number) =>
    entry.parts.length === 1
      ? entry.parts[index]!
      : `[Merged lane ${entry.merge.laneThreadId}, part ${index + 1} of ${entry.parts.length}]\n${entry.parts[index]!}`;

  return {
    routed: (messageId: MessageId, atMs: number) => {
      routedAtMs.set(messageId, atMs);
    },
    /** The main chat keeps the original of a message a lane took. */
    routedFrom: (messageId: MessageId) => {
      if (routedMessages.size >= 1_000) routedMessages.clear();
      routedMessages.add(messageId);
    },
    notRouted: (messageId: MessageId) => {
      routedMessages.delete(messageId);
    },
    wasRouted: (messageId: MessageId) => routedMessages.has(messageId),
    /** Whether this thread's agent has asked for merges between its tool calls. */
    takesMidTurn: (threadId: ThreadId) => midTurnTakers.has(threadId),
    size: () => [...queues.values()].reduce((sum, queue) => sum + queue.length, 0),
    takeRoutedAt: (messageId: MessageId) => {
      const atMs = routedAtMs.get(messageId);
      routedAtMs.delete(messageId);
      return atMs;
    },
    record: (event: LaneEvent) => notify((attached) => attached.event(event)),
    /** False when this part of the lane is already queued or taken. */
    put: (merge: LaneMerge): boolean => {
      if (merge.throughRunOrdinal <= (taken.get(merge.laneThreadId) ?? 0)) return false;
      taken.set(merge.laneThreadId, merge.throughRunOrdinal);
      const queue = queues.get(merge.parentThreadId) ?? [];
      queue.push({
        merge,
        parts: splitLaneText(merge.text, LANE_PART_MAX_CHARS - 200),
        next: 0,
        handed: 0,
      });
      queues.set(merge.parentThreadId, queue);
      return true;
    },
    startTurn: (parentThreadId: ThreadId, routine: RoutineTurn | undefined) => {
      const isNew = routines.get(parentThreadId)?.runId !== routine?.runId;
      if (routine === undefined) routines.delete(parentThreadId);
      else routines.set(parentThreadId, routine);
      if (isNew) for (const { merge } of queues.get(parentThreadId) ?? []) reportKept(merge);
    },
    isKept,
    reportKept,
    has: (parentThreadId: ThreadId) => ready(parentThreadId).length > 0,
    waitingWork: (parentThreadId: ThreadId): LaneMerge | undefined =>
      queues.get(parentThreadId)?.findLast(({ merge }) => merge.leavesWork)?.merge,
    /** One hook answer's worth, for an agent in the middle of a turn. */
    takePart: (parentThreadId: ThreadId): string | undefined => {
      midTurnTakers.add(parentThreadId);
      const entry = ready(parentThreadId)[0];
      if (entry === undefined) return undefined;
      const text = partText(entry, entry.next);
      entry.handed += entry.parts[entry.next]!.length;
      entry.next++;
      if (entry.next === entry.parts.length) {
        drop(parentThreadId, entry);
        notify((attached) =>
          attached.delivered(entry.merge, "tool_step", {
            parts: entry.parts.length,
            characters: entry.handed,
          }),
        );
      }
      return text;
    },
    /** Everything left, for the start of a turn, which can still fail. */
    takeAll: (parentThreadId: ThreadId): LaneTake | undefined => {
      const entries = takeReady(parentThreadId);
      if (entries.length === 0) return undefined;
      return {
        text: entries
          .flatMap((entry) =>
            entry.next === 0
              ? [entry.merge.text]
              : entry.parts
                  .slice(entry.next)
                  .map((_, offset) => partText(entry, entry.next + offset)),
          )
          .join("\n\n"),
        delivered: () => {
          for (const entry of entries) {
            const rest = entry.parts.slice(entry.next).reduce((sum, part) => sum + part.length, 0);
            notify((attached) =>
              attached.delivered(entry.merge, "turn_start", {
                parts: entry.parts.length,
                characters: entry.handed + rest,
              }),
            );
          }
        },
        restore: restorer(parentThreadId, entries),
      };
    },
    dropAll: (parentThreadId: ThreadId): LaneTake | undefined => {
      const entries = takeReady(parentThreadId);
      if (entries.length === 0) return undefined;
      return {
        text: "",
        delivered: () => {
          for (const { merge } of entries) notify((attached) => attached.dropped(merge));
        },
        restore: restorer(parentThreadId, entries),
      };
    },
    attach: (attached: LaneListener) => {
      listener = attached;
      const waiting = backlog;
      backlog = [];
      for (const send of waiting) send(attached);
      return () => {
        if (listener === attached) listener = undefined;
      };
    },
  };
}

/** One per process: the dispatcher, the provider sessions and the reactor all reach the same queue. */
export const LaneHub = Context.Reference<ReturnType<typeof makeLaneHub>>(
  "t3/orchestration-v2/lanes/LaneHub",
  { defaultValue: makeLaneHub },
);
