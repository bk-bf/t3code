import type { MessageId, RunId, ThreadId } from "@t3tools/contracts";
import { makeAsyncRotatingFileSink } from "@t3tools/shared/logging";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";

export const LANE_EVENTS_FILE = "lane-events.ndjson";
const LANE_EVENTS_VERSION = 1;
const LANE_EVENTS_MAX_BYTES = 10 * 1024 * 1024;
const LANE_EVENTS_MAX_FILES = 20;

export type LaneFailureStage =
  | "route"
  | "open"
  | "send"
  | "record"
  | "run"
  | "mirror"
  | "collapse"
  | "deliver"
  | "watch";

interface LaneEventIds {
  readonly laneThreadId?: ThreadId | null;
  readonly mainThreadId?: ThreadId | null;
  readonly laneRunId?: RunId | null;
  readonly mainRunId?: RunId | null;
  readonly messageId?: MessageId | null;
  readonly provider?: string | null;
  readonly model?: string | null;
}

export type LaneEvent = LaneEventIds &
  (
    | { readonly event: "rerouted"; readonly mainRunMs: number | null }
    | { readonly event: "opened"; readonly openedBy: string; readonly openMs: number | null }
    | { readonly event: "first_output"; readonly messageToFirstOutputMs: number }
    | {
        readonly event: "finished";
        readonly messageToFinishMs: number;
        readonly inputTokens: number | null;
        readonly cachedInputTokens: number | null;
        readonly outputTokens: number | null;
      }
    | {
        readonly event: "collapse_queued";
        readonly throughRunOrdinal: number;
        readonly messageCount: number;
        readonly characters: number;
        readonly finishToQueuedMs: number;
        readonly inTimeOrder: boolean;
      }
    | {
        readonly event: "collapse_delivered";
        readonly throughRunOrdinal: number;
        readonly messageCount: number;
        readonly parts: number;
        readonly route: string;
        readonly finishToDeliveredMs: number;
        readonly queuedToDeliveredMs: number;
      }
    | { readonly event: "failed"; readonly stage: LaneFailureStage; readonly reason: string }
    | {
        readonly event: "lanes_off_answer";
        readonly delivery: "queued" | "steered";
        readonly answered: boolean;
        readonly messageToFirstOutputMs: number | null;
      }
  );

const MAX_CAUSE_DEPTH = 6;

/** Tags and error names only: a message can quote what the user wrote. */
export function laneFailureReason(cause: unknown): string {
  const names: Array<string> = [];
  let current = cause;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current != null; depth++) {
    if (typeof current !== "object") break;
    const { _tag, name, reasons, error, defect, cause: inner } = current as Record<string, unknown>;
    if (Array.isArray(reasons)) {
      current = reasons[0];
      continue;
    }
    const label = typeof _tag === "string" ? _tag : typeof name === "string" ? name : undefined;
    if (label !== undefined && label !== "Fail" && label !== "Die") names.push(label);
    current = error ?? defect ?? inner;
  }
  return names.length === 0 ? "unknown" : names.join(" < ");
}

const encodeLine = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export const makeLaneEventLog = Effect.gen(function* () {
  const { serverTracePath } = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const filePath = path.join(path.dirname(serverTracePath), LANE_EVENTS_FILE);
  const unavailable = Effect.logWarning("lane event log unavailable", { filePath });
  const sink = yield* makeAsyncRotatingFileSink({
    filePath,
    maxBytes: LANE_EVENTS_MAX_BYTES,
    maxFiles: LANE_EVENTS_MAX_FILES,
  }).pipe(Effect.catchCause(() => Effect.as(unavailable, undefined)));
  return (time: DateTime.Utc, { event, ...fields }: LaneEvent) =>
    sink === undefined
      ? Effect.void
      : encodeLine({
          v: LANE_EVENTS_VERSION,
          time: DateTime.formatIso(time),
          event,
          ...fields,
        }).pipe(
          Effect.flatMap((line) => sink.write(`${line}\n`)),
          Effect.catchCause(() => unavailable),
        );
});
