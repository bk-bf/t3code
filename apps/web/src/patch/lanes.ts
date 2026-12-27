import { useAtomValue } from "@effect/atom-react";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import type { ThreadLane } from "@t3tools/client-runtime/state/thread-lanes";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";

import { environmentServerConfigsAtom, serverEnvironment } from "../state/server";
import { environmentThreadShells } from "../state/threads";

const NO_LANES: ReadonlyArray<ThreadLane> = [];
const NO_LANES_ATOM = Atom.make(NO_LANES);

const laneMainRefAtomFamily = Atom.family((key: string) => {
  const ref = parseThreadKey(key);
  let main = ref;
  return Atom.make((get) => {
    const lineage = get(environmentThreadShells.quietThreadShellAtom(ref))?.lineage;
    const threadId = (lineage?.lane && lineage.parentThreadId) ?? ref.threadId;
    if (main.threadId !== threadId) main = { environmentId: ref.environmentId, threadId };
    return main;
  }).pipe(Atom.withLabel(`web-lane-main:${key}`));
});

const timelineLanesAtomFamily = Atom.family((key: string) =>
  Atom.make((get) => get(environmentThreadShells.lanesAtom(get(laneMainRefAtomFamily(key))))).pipe(
    Atom.withLabel(`web-timeline-lanes:${key}`),
  ),
);

export function useLaneMainRef(ref: ScopedThreadRef): ScopedThreadRef {
  return useAtomValue(laneMainRefAtomFamily(threadKey(ref)));
}

export function useTimelineLanes(ref: ScopedThreadRef | null): ReadonlyArray<ThreadLane> {
  return useAtomValue(ref === null ? NO_LANES_ATOM : timelineLanesAtomFamily(threadKey(ref)));
}

export function useOpenLaneCount(ref: ScopedThreadRef): number {
  return useAtomValue(environmentThreadShells.openLaneCountAtom(ref));
}

const environmentHasLanesAtom = Atom.family((environmentId: EnvironmentId) => {
  let seen = false;
  return Atom.make((get) => {
    seen ||=
      get(serverEnvironment.settingsValueAtom(environmentId))?.lanesEnabled === true ||
      get(environmentThreadShells.environmentThreadsAtom(environmentId)).some(
        (thread) => thread.lineage.lane !== undefined,
      );
    return seen;
  }).pipe(Atom.keepAlive, Atom.withLabel(`web-environment-has-lanes:${environmentId}`));
});

const environmentIdsWithLanesAtom = Atom.make((get): ReadonlySet<EnvironmentId> => {
  const ids = [...get(environmentServerConfigsAtom).keys()];
  return new Set(ids.filter((environmentId) => get(environmentHasLanesAtom(environmentId))));
}).pipe(Atom.withLabel("web-environment-ids-with-lanes"));

export function useEnvironmentIdsWithLanes(): ReadonlySet<EnvironmentId> {
  return useAtomValue(environmentIdsWithLanesAtom);
}
