import { useNavigate } from "@tanstack/react-router";
import {
  ArrowRightIcon,
  ChevronDownIcon,
  CornerDownRightIcon,
  GitMergeIcon,
  MessageSquareIcon,
} from "lucide-react";
import { useSyncExternalStore, type ReactNode } from "react";

import { ThreadDetailsControl } from "~/components/chat/ThreadDetailsControl";
import { ThreadRelationshipIcon } from "~/components/chat/ThreadRelationshipIcon";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { cn } from "~/lib/utils";

import { ENVIRONMENT_ID } from "./fakeEnvironment";
import {
  LANES,
  THREAD_TITLES,
  laneById,
  laneOfItem,
  openLanesOf,
  type Lane,
  type LaneState,
} from "./scenario";
import { VARIANT } from "./variant";

export const LaneIcon = CornerDownRightIcon;

const STATE_LABEL: Record<LaneState, string> = {
  working: "Working",
  replied: "Replied",
  merged: "Merged",
};
const STATE_DOT: Record<LaneState, string> = {
  working: "bg-info",
  replied: "bg-success",
  merged: "bg-violet-500",
};
const STATE_RAIL: Record<LaneState, string> = {
  working: "border-info/55",
  replied: "border-success/55",
  merged: "border-violet-500/45",
};

const clock = (iso: string) =>
  new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

function useOpenLane() {
  const navigate = useNavigate();
  return (threadId: string) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId },
    });
}

export function LanesBadge(props: { readonly threadId: string }) {
  const lanes = openLanesOf(props.threadId);
  if (lanes.length === 0) return null;
  const replied = lanes.filter((lane) => lane.state === "replied").length;
  const label = `${lanes.length} ${lanes.length === 1 ? "lane" : "lanes"} open${
    replied > 0 ? `, ${replied} replied` : ""
  }`;
  const quiet = "inline-flex shrink-0 items-center gap-1 text-secondary-label text-xs";
  const icon = <LaneIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />;
  const body =
    VARIANT.indicator === "pips" ? (
      <>
        {icon}
        <span className="inline-flex items-center gap-[3px]">
          {lanes.slice(0, 4).map((lane) => (
            <span key={lane.id} className={cn("size-1.5 rounded-full", STATE_DOT[lane.state])} />
          ))}
        </span>
        {lanes.length > 4 ? `+${lanes.length - 4}` : null}
      </>
    ) : VARIANT.indicator === "pill" && replied > 0 ? (
      <>
        <LaneIcon aria-hidden className="size-3 shrink-0" />
        {lanes.length}
      </>
    ) : (
      <>
        {icon}
        {lanes.length}
      </>
    );
  return (
    <SharedTooltipTrigger
      render={
        <span
          role="img"
          aria-label={label}
          data-lanes-badge
          className={
            VARIANT.indicator === "pill" && replied > 0
              ? "inline-flex h-4 shrink-0 items-center gap-0.5 rounded-full bg-success/16 px-1.5 font-medium text-success-foreground text-xs"
              : quiet
          }
        />
      }
      side="top"
      label={label}
    >
      {body}
    </SharedTooltipTrigger>
  );
}

function LineageRow(props: {
  readonly threadId: string;
  readonly title: string;
  readonly state: LaneState | "main";
  readonly current: boolean;
  readonly trailing: string;
}) {
  const open = useOpenLane();
  return (
    <li
      className="group relative flex h-8 items-center rounded-lg"
      data-lane-row={props.threadId}
      aria-current={props.current ? "true" : undefined}
    >
      <ThreadDetailsControl
        size="sm"
        variant="ghost"
        part="row"
        className={props.current ? "!bg-black/[0.055] dark:!bg-white/[0.09]" : undefined}
        onClick={() => {
          if (!props.current) open(props.threadId);
        }}
      >
        {props.state === "main" ? (
          <MessageSquareIcon className="size-4 shrink-0 text-muted-foreground" />
        ) : (
          <ThreadRelationshipIcon
            fallbackIcon={LaneIcon}
            status={props.state === "working" ? "running" : "completed"}
          />
        )}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-left text-sm font-medium leading-4 text-foreground/85">
            {props.title}
          </span>
        </span>
        <span className="shrink-0 text-2xs text-muted-foreground">{props.trailing}</span>
      </ThreadDetailsControl>
    </li>
  );
}

