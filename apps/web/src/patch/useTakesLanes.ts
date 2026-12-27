import type { ThreadOutline } from "@t3tools/client-runtime/state/models";
import { threadTakesLanes } from "@t3tools/client-runtime/state/thread-lanes";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { useThreadStructureValue } from "../state/entities";
import { selectStopRequestedRunIds } from "../components/chat/threadSelections";

/** Whether a message to the chat's busy agent opens a lane, which it no longer does once Stop is asked. */
export function useTakesLanes(input: {
  readonly enabled: boolean;
  readonly projection: ThreadOutline | null;
  readonly activeRunId: RunId | null | undefined;
  readonly threadRef: ScopedThreadRef | null;
}): boolean {
  const unlessStopped = input.enabled && threadTakesLanes(input.projection, input.activeRunId);
  const stopRequestedRunIds = useThreadStructureValue(
    unlessStopped ? input.threadRef : null,
    selectStopRequestedRunIds,
  );
  return (
    unlessStopped && !(input.activeRunId != null && stopRequestedRunIds.includes(input.activeRunId))
  );
}
