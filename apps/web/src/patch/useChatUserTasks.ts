import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { isOpenUserTask } from "@t3tools/contracts/userTasks";
import * as DateTime from "effect/DateTime";

import {
  useQuietThreadProjection,
  useQuietThreadShellSelector,
  useThreadStatus,
  useThreadUpdatedAt,
} from "../state/entities";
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

const selectSummaryTime = (shell: EnvironmentThreadShell | null) =>
  shell === null ? 0 : DateTime.toEpochMillis(shell.source.updatedAt);

type LoadedTasks = Pick<OrchestrationV2AppThread, "userTasks"> | null;

/** The summary's tasks until the chat itself is live, or was saved no earlier than the summary. */
export function currentUserTasks(input: {
  readonly summary: ReadonlyArray<ListedUserTask> | null;
  readonly summaryTime: number;
  readonly loaded: LoadedTasks;
  readonly loadedTime: number;
  readonly live: boolean;
}): ReadonlyArray<ListedUserTask> {
  const { summary, summaryTime, loaded, loadedTime, live } = input;
  if (summary !== null && (loaded === null || (!live && loadedTime < summaryTime))) return summary;
  return loaded?.userTasks?.filter(isOpenUserTask) ?? [];
}

function useCurrentUserTasks(ref: ScopedThreadRef | null, loaded: LoadedTasks) {
  const live = useThreadStatus(ref) === "live";
  // Both times move with every streamed message, so a live chat does not read them.
  const undecidedRef = live || loaded === null ? null : ref;
  const loadedAt = useThreadUpdatedAt(undecidedRef);
  return currentUserTasks({
    summary: useQuietThreadShellSelector(ref, selectSummaryTasks),
    summaryTime: useQuietThreadShellSelector(undecidedRef, selectSummaryTime),
    loaded,
    loadedTime: loadedAt === null ? 0 : DateTime.toEpochMillis(loadedAt),
    live,
  });
}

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