export const lineageShowsLanes = (threadId: string) =>
  openLanesOf(laneById(threadId)?.parent ?? threadId).length > 0;

export function LaneLineageRows(props: { readonly threadId: string }) {
  const parent = laneById(props.threadId)?.parent ?? props.threadId;
  const lanes = openLanesOf(parent);
  if (lanes.length === 0) return null;
  const laneRows = lanes
    .filter((lane) => VARIANT.lineage === "switcher" || lane.id !== props.threadId)
    .map((lane) => (
      <LineageRow
        key={lane.id}
        threadId={lane.id}
        title={lane.title}
        state={lane.state}
        current={lane.id === props.threadId}
        trailing={STATE_LABEL[lane.state]}
      />
    ));
  if (VARIANT.lineage === "rows") {
    return <ul className="m-0 list-none p-0">{laneRows}</ul>;
  }
  return (
    <ul className="m-0 list-none p-0" data-lane-switcher>
      <LineageRow
        threadId={parent}
        title={THREAD_TITLES.get(parent) ?? "Main chat"}
        state="main"
        current={parent === props.threadId}
        trailing="Main"
      />
      <li>
        <ul className="m-0 ms-[1.1rem] list-none border-s border-border p-0 ps-1">{laneRows}</ul>
      </li>
    </ul>
  );
}

let expandedLanes: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
function toggleLane(id: string) {
  const next = new Set(expandedLanes);
  if (!next.delete(id)) next.add(id);
  expandedLanes = next;
  for (const listener of listeners) listener();
}

interface LaneRowInfo {
  readonly lane: Lane;
  readonly laneStart: boolean;
  readonly laneEnd: boolean;
  readonly segmentStart: boolean;
  readonly segmentEnd: boolean;
}
type Row = { readonly id: string; readonly kind: string; readonly message?: { readonly id: string } };

let rowInfo = new Map<string, LaneRowInfo>();
const rowLane = (row: Row) => (row.message ? laneOfItem(row.message.id) : undefined);

export function arrangeLaneRows<R extends Row>(rows: ReadonlyArray<R>, threadKey: string) {
  const lanes = LANES.filter((lane) => threadKey.endsWith(lane.parent));
  const active = (row: R) => {
    const lane = rowLane(row);
    return lane && lanes.includes(lane) ? lane : undefined;
  };
  let ordered = rows;
  if (VARIANT.branch === "card" && rows.some((row) => active(row))) {
    const grouped: R[] = [];
    const placed = new Set<Lane>();
    for (const row of rows) {
      const lane = active(row);
      if (!lane) grouped.push(row);
      else if (!placed.has(lane)) {
        placed.add(lane);
        grouped.push(...rows.filter((candidate) => active(candidate) === lane));
      }
    }
    ordered = grouped;
  }
  const next = new Map<string, LaneRowInfo>();
  const first = new Map<Lane, number>();
  const last = new Map<Lane, number>();
  ordered.forEach((row, index) => {
    const lane = active(row);
    if (!lane) return;
    if (!first.has(lane)) first.set(lane, index);
    last.set(lane, index);
  });
  ordered.forEach((row, index) => {
    const lane = active(row);
    if (!lane) return;
    next.set(row.id, {
      lane,
      laneStart: first.get(lane) === index,
      laneEnd: last.get(lane) === index,
      segmentStart: index === 0 || active(ordered[index - 1]!) !== lane,
      segmentEnd: index === ordered.length - 1 || active(ordered[index + 1]!) !== lane,
    });
  });
  rowInfo = next;
  return ordered;
}

