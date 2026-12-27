import * as Schema from "effect/Schema";
import { CommandId, IsoDateTime, NonNegativeInt, ThreadId } from "./baseSchemas.ts";

/**
 * Beta: a side chat that answers for a busy thread and merges back into it. The run ordinals are
 * the lane's own; 0 means none.
 */
export const OrchestrationV2ThreadLane = Schema.Struct({
  status: Schema.Literals(["open", "collapsed"]),
  openedAt: IsoDateTime,
  collapsedAt: Schema.NullOr(IsoDateTime),
  collapsedThroughRunOrdinal: NonNegativeInt,
  /** Up to here the parent's agent has the lane in its memory. */
  deliveredThroughRunOrdinal: NonNegativeInt,
});
export type OrchestrationV2ThreadLane = typeof OrchestrationV2ThreadLane.Type;

export const ThreadLaneUpdateCommand = Schema.Struct({
  type: Schema.Literal("thread.lane.update"),
  commandId: CommandId,
  threadId: ThreadId,
  change: Schema.Union([
    Schema.Struct({ type: Schema.Literal("open") }),
    Schema.Struct({
      type: Schema.Literals(["collapse", "delivered"]),
      throughRunOrdinal: NonNegativeInt,
    }),
  ]),
});
