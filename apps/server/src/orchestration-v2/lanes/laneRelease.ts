import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ServerCommand,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { KeyedLock } from "@t3tools/shared/KeyedLock";
import * as Effect from "effect/Effect";

import type { BackgroundCompactions } from "../BackgroundCompactionService.ts";
import type { ProjectionStoreV2Shape } from "../ProjectionStore.ts";
import { LIVE_RUN_STATUSES } from "./LaneRouter.ts";

/** Closes an idle lane's provider process. False when work in it still needs the process. */
export const makeReleaseFinishedLane = <E, E2>(deps: {
  readonly projections: ProjectionStoreV2Shape;
  readonly threadLocks: Pick<KeyedLock<ThreadId>, "withLock">;
  readonly backgroundCompactions: BackgroundCompactions["Service"];
  readonly sessionHasBackgroundWork: (
    session: OrchestrationV2ThreadProjection["providerSessions"][number],
    providerThreads: OrchestrationV2ThreadProjection["providerThreads"],
    options: { readonly includeDetachedCommands: boolean },
  ) => Effect.Effect<boolean, E>;
  readonly dispatchUnderLock: (command: OrchestrationV2ServerCommand) => Effect.Effect<unknown, E2>;
}) =>
  Effect.fn("Orchestrator.releaseFinishedLane")(
    function* (laneThreadId: ThreadId) {
      const { thread, runs, providerThreads, runtimeRequests } =
        yield* deps.projections.getThreadRecords(laneThreadId, [
          "runs",
          "providerThreads",
          "runtimeRequests",
        ]);
      const last = runs.toSorted((left, right) => left.ordinal - right.ordinal).at(-1);
      if (
        thread.lineage.lane === undefined ||
        thread.deletedAt !== null ||
        last === undefined ||
        runs.some((run) => LIVE_RUN_STATUSES.has(run.status))
      )
        return true;
      if (
        runtimeRequests.some((request) => request.status === "pending") ||
        providerThreads.some((entry) => (entry.pendingBackgroundTasks ?? []).length > 0)
      )
        return false;
      const { providerSessions } = yield* deps.projections.getThreadRecords(laneThreadId, [
        "providerSessions",
      ]);
      let released = true;
      for (const session of providerSessions) {
        // Shared processes unload their threads themselves; only a per-thread process lingers.
        if (
          session.status === "stopped" ||
          session.status === "error" ||
          session.capabilities.sessions.supportsMultipleProviderThreadsPerSession
        )
          continue;
        // A resumed Claude subagent or a command past its wait limit can still report after
        // leaving the roster. A follow-up needs this process for its fork or installed summary.
        // Idle expiry still applies to both.
        if (
          (yield* deps.sessionHasBackgroundWork(session, providerThreads, {
            includeDetachedCommands: true,
          })) ||
          (yield* deps.backgroundCompactions.forFollowUp(session.id, thread.activeProviderThreadId))
        ) {
          released = false;
          continue;
        }
        yield* deps.dispatchUnderLock({
          type: "provider-session.detach",
          commandId: CommandId.make(`command:system:lane-release:${last.id}:${session.id}`),
          threadId: laneThreadId,
          providerSessionId: session.id,
          reason: "Lane finished.",
        });
      }
      return released;
    },
    (effect, threadId) => deps.threadLocks.withLock(threadId, effect),
  );
