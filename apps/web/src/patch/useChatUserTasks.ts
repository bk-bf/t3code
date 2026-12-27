import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { isOpenUserTask, type UserTask } from "@t3tools/contracts/userTasks";

import { useQuietThreadProjection, useQuietThreadShellSelector } from "../state/entities";
import type { UserTaskSections } from "./ThreadDetailsUserTasks";

const selectOpenUserTaskCount = (shell: EnvironmentThreadShell | null) =>
  shell?.openUserTaskCount ?? 0;

/** The open tasks of a chat, and for a helper chat those of the chat it works for. */
export function useChatUserTasks(input: {
  readonly thread: Pick<OrchestrationV2AppThread, "lineage"> | null | undefined;
  readonly parentRef: ScopedThreadRef | null;
  readonly parentTitle: string | null;
  readonly tasks: ReadonlyArray<UserTask> | undefined;
}) {
  const lineage = input.thread?.lineage;
  const parentRef =
    lineage?.sideChat === true || lineage?.relationshipToParent === "subagent"
      ? input.parentRef
      : null;
  const parentCount = useQuietThreadShellSelector(parentRef, selectOpenUserTaskCount);
  const parentProjection = useQuietThreadProjection(parentCount === 0 ? null : parentRef);
  const parentTasks = parentProjection?.projection.thread.userTasks ?? [];
  const parentTaskIds = new Set(parentTasks.map((task) => task.id));
  const sections: Omit<UserTaskSections, "onAnswerUserTask"> = {
    userTasks: (input.tasks ?? []).filter(
      (task) => isOpenUserTask(task) && !parentTaskIds.has(task.id),
    ),
    parentUserTasks:
      parentRef === null
        ? null
        : {
            threadRef: parentRef,
            title: input.parentTitle,
            tasks: parentTasks.filter(isOpenUserTask),
          },
  };
  return { parentCount, sections };
}
