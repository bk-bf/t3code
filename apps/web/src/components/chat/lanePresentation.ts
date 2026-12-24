import { msg } from "gt-react";
import { CornerDownRightIcon } from "lucide-react";

import type { MessageResolver } from "../../i18n/messages";
import { threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";

export const LaneIcon = CornerDownRightIcon;

export function laneStatusLabel(status: string, resolve: MessageResolver): string {
  if (status === "running") return resolve(msg({ context: "lane status" })`Working`);
  if (status === "completed" || status === "idle") {
    return resolve(msg({ context: "lane status" })`Replied`);
  }
  return threadRelationshipStatusLabel(status, resolve);
}
