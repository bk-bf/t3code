import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

/** The caller as the parent of a task that may run in another project of this environment. */
export const taskParent = Effect.fnUntraced(function* <
  Caller extends { readonly thread: OrchestrationV2AppThread },
  E,
>(
  caller: Caller,
  projectId: ProjectId | undefined,
  requireProject: (projectId: ProjectId) => Effect.Effect<{ readonly id: ProjectId }, E>,
) {
  if (projectId === undefined || projectId === caller.thread.projectId) {
    return { parent: caller, childProjectId: undefined };
  }
  if (caller.thread.linkOrigin !== undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        "Work started through a linked environment runs its tasks in its own project. Omit target.projectId.",
    });
  }
  const childProjectId = (yield* requireProject(projectId)).id;
  return {
    parent: {
      ...caller,
      thread: { ...caller.thread, projectId: childProjectId, branch: null, worktreePath: null },
    },
    childProjectId,
  };
});
