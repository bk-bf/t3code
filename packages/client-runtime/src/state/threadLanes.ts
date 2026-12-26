import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { copySorted } from "@t3tools/shared/Array";

export interface ThreadLane {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly open: boolean;
  readonly merged: boolean;
  readonly status: string;
  readonly openedAt: string;
  readonly mergedAt: string | null;
}

export function threadLanes(
  children: ReadonlyArray<
    Pick<
      OrchestrationV2ThreadShell,
      "id" | "title" | "lineage" | "status" | "activityRunStatus" | "archivedAt"
    >
  >,
): ReadonlyArray<ThreadLane> {
  const lanes = children.flatMap((thread): ReadonlyArray<ThreadLane> => {
    const lane = thread.lineage.lane;
    if (lane === undefined) return [];
    return [
      {
        threadId: thread.id,
        title: thread.title,
        open: lane.status === "open" && thread.archivedAt === null,
        merged: lane.collapsedThroughRunOrdinal > 0,
        status: thread.activityRunStatus ?? thread.status,
        openedAt: lane.openedAt,
        mergedAt: lane.collapsedAt,
      },
    ];
  });
  return copySorted(lanes, (left, right) => left.openedAt.localeCompare(right.openedAt));
}

export function sameLane(left: ThreadLane, right: ThreadLane): boolean {
  return (
    left.threadId === right.threadId &&
    left.title === right.title &&
    left.open === right.open &&
    left.merged === right.merged &&
    left.status === right.status &&
    left.openedAt === right.openedAt &&
    left.mergedAt === right.mergedAt
  );
}

export function switcherLanes(
  lanes: ReadonlyArray<ThreadLane>,
  currentThreadId: ThreadId,
): ReadonlyArray<ThreadLane> {
  return lanes.filter((lane) => lane.open || lane.threadId === currentThreadId);
}
