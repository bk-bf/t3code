import type { RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2ThreadProjection,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

import { isScheduledFreshRun } from "../contextBoundary.ts";

export interface RoutineTurn {
  readonly runId: RunId;
  readonly sessionStartedAtMs: number;
}

export function routineTurn(
  run: OrchestrationV2Run,
  providerThread: Pick<OrchestrationV2ProviderThread, "firstRunOrdinal">,
  { runs, turnItems }: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems">,
): RoutineTurn | undefined {
  const first =
    runs.find((candidate) => candidate.ordinal === providerThread.firstRunOrdinal) ?? run;
  if (!isScheduledFreshRun(first, turnItems)) return undefined;
  const prompt = turnItems.find(
    (item) =>
      item.type === "user_message" && item.runId === first.id && item.scheduledTaskId !== undefined,
  );
  return {
    runId: run.id,
    sessionStartedAtMs: DateTime.toEpochMillis(
      prompt?.startedAt ?? first.startedAt ?? first.requestedAt,
    ),
  };
}
