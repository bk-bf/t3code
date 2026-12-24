import type { ThreadLane } from "@t3tools/client-runtime/state/thread-lanes";
import type { ThreadId } from "@t3tools/contracts";

import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

export const laneOfRow = (row: MessagesTimelineRow | undefined): ThreadId | undefined =>
  row?.kind === "message" ? row.projectedItem?.item.lane?.threadId : undefined;

export function arrangeLaneRows(
  rows: MessagesTimelineRow[],
  lanes: ReadonlyArray<ThreadLane>,
  expandedLaneIds: ReadonlySet<ThreadId>,
): MessagesTimelineRow[] {
  if (lanes.length === 0) return rows;
  const messageCounts = new Map<ThreadId, number>();
  const lastRowIds = new Map<ThreadId, string>();
  for (const row of rows) {
    const threadId = laneOfRow(row);
    if (threadId === undefined) continue;
    messageCounts.set(threadId, (messageCounts.get(threadId) ?? 0) + 1);
    lastRowIds.set(threadId, row.id);
  }
  if (messageCounts.size === 0) return rows;

  const laneById = new Map(lanes.map((lane) => [lane.threadId, lane]));
  const started = new Set<ThreadId>();
  return rows.flatMap((row, index): MessagesTimelineRow[] => {
    const threadId = laneOfRow(row);
    const lane = threadId === undefined ? undefined : laneById.get(threadId);
    if (threadId === undefined || lane === undefined) return [row];
    const expanded = lane.open || expandedLaneIds.has(threadId);
    const arranged: MessagesTimelineRow[] = [];
    if (!started.has(threadId)) {
      started.add(threadId);
      arranged.push({
        kind: "lane",
        id: `lane-start:${threadId}`,
        createdAt: row.createdAt,
        lane,
        messageCount: messageCounts.get(threadId) ?? 0,
        expanded,
        divided: rows[index - 1]?.kind === "message",
      });
    }
    if (!expanded) return arranged;
    arranged.push(row);
    if (lane.open && lane.status === "running" && lastRowIds.get(threadId) === row.id) {
      arranged.push({
        kind: "lane-working",
        id: `lane-working:${threadId}`,
        createdAt: row.createdAt,
      });
    }
    if (!lane.open && lastRowIds.get(threadId) === row.id) {
      arranged.push({
        kind: "lane-end",
        id: `lane-end:${threadId}`,
        createdAt: row.createdAt,
        title: lane.title,
      });
    }
    return arranged;
  });
}
