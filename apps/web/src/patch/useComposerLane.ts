import { isSlashCommand } from "@t3tools/shared/composerTrigger";

import { useLaneToggleStore } from "./laneToggleStore";
import {
  type FollowUpBehavior,
  resolveFollowUpBehavior,
  resolveLaneDispatchMode,
} from "./laneDispatch";

/** The composer's lane toggle, and where a send goes while the agent's messages can open lanes. */
export function useComposerLane(input: {
  readonly threadKey: string;
  readonly takesLanes: boolean;
  readonly prompt: string;
}) {
  const { threadKey } = input;
  const opensLanes = input.takesLanes && !isSlashCommand({ text: input.prompt, attachments: [] });
  const toggled = useLaneToggleStore((state) => state.onByThreadKey[threadKey] === true);
  const toggleLane = useLaneToggleStore((state) => state.toggle);
  return {
    opensLanes,
    toggled,
    toggle: () => toggleLane(threadKey),
    followUpBehavior: (setting: FollowUpBehavior) =>
      resolveFollowUpBehavior({ laneToggled: opensLanes && toggled, setting }),
    resolveDispatchMode: (
      send: Omit<Parameters<typeof resolveLaneDispatchMode>[0], "opensLanes">,
    ) => resolveLaneDispatchMode({ ...send, opensLanes }),
  };
}
