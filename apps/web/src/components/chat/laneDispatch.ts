import {
  resolveComposerDispatchMode,
  type ComposerDispatchMode,
} from "@t3tools/client-runtime/state/composer-dispatch";

export type LaneDispatchMode = ComposerDispatchMode | "lane";
export type FollowUpBehavior = "queue" | "steer";

export function resolveFollowUpBehavior(input: {
  readonly approvalPending: boolean;
  readonly laneToggled: boolean;
  readonly setting: FollowUpBehavior;
}): FollowUpBehavior {
  if (input.approvalPending) return "steer";
  return input.laneToggled ? "queue" : input.setting;
}

export function resolveLaneDispatchMode(input: {
  readonly running: boolean;
  readonly alternateModifier: boolean;
  readonly activeTurnDefault: FollowUpBehavior;
  readonly canSteer: boolean;
  readonly opensLanes: boolean;
}): LaneDispatchMode {
  const { opensLanes, ...rest } = input;
  const mode = resolveComposerDispatchMode(rest);
  return mode === "queue" && opensLanes ? "lane" : mode;
}
