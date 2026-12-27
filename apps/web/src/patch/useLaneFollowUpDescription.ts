import { useGT } from "gt-react";

import { useScopedSettings } from "../components/settings/useScopedSettings";

/** Replaces the follow-up setting's description where a queued follow-up opens a lane. */
export function useLaneFollowUpDescription(modifierLabel: string) {
  const settings = useScopedSettings();
  const gt = useGT();
  if (!settings.lanesEnabled) return {};
  return {
    description:
      settings.sendShortcut === "mod-enter-multiline"
        ? gt`Queue follow-ups while the agent runs or steer the current run. A queued follow-up opens a lane. Press ${{ modifier: modifierLabel }} + Enter for single-line prompts or ${{ modifier: modifierLabel }} + Shift + Enter for multiline prompts to do the opposite for one message.`
        : settings.sendShortcut === "mod-enter"
          ? gt`Queue follow-ups while the agent runs or steer the current run. A queued follow-up opens a lane. Press ${{ modifier: modifierLabel }} + Shift + Enter to do the opposite for one message.`
          : gt`Queue follow-ups while the agent runs or steer the current run. A queued follow-up opens a lane. Press ${{ modifier: modifierLabel }} + Enter to do the opposite for one message.`,
  };
}
