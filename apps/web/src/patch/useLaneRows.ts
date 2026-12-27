import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useState } from "react";

import type { TimelineEntry } from "../session-logic";
import { useTimelineLanes } from "./lanes";
import { arrangeLaneRows } from "./laneRows";
import type { MessagesTimelineRow } from "../components/chat/MessagesTimeline.logic";

/** Folds the lanes of a chat into its timeline, and keeps which of them are unfolded. */
export function useLaneRows(input: {
  readonly rows: MessagesTimelineRow[];
  readonly identity: string;
  readonly rememberedLaneIds: ReadonlySet<ThreadId> | undefined;
  readonly threadRef: ScopedThreadRef | null;
  readonly timelineEntries: ReadonlyArray<TimelineEntry>;
  /** The entry find or a citation shows; the lane around it unfolds. */
  readonly revealedEntryId: string | undefined;
  readonly preserveDisclosurePosition: (anchorKey: string) => void;
}) {
  const { rows, identity, rememberedLaneIds, timelineEntries, revealedEntryId } = input;
  const [expanded, setExpanded] = useState(() => ({
    identity,
    laneIds: rememberedLaneIds ?? new Set<ThreadId>(),
  }));
  let expandedLaneIds = expanded.laneIds;
  if (expanded.identity !== identity) {
    expandedLaneIds = rememberedLaneIds ?? new Set<ThreadId>();
    setExpanded({ identity, laneIds: expandedLaneIds });
  }
  const lanes = useTimelineLanes(input.threadRef);
  const [revealedFor, setRevealedFor] = useState<string | undefined>();
  if (revealedFor !== revealedEntryId) {
    setRevealedFor(revealedEntryId);
    const entry =
      revealedEntryId === undefined || lanes.length === 0
        ? undefined
        : timelineEntries.find((candidate) => candidate.id === revealedEntryId);
    const laneId = entry?.kind === "message" ? entry.projectedItem?.item.lane?.threadId : undefined;
    if (laneId !== undefined) {
      setExpanded((current) => ({ ...current, laneIds: new Set(current.laneIds).add(laneId) }));
    }
  }
  const onToggleLane = (threadId: ThreadId) => {
    input.preserveDisclosurePosition(`lane-start:${threadId}`);
    setExpanded((current) => {
      const laneIds = new Set(current.laneIds);
      if (!laneIds.delete(threadId)) laneIds.add(threadId);
      return { ...current, laneIds };
    });
  };
  return { rows: arrangeLaneRows(rows, lanes, expandedLaneIds), expandedLaneIds, onToggleLane };
}
