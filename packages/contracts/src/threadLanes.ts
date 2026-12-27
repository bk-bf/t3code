import * as Schema from "effect/Schema";
import { IsoDateTime, NonNegativeInt } from "./baseSchemas.ts";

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
