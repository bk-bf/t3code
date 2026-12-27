import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import { ChevronDownIcon } from "lucide-react";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { use } from "react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { useQuietThreadShellSelector } from "../state/entities";
import { buildThreadRouteParams } from "../threadRoutes";
import { formatDayAwareTimestamp } from "../timestampFormat";
import { PULL_REQUEST_STATE_PRESENTATION } from "../components/pullRequest/pullRequestIcons";
import { LaneIcon } from "./lanePresentation";
import { laneOfRow } from "./laneRows";
import { TimelineRowCtx, type TimelineRow } from "../components/chat/timelineRowContext";

const { Icon: MergedIcon, toneClassName: mergedToneClassName } =
  PULL_REQUEST_STATE_PRESENTATION.merged;

function useOpenLane() {
  const { activeThreadEnvironmentId } = use(TimelineRowCtx);
  const navigate = useNavigate();
  return (threadId: ThreadId) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(activeThreadEnvironmentId, threadId)),
    });
}

function LaneTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "lane" }> }) {
  const { timestampFormat, onToggleLane } = use(TimelineRowCtx);
  const gt = useGT();
  const m = useMessages();
  const { lane, messageCount, expanded } = row;
  const time = formatDayAwareTimestamp(
    lane.mergedAt ?? lane.openedAt,
    timestampFormat,
    undefined,
    undefined,
    m,
  );
  return (
    <div className={cn(row.divided && "border-t border-border pt-1")}>
      <button
        type="button"
        data-lane-start={lane.threadId}
        data-scroll-anchor-ignore
        aria-expanded={expanded}
        onClick={() => onToggleLane(lane.threadId)}
        className="flex w-full min-w-0 cursor-pointer select-none items-center gap-2 rounded-md py-1 text-start text-xs text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
      >
        <MergedIcon aria-hidden className={cn("size-3.5 shrink-0", mergedToneClassName)} />
        <span
          className="min-w-0 truncate font-medium text-foreground/80"
          dir={textDirection(lane.title)}
        >
          {lane.title}
        </span>
        <span className="shrink-0 tabular-nums">
          {gt`Merged ${{ time }}`}
          <span className="max-sm:hidden">
            {" · "}
            {gt`${plural(
              { count: messageCount },
              {
                one: part`${{ count: messageCount }} message`,
                other: part`${{ count: messageCount }} messages`,
              },
            )}`}
          </span>
        </span>
        <span className="flex-1" />
        <ChevronDownIcon
          aria-hidden
          className={cn("size-3.5 shrink-0 transition-transform", !expanded && "-rotate-90")}
        />
      </button>
    </div>
  );
}

function LaneWorkingTimelineRow() {
  return (
    <p className="ps-1 text-sm text-muted-foreground">
      <T>Working…</T>
    </p>
  );
}

function LaneEndTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "lane-end" }> }) {
  return (
    <div
      data-lane-end
      className="flex min-w-0 items-center gap-2 border-b border-border py-1.5 text-xs text-muted-foreground"
    >
      <MergedIcon aria-hidden className={cn("size-3.5 shrink-0", mergedToneClassName)} />
      <span
        className="min-w-0 truncate font-medium text-foreground/80"
        dir={textDirection(row.title)}
      >
        {row.title}
      </span>
      <span className="shrink-0">
        <T context="closes the messages of a merged side chat">End of lane</T>
      </span>
    </div>
  );
}

const selectTitle = (shell: { readonly title: string } | null) => shell?.title ?? null;

function LaneChip({ threadId, end }: { readonly threadId: ThreadId; readonly end: boolean }) {
  const { activeThreadEnvironmentId } = use(TimelineRowCtx);
  const gt = useGT();
  const openLane = useOpenLane();
  const title =
    useQuietThreadShellSelector(scopeThreadRef(activeThreadEnvironmentId, threadId), selectTitle) ??
    gt({ context: "a side chat that merges back" })`Lane`;
  return (
    <div className={cn("flex pb-1", end ? "justify-end" : "justify-start")}>
      <button
        type="button"
        data-lane-chip={threadId}
        onClick={() => openLane(threadId)}
        className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-full border border-border px-2 py-0.5 text-2xs text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70 sm:max-w-[80%]"
      >
        <LaneIcon aria-hidden className="size-3 shrink-0" />
        <span className="truncate" dir={textDirection(title)}>
          {title}
        </span>
      </button>
    </div>
  );
}

export const laneRowClassName = (row: TimelineRow) =>
  row.kind === "message" && row.inUnfoldedLane ? "border-s-2 border-foreground/20 ps-3" : null;

/** What lanes add to a timeline row: the chip above a lane's message, and the rows of their own. */
export function LaneRowContent({ row }: { row: TimelineRow }) {
  switch (row.kind) {
    case "message": {
      const threadId = row.namesLane ? laneOfRow(row) : undefined;
      return threadId === undefined ? null : (
        <LaneChip threadId={threadId} end={row.message.role === "user"} />
      );
    }
    case "lane":
      return <LaneTimelineRow row={row} />;
    case "lane-working":
      return <LaneWorkingTimelineRow />;
    case "lane-end":
      return <LaneEndTimelineRow row={row} />;
    default:
      return null;
  }
}
