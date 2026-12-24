import { describe, expect, it } from "vite-plus/test";

import { resolveFollowUpBehavior, resolveLaneDispatchMode } from "./laneDispatch";

const dispatch = (
  laneToggled: boolean,
  alternateModifier: boolean,
  overrides: { running?: boolean; opensLanes?: boolean } = {},
) => {
  const opensLanes = overrides.opensLanes ?? true;
  return resolveLaneDispatchMode({
    running: overrides.running ?? true,
    alternateModifier,
    canSteer: true,
    opensLanes,
    activeTurnDefault: resolveFollowUpBehavior({
      approvalPending: false,
      laneToggled: opensLanes && laneToggled,
      setting: "steer",
    }),
  });
};

describe("lane dispatch", () => {
  it("steers with the toggle off and opens a lane with it on, and the shortcut does the opposite", () => {
    expect(dispatch(false, false)).toBe("steer");
    expect(dispatch(false, true)).toBe("lane");
    expect(dispatch(true, false)).toBe("lane");
    expect(dispatch(true, true)).toBe("steer");
  });

  it("sends normally to an idle chat", () => {
    expect(dispatch(true, false, { running: false })).toBe("auto");
  });

  it("keeps steer and queue where no lane can open", () => {
    expect(dispatch(true, false, { opensLanes: false })).toBe("steer");
    expect(dispatch(false, true, { opensLanes: false })).toBe("queue");
  });
});
