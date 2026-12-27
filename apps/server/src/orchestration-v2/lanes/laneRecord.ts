import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThreadLineage } from "@t3tools/contracts/orchestrationV2";
import type { OrchestrationV2ThreadLane } from "@t3tools/contracts/threadLanes";
import * as DateTime from "effect/DateTime";

export type LaneChange =
  | { readonly type: "open" }
  | { readonly type: "collapse" | "delivered"; readonly throughRunOrdinal: number };

export const openLane = (now: DateTime.Utc): OrchestrationV2ThreadLane => ({
  status: "open",
  openedAt: DateTime.formatIso(now),
  collapsedAt: null,
  collapsedThroughRunOrdinal: 0,
  deliveredThroughRunOrdinal: 0,
});

/** Undefined when nothing changes, so a repeated command writes no event. */
export function changeLane(
  lane: OrchestrationV2ThreadLane,
  change: LaneChange,
  now: DateTime.Utc,
): OrchestrationV2ThreadLane | undefined {
  switch (change.type) {
    case "open":
      return lane.status === "open" ? undefined : { ...lane, status: "open" };
    case "collapse":
      return change.throughRunOrdinal <= lane.collapsedThroughRunOrdinal
        ? undefined
        : {
            ...lane,
            status: "collapsed",
            collapsedAt: DateTime.formatIso(now),
            collapsedThroughRunOrdinal: change.throughRunOrdinal,
          };
    case "delivered":
      return change.throughRunOrdinal <= lane.deliveredThroughRunOrdinal
        ? undefined
        : { ...lane, deliveredThroughRunOrdinal: change.throughRunOrdinal };
  }
}

export const LANE_PREFIX = "lane:";
export const LEFT_WORK_PREFIX = "message:lane-left:";
export const KEPT_WORK_PREFIX = `${LEFT_WORK_PREFIX}kept:`;

/** Derived, so a resent message finds the lane it already opened. */
export const laneThreadIdFor = (messageId: MessageId) =>
  ThreadId.make(`${LANE_PREFIX}${messageId}`);
export const laneMessageIdFor = (messageId: MessageId) =>
  MessageId.make(`${LANE_PREFIX}${messageId}`);
/** The parent chat already holds the original of such a message. */
export const isRoutedLaneMessage = (messageId: MessageId) => messageId.startsWith(LANE_PREFIX);

export const isLaneOf = (
  lineage: OrchestrationV2AppThreadLineage | undefined,
  parentThreadId: ThreadId,
) => lineage?.lane !== undefined && lineage.parentThreadId === parentThreadId;
