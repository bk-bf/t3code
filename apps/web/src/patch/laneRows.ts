import type { ThreadLane } from "@t3tools/client-runtime/state/thread-lanes";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";

import type { MessagesTimelineRow } from "../components/chat/MessagesTimeline.logic";

export type LaneRow =
  | {
      kind: "lane";
      id: string;
      createdAt: string | null;
      lane: ThreadLane;
      messageCount: number;
      expanded: boolean;
      divided: boolean;
    }
  | {
      kind: "lane-working";
      id: string;
      createdAt: string | null;
    }
  | {
      kind: "lane-end";
      id: string;
      createdAt: string | null;
      title: string;
    };

export function isLaneRowUnchanged(a: LaneRow, b: LaneRow): boolean {
  if (a.kind === "lane-end") return a.title === (b as typeof a).title;
  if (a.kind === "lane-working") return true;
  const other = b as typeof a;
  return (
    a.lane === other.lane &&
    a.messageCount === other.messageCount &&
    a.expanded === other.expanded &&
    a.divided === other.divided
  );
}

export const laneOfRow = (row: MessagesTimelineRow | undefined): ThreadId | undefined =>
  row?.kind === "message" ? row.projectedItem?.item.lane?.threadId : undefined;

type MessageRow = Extract<MessagesTimelineRow, { kind: "message" }>;

function markRowOnce(mark: Partial<MessageRow>) {
  const markedRows = new WeakMap<MessagesTimelineRow, MessagesTimelineRow>();
  return (row: MessagesTimelineRow): MessagesTimelineRow => {
    if (row.kind !== "message") return row;
    const known = markedRows.get(row);
    if (known !== undefined) return known;
    const marked = { ...row, ...mark };
    markedRows.set(row, marked);
    return marked;
  };
}

const unfoldedRow = markRowOnce({ inUnfoldedLane: true });
const laneNamingRow = markRowOnce({ namesLane: true });

const ATTACHED_ROW_KINDS: ReadonlySet<MessagesTimelineRow["kind"]> = new Set([
  "assistant-meta",
  "viewed-images",
  "work-toggle",
]);

function placeLaneMessagesByTime(rows: MessagesTimelineRow[]): MessagesTimelineRow[] {
  const placed: MessagesTimelineRow[] = [];
  let moved = false;
  for (const row of rows) {
    let target = placed.length;
    if (laneOfRow(row) !== undefined && row.createdAt !== null) {
      for (let index = placed.length - 1; index >= 0; index -= 1) {
        const earlier = placed[index]!;
        if (ATTACHED_ROW_KINDS.has(earlier.kind)) continue;
        if (earlier.createdAt === null || earlier.createdAt <= row.createdAt) break;
        target = index;
      }
    }
    if (target < placed.length) moved = true;
    placed.splice(target, 0, row);
  }
  return moved ? placed : rows;
}

export function arrangeLaneRows(
  copiedRows: MessagesTimelineRow[],
  lanes: ReadonlyArray<ThreadLane>,
  expandedLaneIds: ReadonlySet<ThreadId>,
): MessagesTimelineRow[] {
  if (lanes.length === 0) return copiedRows;
  const rows = placeLaneMessagesByTime(copiedRows);
  const laneRows = new Map<ThreadId, MessagesTimelineRow[]>();
  for (const row of rows) {
    const threadId = laneOfRow(row);
    if (threadId === undefined) continue;
    const known = laneRows.get(threadId);
    if (known === undefined) laneRows.set(threadId, [row]);
    else known.push(row);
  }
  if (laneRows.size === 0) return rows;

  const laneById = new Map(lanes.map((lane) => [lane.threadId, lane]));
  let laneAbove: ThreadId | undefined;
  return rows.flatMap((row, index): MessagesTimelineRow[] => {
    const threadId = laneOfRow(row);
    const startsRun = row.kind === "message" && threadId !== laneAbove;
    if (row.kind === "message") laneAbove = threadId;
    const lane = threadId === undefined ? undefined : laneById.get(threadId);
    if (threadId === undefined) return [row];
    const openRow = startsRun ? laneNamingRow(row) : row;
    if (lane === undefined) return [openRow];
    const messages = laneRows.get(threadId) ?? [row];
    const { createdAt } = row;
    if (lane.open && !lane.merged) {
      return lane.status === "running" && messages.at(-1) === row
        ? [openRow, { kind: "lane-working", id: `lane-working:${threadId}`, createdAt }]
        : [openRow];
    }
    if (messages[0] !== row) return [];
    const expanded = expandedLaneIds.has(threadId);
    const start: MessagesTimelineRow = {
      kind: "lane",
      id: `lane-start:${threadId}`,
      createdAt,
      lane,
      messageCount: messages.length,
      expanded,
      divided: rows[index - 1]?.kind === "message",
    };
    if (!expanded) return [start];
    return [
      start,
      ...messages.map(unfoldedRow),
      { kind: "lane-end", id: `lane-end:${threadId}`, createdAt, title: lane.title },
    ];
  });
}
