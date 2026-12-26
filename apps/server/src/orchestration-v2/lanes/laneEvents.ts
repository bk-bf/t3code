import type { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { makeAsyncRotatingFileSink } from "@t3tools/shared/logging";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";
import type { TurnTokens } from "./turnTokens.ts";

export const LANE_EVENTS_FILE = "lane-events.ndjson";
const LANE_EVENTS_VERSION = 1;
/** A lane step this slow is worth a line of its own. */
export const SLOW_LANE_STEP_MS = 5_000;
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
  | "wake"
  | "release"
  | "watch";

export const TOOL_ITEM_TYPES: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "dynamic_tool",
  "subagent",
  "todo_list",
]);

/** Items the agent itself makes. T3 adds others to a turn, such as handoffs and checkpoints. */
export const isAgentStep = (type: OrchestrationV2TurnItem["type"]) =>
  TOOL_ITEM_TYPES.has(type) ||
  type === "assistant_message" ||
  type === "reasoning" ||
  type === "proposed_plan" ||
  type === "approval_request" ||
  type === "user_input_request";

/** Who or what a turn of an ordinary chat started for. */
export type TurnTrigger =
  | "user"
  | "agent"
  | "lane_message"
  | "lane_report"
  | "lane_left"
  | "report"
  | "scheduled"
  | "command"
  | "continuation"
  | "server"
  | "provider"
  | "none";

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
    | {
        readonly event: "rerouted";
        readonly mainRunMs: number | null;
        readonly savingFiles: boolean;
      }
    | { readonly event: "opened"; readonly openedBy: string; readonly openMs: number | null }
    | { readonly event: "lane_run_started" }
    | {
        readonly event: "first_step";
        readonly step: OrchestrationV2TurnItem["type"];
        readonly messageToFirstStepMs: number;
      }
    | { readonly event: "compaction_started"; readonly afterFirstStep: boolean }
    | {
        readonly event: "compacted";
        readonly status: "completed" | "failed";
        readonly durationMs: number;
        readonly beforeTokens: number | null;
        readonly afterTokens: number | null;
        readonly afterFirstStep: boolean;
      }
    | { readonly event: "first_output"; readonly messageToFirstOutputMs: number }
    | {
        readonly event: "finished";
        readonly messageToFinishMs: number;
        readonly inputTokens: number | null;
        readonly cachedInputTokens: number | null;
        readonly outputTokens: number | null;
        readonly tokens: TurnTokens | null;
      }
    | {
        readonly event: "collapse_queued";
        readonly throughRunOrdinal: number;
        readonly messageCount: number;
        readonly characters: number;
        readonly finishToQueuedMs: number;
        readonly inTimeOrder: boolean;
        /** Messages the lane holds that are not in the merged text. */
        readonly missingMessageCount: number;
        /** The lane's messages without a row in the main chat, and whether the rest stand in order. */
        readonly uncopiedMessageCount: number;
        readonly copiesInOrder: boolean;
        readonly slowestCopyMs: number;
      }
    | { readonly event: "collapse_held"; readonly waitingFor: "request" | "background_work" }
    | {
        readonly event: "collapse_delivered";
        readonly throughRunOrdinal: number;
        readonly messageCount: number;
        readonly parts: number;
        readonly characters: number;
        readonly estimatedTokens: number;
        readonly route: string;
        readonly finishToDeliveredMs: number;
        readonly queuedToDeliveredMs: number;
      }
    | { readonly event: "collapse_restored"; readonly throughRunOrdinal: number }
    | { readonly event: "collapse_kept"; readonly throughRunOrdinal: number }
    | {
        readonly event: "collapse_dropped";
        readonly throughRunOrdinal: number;
        readonly messageCount: number;
      }
    | { readonly event: "slow_step"; readonly step: "route" | "sync"; readonly durationMs: number }
    | {
        readonly event: "turn_started";
        readonly trigger: TurnTrigger;
        readonly requestToStartMs: number;
      }
    | {
        readonly event: "turn_ended";
        readonly status: OrchestrationV2Run["status"];
        readonly reason: string | null;
        readonly tokens: TurnTokens | null;
      }
    /** A tool call of the main agent ended while a merge was waiting. At most one a minute. */
    | {
        readonly event: "main_step";
        readonly takesMerges: boolean;
        /** When the call ended; the event itself comes later while writes are queued. */
        readonly endedAt: string;
      }
    /** A lane is its main chat's own agent, so it has nothing to tell it. */
    | { readonly event: "message_to_main"; readonly refused: boolean }
    | { readonly event: "message_waiting"; readonly delivery: "queued" | "steered" }
    | {
        readonly event: "message_settled";
        readonly delivery: "queued" | "steered";
        readonly answered: boolean;
        readonly status: OrchestrationV2Run["status"];
        readonly reason: string | null;
        readonly messageToFirstOutputMs: number | null;
      }
    | {
        readonly event: "server_started" | "alive";
        readonly lanesEnabled: boolean;
        readonly lanes: number;
        readonly mergesQueued: number;
      }
    | { readonly event: "server_stopped" }
    | {
        readonly event: "failed";
        readonly stage: LaneFailureStage;
        readonly reason: string;
        readonly tokens?: TurnTokens | null;
      }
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
