import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { copySorted } from "@t3tools/shared/Array";
import * as Atom from "effect/reactivity/Atom";

import { parseThreadKey, threadKey } from "./entities.ts";
import type { ThreadOutline } from "./models.ts";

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

const EMPTY_LANES: ReadonlyArray<ThreadLane> = Object.freeze([]);

export function createLaneAtoms(
  sideChatsByParentAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<ReadonlyMap<ThreadId, ReadonlyArray<OrchestrationV2ThreadShell>>>,
) {
  const lanesAtomFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    let previous: ReadonlyArray<ThreadLane> = EMPTY_LANES;
    return Atom.make((get) => {
      const sideChats = get(sideChatsByParentAtom(ref)).get(ref.threadId);
      const next = sideChats === undefined ? EMPTY_LANES : threadLanes(sideChats);
      if (
        previous.length === next.length &&
        previous.every((lane, index) => sameLane(lane, next[index]!))
      ) {
        return previous;
      }
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-lanes:${key}`));
  });
  const openLaneCountAtomFamily = Atom.family((key: string) => {
    const lanes = lanesAtomFamily(key);
    return Atom.make((get) => get(lanes).filter((lane) => lane.open).length).pipe(
      Atom.withLabel(`environment-open-lane-count:${key}`),
    );
  });
  return {
    lanesAtom: (ref: ScopedThreadRef) => lanesAtomFamily(threadKey(ref)),
    openLaneCountAtom: (ref: ScopedThreadRef) => openLaneCountAtomFamily(threadKey(ref)),
  };
}

export function threadTakesLanes(
  projection: Pick<ThreadOutline, "thread" | "runs" | "providerTurns"> | null,
  activeRunId: RunId | null | undefined,
): boolean {
  if (projection === null || projection.thread.lineage.sideChat === true) return false;
  const run = projection.runs.find((candidate) => candidate.id === activeRunId);
  if (run === undefined) return false;
  return (
    run.status === "starting" ||
    (run.status === "running" &&
      projection.providerTurns.some(
        (turn) => turn.status === "running" && turn.runAttemptId === run.activeAttemptId,
      ))
  );
}
