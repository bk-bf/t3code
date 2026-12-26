import type { RunAttemptId, RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";

import type { ProjectionStoreV2Shape } from "../ProjectionStore.ts";

export interface TokenCounts {
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly uncachedInputTokens: number;
  readonly outputTokens: number;
}

export interface TurnTokens extends TokenCounts {
  readonly calls: number;
  readonly complete: boolean;
  readonly other: TokenCounts | null;
}

export const LANE_TEXT_CHARS_PER_TOKEN = 2;

const counts = (usage: {
  readonly inputTokens?: number | undefined;
  readonly outputTokens?: number | undefined;
  readonly cachedInputTokens?: number | undefined;
  readonly cacheCreationTokens?: number | undefined;
}): TokenCounts => {
  const cacheReadTokens = usage.cachedInputTokens ?? 0;
  const cacheWriteTokens = usage.cacheCreationTokens ?? 0;
  return {
    cacheReadTokens,
    cacheWriteTokens,
    uncachedInputTokens: Math.max(0, (usage.inputTokens ?? 0) - cacheReadTokens - cacheWriteTokens),
    outputTokens: usage.outputTokens ?? 0,
  };
};

const add = (left: TokenCounts, right: TokenCounts): TokenCounts => ({
  cacheReadTokens: left.cacheReadTokens + right.cacheReadTokens,
  cacheWriteTokens: left.cacheWriteTokens + right.cacheWriteTokens,
  uncachedInputTokens: left.uncachedInputTokens + right.uncachedInputTokens,
  outputTokens: left.outputTokens + right.outputTokens,
});

export function sumTurnTokens(
  turns: ReadonlyArray<Pick<OrchestrationV2ProviderTurn, "turnTokenUsage">>,
): TurnTokens | null {
  const usages = turns.flatMap((turn) => turn.turnTokenUsage ?? []);
  if (usages.length === 0) return null;
  const others = usages.flatMap((usage) => usage.otherUsage ?? []);
  return {
    ...usages.map(counts).reduce(add),
    calls: usages.reduce((sum, usage) => sum + (usage.modelCalls ?? 0), 0),
    complete:
      usages.length === turns.length && usages.every((usage) => usage.usageStatus === "complete"),
    other: others.length === 0 ? null : others.map(counts).reduce(add),
  };
}

export const makeTurnTokenReader = (
  projections: Pick<ProjectionStoreV2Shape, "getThreadRecords">,
) => {
  const attempts = new Map<RunId, Set<RunAttemptId>>();
  const seen = (run: OrchestrationV2Run) => {
    const known = attempts.get(run.id) ?? new Set<RunAttemptId>();
    if (run.activeAttemptId !== null) known.add(run.activeAttemptId);
    return known;
  };
  return {
    see: (run: OrchestrationV2Run) => {
      attempts.set(run.id, seen(run));
    },
    take: Effect.fn("lanes.turnTokens.take")(function* (run: OrchestrationV2Run) {
      const providerTurnAttemptIds = [...seen(run)];
      attempts.delete(run.id);
      const { providerTurns } = yield* projections.getThreadRecords(
        run.threadId,
        ["providerTurns"],
        { providerTurnAttemptIds },
      );
      return sumTurnTokens(providerTurns);
    }),
  };
};
