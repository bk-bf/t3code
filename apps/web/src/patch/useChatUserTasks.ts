import { useAtomValue } from "@effect/atom-react";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { shellSnapshotSequence } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { isOpenUserTask } from "@t3tools/contracts/userTasks";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import { useQuietThreadProjection, useQuietThreadShellSelector } from "../state/entities";
import { environmentShell } from "../state/shell";
import { environmentThreadDetails, environmentThreadShells } from "../state/threads";
import type { ListedUserTask, UserTaskSections } from "./ThreadDetailsUserTasks";

const selectOpenUserTaskCount = (shell: EnvironmentThreadShell | null) =>
  shell?.openUserTaskCount ?? 0;

/** Null from a server that sends only the count. */
const selectSummaryTasks = (
  shell: EnvironmentThreadShell | null,
): ReadonlyArray<ListedUserTask> | null => {
  const tasks = shell?.source.openUserTasks;
  return tasks !== undefined && tasks.length === (shell?.openUserTaskCount ?? 0) ? tasks : null;
};

const NOT_AHEAD_ATOM = Atom.make(false);

/**
 * Whether the summary has later tasks than the chat's content. Only the event sequences tell: a
 * chat opened again stays "live" until it learns that it is behind, and a task that is added or
 * closed leaves the thread's update time alone.
 */
const summaryIsAheadAtomFamily = Atom.family((key: string) => {
  const ref = parseThreadKey(key);
  return Atom.make((get) => {
    const { data, sequence } = get(environmentThreadDetails.stateAtom(ref));
    const applied = shellSnapshotSequence(get(environmentShell.stateValueAtom(ref.environmentId)));
    if (applied === undefined || applied <= sequence) return false;
    const summary = selectSummaryTasks(get(environmentThreadShells.quietThreadShellAtom(ref)));
    const loaded = Option.getOrNull(data)?.thread.userTasks?.filter(isOpenUserTask) ?? [];
    return (
      summary !== null &&
      (summary.length !== loaded.length ||
        summary.some(({ id, title }, i) => id !== loaded[i]?.id || title !== loaded[i]?.title))
    );
  }).pipe(Atom.withLabel(`web-summary-is-ahead:${key}`));
});

type LoadedTasks = Pick<OrchestrationV2AppThread, "userTasks"> | null;

export function currentUserTasks(input: {
  readonly summary: ReadonlyArray<ListedUserTask> | null;
  readonly summaryIsAhead: boolean;
  readonly loaded: LoadedTasks;
}): ReadonlyArray<ListedUserTask> {
  const { summary, summaryIsAhead, loaded } = input;
  if (summary !== null && (loaded === null || summaryIsAhead)) return summary;
  return loaded?.userTasks?.filter(isOpenUserTask) ?? [];
}

const useCurrentUserTasks = (ref: ScopedThreadRef | null, loaded: LoadedTasks) =>
  currentUserTasks({
    summary: useQuietThreadShellSelector(ref, selectSummaryTasks),
    summaryIsAhead: useAtomValue(
      ref === null || loaded === null ? NOT_AHEAD_ATOM : summaryIsAheadAtomFamily(threadKey(ref)),
    ),
    loaded,
  });

/** The open tasks of a chat, and for a helper chat those of the chat it works for. */
export function useChatUserTasks(input: {
  readonly thread: Pick<OrchestrationV2AppThread, "lineage"> | null | undefined;
  readonly threadRef: ScopedThreadRef | null;
  readonly loaded: LoadedTasks;
  readonly parentRef: ScopedThreadRef | null;
  readonly parentTitle: string | null;
}) {
  const lineage = input.thread?.lineage;
  const parentRef =
    lineage?.sideChat === true || lineage?.relationshipToParent === "subagent"
      ? input.parentRef
      : null;
  const tasks = useCurrentUserTasks(input.threadRef, input.loaded);
  const parentCount = useQuietThreadShellSelector(parentRef, selectOpenUserTaskCount);
  const parentSummary = useQuietThreadShellSelector(parentRef, selectSummaryTasks);
  const parentProjection = useQuietThreadProjection(
    parentCount === 0 || parentSummary !== null ? null : parentRef,
  );
  const parentTasks =
    parentSummary ?? parentProjection?.projection.thread.userTasks?.filter(isOpenUserTask) ?? [];
  const parentTaskIds = new Set(parentTasks.map((task) => task.id));
  const sections: Omit<UserTaskSections, "onAnswerUserTask"> = {
    userTasks: tasks.filter((task) => !parentTaskIds.has(task.id)),
    parentUserTasks:
      parentRef === null
        ? null
        : { threadRef: parentRef, title: input.parentTitle, tasks: parentTasks },
  };
  return { parentCount, sections };
}