function LaneHeader(props: {
  readonly lane: Lane;
  readonly continued: boolean;
  readonly expanded: boolean;
}) {
  const { lane } = props;
  const open = useOpenLane();
  const merged = lane.state === "merged";
  const isExpanded = props.expanded;
  const Icon = merged ? GitMergeIcon : LaneIcon;
  return (
    <button
      type="button"
      data-lane-header={lane.id}
      onClick={() => (merged ? toggleLane(lane.id) : open(lane.id))}
      className="group/lane flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-md py-1 text-left text-muted-foreground text-xs outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70"
    >
      <Icon
        aria-hidden
        className={cn(
          "size-3.5 shrink-0",
          merged ? "text-violet-600 dark:text-violet-300/90" : "text-icon-muted",
        )}
      />
      <span className="min-w-0 truncate font-medium text-foreground/80">{lane.title}</span>
      <span className="shrink-0 tabular-nums">
        {merged ? (
          <>
            Merged {clock(lane.mergedAt!)}
            <span className="max-sm:hidden"> · {lane.messages} messages</span>
          </>
        ) : props.continued
          ? (
          "continued"
        ) : (
          `${STATE_LABEL[lane.state]} · ${clock(lane.openedAt)}`
        )}
      </span>
      <span className="flex-1" />
      {merged ? (
        <ChevronDownIcon
          aria-hidden
          className={cn("size-3.5 shrink-0 transition-transform", !isExpanded && "-rotate-90")}
        />
      ) : (
        <span className="inline-flex shrink-0 items-center gap-1 opacity-70 group-hover/lane:opacity-100">
          Open
          <ArrowRightIcon aria-hidden className="size-3" />
        </span>
      )}
    </button>
  );
}

function LaneChip(props: { readonly lane: Lane; readonly end: boolean }) {
  return (
    <div className={cn("flex pb-1", props.end ? "justify-end" : "justify-start")}>
      <span className="inline-flex max-w-full items-center gap-1 rounded-full border border-border px-2 py-0.5 text-2xs text-muted-foreground">
        <LaneIcon aria-hidden className="size-3 shrink-0" />
        <span className="truncate">{props.lane.title}</span>
      </span>
    </div>
  );
}

export function LaneRowFrame(props: {
  readonly row: Row & { readonly message?: { readonly id: string; readonly role?: string } };
  readonly children: ReactNode;
}) {
  const open = useSyncExternalStore(subscribe, () => expandedLanes);
  const info = rowInfo.get(props.row.id);
  if (!info) return props.children;
  const { lane } = info;
  const merged = lane.state === "merged";
  const collapsed = merged && !open.has(lane.id);
  const variant = VARIANT.branch;
  if (collapsed && !info.laneStart) return null;

  const showHeader = variant === "tag" ? info.laneStart : info.segmentStart;
  const header = showHeader ? <LaneHeader lane={lane} continued={!info.laneStart} expanded={!collapsed} /> : null;
  const body = collapsed ? null : (
    <>
      {props.children}
      {lane.state === "working" && info.laneEnd ? (
        <div className="pb-4 text-muted-foreground text-sm">Working…</div>
      ) : null}
    </>
  );

  if (variant === "rail") {
    return (
      <div
        data-lane-frame={lane.id}
        className={cn("ms-1.5 border-s-2 ps-4", STATE_RAIL[lane.state], collapsed && "mb-4")}
      >
        {header ? <div className={collapsed ? undefined : "pb-2"}>{header}</div> : null}
        {body}
      </div>
    );
  }
  if (variant === "card") {
    return (
      <div
        data-lane-frame={lane.id}
        className={cn(
          "border-border border-x bg-black/[0.02] px-3 dark:bg-white/[0.03]",
          info.segmentStart && "rounded-t-xl border-t pt-1.5",
          (info.segmentEnd || collapsed) && "mb-4 rounded-b-xl border-b",
          collapsed && "pb-1.5",
        )}
      >
        {header ? <div className={collapsed ? undefined : "pb-2"}>{header}</div> : null}
        {body}
      </div>
    );
  }
  return (
    <div data-lane-frame={lane.id} className={collapsed ? "pb-4" : undefined}>
      {header ? (
        <div className={cn("border-border border-t pt-1", collapsed ? undefined : "pb-2")}>
          {header}
        </div>
      ) : null}
      {!collapsed && props.row.kind === "message" ? (
        <LaneChip lane={lane} end={props.row.message?.role === "user"} />
      ) : null}
      {body}
    </div>
  );
}
