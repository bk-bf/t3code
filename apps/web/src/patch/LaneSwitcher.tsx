import type { ThreadLane } from "@t3tools/client-runtime/state/thread-lanes";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react";
import { MessageSquareIcon, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

import { textDirection } from "~/textDirection";
import { LaneIcon, laneStatusLabel } from "./lanePresentation";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { ThreadDetailsControl } from "../components/chat/ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS,
} from "../components/chat/threadDetailsPanelStyles";
import { ThreadRelationshipIcon } from "../components/chat/ThreadRelationshipIcon";

function LaneSwitcherRow(props: {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly icon: LucideIcon;
  readonly status: string | null;
  readonly trailing: string;
  readonly current: boolean;
  readonly action?: ReactNode;
  readonly onOpen: (threadId: ThreadId) => void;
}) {
  const split = props.action != null;
  const control = (
    <SharedTooltipTrigger
      side="left"
      label={props.title}
      render={
        <ThreadDetailsControl
          size="sm"
          variant="ghost"
          part={split ? "primary" : "row"}
          current={props.current}
          data-lane-switcher-row={props.threadId}
          onClick={() => {
            if (!props.current) props.onOpen(props.threadId);
          }}
        />
      }
    >
      <ThreadRelationshipIcon fallbackIcon={props.icon} status={props.status} />
      <span
        className="min-w-0 flex-1 truncate text-left text-sm font-medium leading-4 text-foreground/85"
        dir={textDirection(props.title)}
      >
        {props.title}
      </span>
      <span className="shrink-0 text-2xs text-muted-foreground">{props.trailing}</span>
    </SharedTooltipTrigger>
  );
  return (
    <li className="group relative flex h-8 items-center rounded-lg">
      {split ? (
        <div className={THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS}>
          {control}
          <span aria-hidden="true" className={THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS} />
          {props.action}
        </div>
      ) : (
        control
      )}
    </li>
  );
}

export function LaneSwitcher(props: {
  readonly main: {
    readonly threadId: ThreadId;
    readonly title: string;
    readonly status: string | null;
  };
  readonly lanes: ReadonlyArray<ThreadLane>;
  readonly currentThreadId: ThreadId;
  readonly mainAction?: ReactNode;
  readonly onOpen: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <ul className="flex flex-col" data-lane-switcher>
      <LaneSwitcherRow
        threadId={props.main.threadId}
        title={props.main.title}
        icon={MessageSquareIcon}
        status={props.main.status}
        trailing={gt({ context: "the main chat of a list of lanes" })`Main`}
        current={props.main.threadId === props.currentThreadId}
        action={props.mainAction}
        onOpen={props.onOpen}
      />
      <li>
        <ul className="ms-[1.1rem] flex flex-col border-s border-border ps-1">
          {props.lanes.map((lane) => (
            <LaneSwitcherRow
              key={lane.threadId}
              threadId={lane.threadId}
              title={lane.title}
              icon={LaneIcon}
              status={lane.status}
              trailing={
                lane.open ? laneStatusLabel(lane.status, m) : gt({ context: "lane status" })`Merged`
              }
              current={lane.threadId === props.currentThreadId}
              onOpen={props.onOpen}
            />
          ))}
        </ul>
      </li>
    </ul>
  );
}
