import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { switcherLanes, type ThreadLane } from "@t3tools/client-runtime/state/thread-lanes";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2AppThreadLineage,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { buildThreadRouteParams } from "../threadRoutes";
import { PullRequestGlyph } from "../components/pullRequest/pullRequestIcons";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { Spinner } from "../components/ui/spinner";
import { LaneSwitcher } from "./LaneSwitcher";
import { ThreadDetailsControl } from "../components/chat/ThreadDetailsControl";

/** The main chat and the lanes the switcher lists, and which rows it takes over from the lineage. */
export function resolveLaneFamily(input: {
  readonly lanes: ReadonlyArray<ThreadLane>;
  readonly mainRef: ScopedThreadRef;
  readonly currentThreadId: ThreadId;
  readonly shells: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly isHidden: (threadId: ThreadId) => boolean;
}) {
  const { mainRef } = input;
  const lanes = switcherLanes(input.lanes, input.currentThreadId).filter(
    (lane) => !input.isHidden(lane.threadId),
  );
  const main =
    lanes.length > 0 && !input.isHidden(mainRef.threadId)
      ? input.shells.find((thread) => thread.id === mainRef.threadId)
      : undefined;
  return {
    lanes,
    main,
    shows: (
      threadId: ThreadId,
      isParent: boolean,
      thread: { readonly lineage: OrchestrationV2AppThreadLineage } | null | undefined,
    ) =>
      isParent
        ? main !== undefined && threadId === mainRef.threadId
        : thread?.lineage.lane !== undefined,
  };
}

interface LaneMerge {
  readonly parentTitle: string | null;
  readonly hasRun: boolean;
  readonly disabled: boolean;
  readonly busy: boolean;
  readonly onMerge: () => void;
}

function LaneMergeButton({ parentTitle, hasRun, disabled, busy, onMerge }: LaneMerge) {
  const gt = useGT();
  return (
    <SharedTooltipTrigger
      render={
        <ThreadDetailsControl
          size="sm"
          variant="ghost"
          part="secondary"
          aria-label={
            parentTitle
              ? gt`Merge back to ${{ parentTitle }}`
              : gt`Merge back to source conversation`
          }
          aria-disabled={disabled || undefined}
          onClick={onMerge}
        >
          {busy ? <Spinner size="xs" /> : <PullRequestGlyph.merged className="size-3" />}
        </ThreadDetailsControl>
      }
      label={
        !hasRun
          ? gt`Complete a run in this fork before merging it back`
          : parentTitle
            ? gt`Merge this conversation back into ${{ parentTitle }}`
            : gt`Merge this conversation back into its source`
      }
      side="left"
    />
  );
}

export function LaneFamilySwitcher(props: {
  readonly environmentId: EnvironmentId;
  readonly main: OrchestrationV2ThreadShell;
  readonly lanes: ReadonlyArray<ThreadLane>;
  readonly currentThreadId: ThreadId;
  readonly merge: LaneMerge | null;
}) {
  const navigate = useNavigate();
  const { main } = props;
  return (
    <LaneSwitcher
      main={{
        threadId: main.id,
        title: main.title,
        status: main.activityRunStatus ?? main.status,
      }}
      lanes={props.lanes}
      currentThreadId={props.currentThreadId}
      mainAction={props.merge === null ? undefined : <LaneMergeButton {...props.merge} />}
      onOpen={(threadId) =>
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(scopeThreadRef(props.environmentId, threadId)),
        })
      }
    />
  );
}
