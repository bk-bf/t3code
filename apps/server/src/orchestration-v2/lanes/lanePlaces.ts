// https://github.com/bk-bf/t3code-server/issues/11
import type { RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type { TurnItemPositionStoreV2Shape } from "../TurnItemPositionStore.ts";

export const makeLanePlaces = (
  positions: Pick<TurnItemPositionStoreV2Shape, "allocate">,
  sql: SqlClient.SqlClient,
) => ({
  keep: (input: {
    readonly threadId: ThreadId;
    readonly turnItemId: TurnItemId;
    readonly run: Pick<OrchestrationV2Run, "id" | "ordinal">;
    readonly readAgain: boolean;
  }) =>
    positions.allocate({
      threadId: input.threadId,
      turnItemId: input.turnItemId,
      runId: input.run.id,
      runOrdinal: input.run.ordinal,
      keepExisting: true,
      moveToEnd: input.readAgain,
    }),
  runOf: (threadId: ThreadId, turnItemId: TurnItemId) =>
    sql<{ readonly run_id: RunId }>`
      SELECT run.run_id FROM orchestration_v2_turn_item_positions AS place
      JOIN orchestration_v2_projection_runs AS run
        ON run.thread_id = place.thread_id AND run.ordinal = place.ordinal / 1000000
      WHERE place.thread_id = ${threadId} AND place.turn_item_id = ${turnItemId}
        AND run.status <> 'rolled_back'
    `.pipe(Effect.map((rows) => rows[0]?.run_id)),
});
