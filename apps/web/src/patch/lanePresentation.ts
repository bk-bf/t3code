import { msg, useGT } from "gt-react";
import { CornerDownRightIcon } from "lucide-react";

import type { MessageResolver } from "../i18n/messages";
import type { FollowUpBehavior } from "./laneDispatch";
import { threadRelationshipStatusLabel } from "../components/chat/ThreadRelationshipIcon";

export const LaneIcon = CornerDownRightIcon;

export function laneStatusLabel(status: string, resolve: MessageResolver): string {
  if (status === "running") return resolve(msg({ context: "lane status" })`Working`);
  if (status === "completed" || status === "idle") {
    return resolve(msg({ context: "lane status" })`Replied`);
  }
  return threadRelationshipStatusLabel(status, resolve);
}

/** What the send button says while a message to the busy agent opens a lane. */
export function useLaneSendCopy(
  followUpBehavior: FollowUpBehavior,
  isMac: boolean,
  shortcut: string | null,
) {
  const gt = useGT();
  const modifier = isMac ? "⌘" : "Ctrl";
  const steers = followUpBehavior === "steer";
  return {
    label: gt`Send in a lane`,
    tooltip: steers
      ? shortcut
        ? gt`Click to steer, ${{ modifier }}-click or ${{ shortcut }} to open a lane`
        : gt`Click to steer, ${{ modifier }}-click to open a lane`
      : shortcut
        ? gt`Click to open a lane, ${{ modifier }}-click or ${{ shortcut }} to steer`
        : gt`Click to open a lane, ${{ modifier }}-click to steer`,
  };
}
