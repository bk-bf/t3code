import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { part, plural, useGT } from "gt-react";
import { CornerDownRightIcon, MessageCircleQuestionMarkIcon } from "lucide-react";
import type { ReactNode } from "react";

import { useOpenLaneCount } from "./lanes";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";

/** Null without open lanes, so a line of the row can leave the badge's place out. */
export function useLanesBadge(threadRef: ScopedThreadRef): ReactNode {
  const gt = useGT();
  const openLanes = useOpenLaneCount(threadRef);
  if (openLanes === 0) return null;
  const label = gt`${plural(
    { count: openLanes },
    {
      one: part`${{ count: openLanes }} lane open`,
      other: part`${{ count: openLanes }} lanes open`,
    },
  )}`;
  return (
    <SharedTooltipTrigger
      render={
        <span
          role="img"
          data-lane-count={openLanes}
          aria-label={label}
          className="inline-flex shrink-0 items-center gap-1 text-secondary-label text-xs"
        />
      }
      side="top"
      label={label}
    >
      <CornerDownRightIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
      {openLanes}
    </SharedTooltipTrigger>
  );
}

export const withLanesBadge = (subagentsBadge: ReactNode, lanesBadge: ReactNode): ReactNode =>
  lanesBadge === null ? (
    subagentsBadge
  ) : (
    <>
      {subagentsBadge}
      {lanesBadge}
    </>
  );

export function UserTasksBadge({ count: userTasks }: { readonly count: number }) {
  const gt = useGT();
  if (userTasks === 0) return null;
  const label = gt`${plural(
    { count: userTasks },
    {
      one: part`${{ count: userTasks }} task for you`,
      other: part`${{ count: userTasks }} tasks for you`,
    },
  )}`;
  return (
    <SharedTooltipTrigger
      render={
        <span
          role="img"
          data-user-task-count={userTasks}
          aria-label={label}
          className="inline-flex shrink-0 items-center gap-1 text-xs text-primary tabular-nums"
        />
      }
      side="top"
      label={label}
    >
      <MessageCircleQuestionMarkIcon aria-hidden className="size-3.5 shrink-0" />
      {userTasks}
    </SharedTooltipTrigger>
  );
}
