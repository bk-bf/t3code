import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ThreadLane } from "@t3tools/client-runtime/state/thread-lanes";
import { USER_TASK_TITLE_MAX_LENGTH } from "@t3tools/contracts/userTasks";
import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OpenUserTask, UserTask } from "@t3tools/contracts/userTasks";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { MessageCircleQuestionMarkIcon, PencilIcon, ReplyIcon, XIcon } from "lucide-react";
import { type ComponentProps, useEffect, useState, type MouseEvent } from "react";

import { contextMenuSourceOf } from "../contextMenuSource";
import { useStableCallback } from "../hooks/useStableCallback";
import { openAssistantCitation } from "../lib/assistantCitationNavigation";
import { randomUUID } from "../lib/utils";
import { readLocalApi } from "../localApi";
import { useRightPanelStore } from "../rightPanelStore";
import { useTimelineLanes } from "./lanes";
import { useQuietThreadProjection } from "../state/entities";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { textDirection } from "../textDirection";
import { isTrailingDoubleClick } from "../components/Sidebar.logic";
import { ThreadRenameInput } from "../components/sidebar/SidebarThreadRow";
import { Button } from "../components/ui/button";
import { ScrollArea } from "../components/ui/scroll-area";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { toastManager } from "../components/ui/toast";
import { ThreadDetailsControl } from "../components/chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "../components/chat/ThreadDetailsSection";
import { THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS } from "../components/chat/threadDetailsPanelStyles";

/** A task from the thread's summary comes without its passage. */
export type ListedUserTask = OpenUserTask & Partial<Pick<UserTask, "passage">>;

const citationOf = (
  threadRef: ScopedThreadRef,
  { laneThreadId, ...passage }: UserTask["passage"],
  lanes: ReadonlyArray<ThreadLane>,
): AssistantCitation => ({
  version: 1,
  environmentId: threadRef.environmentId,
  threadId:
    lanes.find((lane) => lane.open && lane.threadId === laneThreadId)?.threadId ??
    threadRef.threadId,
  ...passage,
});

/** What the agent waits for the user on. Each row leads to the passage that explains it. */
export function ThreadDetailsUserTasks({
  threadRef,
  parentTitle,
  tasks,
  onAnswer,
}: {
  readonly threadRef: ScopedThreadRef;
  /** Set when the tasks belong to the parent of the open chat. */
  readonly parentTitle?: string | null;
  readonly tasks: ReadonlyArray<ListedUserTask>;
  /** Opens the reply box at the passage. Undefined while this client may not write to the thread. */
  readonly onAnswer: ((passage: AssistantCitation, activation: string) => void) | undefined;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const lanes = useTimelineLanes(threadRef);
  const updateUserTask = useOrchestrationCommand(threadEnvironment.updateUserTask);
  const open = useStableCallback((passage: UserTask["passage"], answer: boolean) => {
    const citation = citationOf(threadRef, passage, lanes);
    const activation = answer ? randomUUID() : undefined;
    if (activation !== undefined) onAnswer?.(citation, activation);
    // The popover covers the passage on a phone.
    useRightPanelStore.getState().setThreadPanelOpen(threadRef, "popover", false);
    openAssistantCitation(navigate, citation, null, activation);
  });
  const [awaited, setAwaited] = useState<{ id: string; answer: boolean } | null>(null);
  const loaded = useQuietThreadProjection(awaited === null ? null : threadRef);
  const awaitedPassage = loaded?.projection.thread.userTasks?.find(
    (task) => task.id === awaited?.id,
  )?.passage;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a click made before the thread has loaded waits for its passage, which arrives from the server
  useEffect(() => {
    if (awaited === null || awaitedPassage === undefined) return;
    setAwaited(null);
    open(awaitedPassage, awaited.answer);
  }, [awaited, awaitedPassage, open]);
  const reveal = ({ id, passage }: ListedUserTask, answer = false) => {
    setAwaited(passage === undefined ? { id, answer } : null);
    if (passage !== undefined) open(passage, answer);
  };
  const update = (change: Parameters<typeof updateUserTask>[0]["input"]["change"]) =>
    updateUserTask({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, change },
    });
  const [dismissedId, setDismissedId] = useState<string | null>(null);
  const dismiss = async (task: OpenUserTask) => {
    const result = await update({ type: "close", id: task.id, by: "user" });
    if (result._tag === "Success") setDismissedId(task.id);
  };
  const [renaming, setRenaming] = useState<{ id: string; title: string } | null>(null);
  const startRename = (task: OpenUserTask) => {
    if (onAnswer) setRenaming({ id: task.id, title: task.title });
  };
  const commitRename = async (task: OpenUserTask, title: string) => {
    setRenaming(null);
    const trimmed = title.trim();
    if (trimmed === "" || trimmed === task.title) return;
    const result = await update({ type: "edit", id: task.id, title: trimmed });
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: gt`Failed to rename task`,
      description: error instanceof Error ? error.message : gt`An error occurred.`,
    });
  };
  const openMenu = async (event: MouseEvent, task: OpenUserTask) => {
    const api = readLocalApi();
    if (!api || !onAnswer) return;
    event.preventDefault();
    event.stopPropagation();
    const action = await api.contextMenu.show(
      [{ id: "rename", label: gt`Rename` }],
      { x: event.clientX, y: event.clientY },
      contextMenuSourceOf(event),
    );
    if (action === "rename") startRename(task);
  };
  const undoId = tasks.some((task) => task.id === dismissedId) ? null : dismissedId;
  if (tasks.length === 0 && undoId === null) return null;

  return (
    <ThreadDetailsSection
      headingId={`thread-details-user-tasks-heading-${threadRef.threadId}`}
      title={[gt`Waiting for you`, parentTitle].filter(Boolean).join(" · ")}
      actions={
        undoId === null ? undefined : (
          <Button
            variant="ghost-muted"
            size="micro"
            onClick={() => {
              setDismissedId(null);
              void update({ type: "reopen", id: undoId });
            }}
          >
            {gt`Undo`}
          </Button>
        )
      }
    >
      <ScrollArea
        scrollFade
        observeContent
        chainVerticalScroll
        data-thread-details-user-task-list
        className="h-auto max-h-[clamp(6rem,var(--thread-details-user-tasks-room,16rem),16rem)]"
      >
        <ul className="flex flex-col">
          {tasks.length === 0 ? (
            <li className="px-2.5 py-1 text-xs text-muted-foreground/60">{gt`All done`}</li>
          ) : null}
          {tasks.map((task) =>
            renaming?.id === task.id ? (
              <li key={task.id} className="flex min-h-8 items-center gap-2.5 px-2.5">
                <MessageCircleQuestionMarkIcon
                  aria-hidden
                  className="size-4 shrink-0 text-primary"
                />
                <ThreadRenameInput
                  label={gt`Task title`}
                  maxLength={USER_TASK_TITLE_MAX_LENGTH}
                  title={renaming.title}
                  onTitleChange={(title) => setRenaming({ id: task.id, title })}
                  onCommit={() => void commitRename(task, renaming.title)}
                  onCancel={() => setRenaming(null)}
                />
              </li>
            ) : (
              <li
                key={task.id}
                className={THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS}
                onContextMenu={(event) => void openMenu(event, task)}
              >
                <ThreadDetailsControl
                  part="primary"
                  multiline
                  className="items-start"
                  onClick={(event) => {
                    if (!isTrailingDoubleClick(event.detail)) reveal(task);
                  }}
                  onDoubleClick={() => startRename(task)}
                >
                  <MessageCircleQuestionMarkIcon
                    aria-hidden
                    className="mt-px size-4 shrink-0 text-primary"
                  />
                  <span
                    className="min-w-0 flex-1 text-start leading-snug wrap-anywhere whitespace-normal"
                    dir={textDirection(task.title)}
                  >
                    {task.title}
                  </span>
                </ThreadDetailsControl>
                {onAnswer ? (
                  <span className="me-1 flex shrink-0 items-center gap-0.5 self-start pt-1">
                    <SharedTooltipTrigger
                      label={gt`Answer`}
                      render={
                        <ThreadDetailsControl
                          part="icon"
                          tone="muted"
                          aria-label={gt`Answer ${{ title: task.title }}`}
                          onClick={() => reveal(task, true)}
                        />
                      }
                    >
                      <ReplyIcon aria-hidden className="size-3.5" />
                    </SharedTooltipTrigger>
                    <SharedTooltipTrigger
                      label={gt`Rename`}
                      render={
                        <ThreadDetailsControl
                          part="icon"
                          tone="muted"
                          className="pointer-fine:hidden"
                          aria-label={gt`Rename ${{ title: task.title }}`}
                          onClick={() => startRename(task)}
                        />
                      }
                    >
                      <PencilIcon aria-hidden className="size-3.5" />
                    </SharedTooltipTrigger>
                    <SharedTooltipTrigger
                      label={gt`Dismiss`}
                      render={
                        <ThreadDetailsControl
                          part="icon"
                          tone="muted"
                          aria-label={gt`Dismiss ${{ title: task.title }}`}
                          onClick={() => void dismiss(task)}
                        />
                      }
                    >
                      <XIcon aria-hidden className="size-3.5" />
                    </SharedTooltipTrigger>
                  </span>
                ) : null}
              </li>
            ),
          )}
        </ul>
      </ScrollArea>
    </ThreadDetailsSection>
  );
}

export interface UserTaskSections {
  userTasks: ReadonlyArray<ListedUserTask>;
  /** What the parent of a helper chat waits for, since the sidebar counts it on the parent's row. */
  parentUserTasks: {
    readonly threadRef: ScopedThreadRef;
    readonly title: string | null;
    readonly tasks: ReadonlyArray<ListedUserTask>;
  } | null;
  onAnswerUserTask: ComponentProps<typeof ThreadDetailsUserTasks>["onAnswer"];
}

export function ThreadDetailsUserTaskSections({
  threadRef,
  userTasks,
  parentUserTasks,
  onAnswerUserTask,
}: UserTaskSections & { readonly threadRef: ScopedThreadRef }) {
  return (
    <div className="border-b border-border/65 empty:hidden">
      <ThreadDetailsUserTasks
        key={threadRef.threadId}
        threadRef={threadRef}
        tasks={userTasks}
        onAnswer={onAnswerUserTask}
      />
      {parentUserTasks ? (
        <ThreadDetailsUserTasks
          key={`parent:${parentUserTasks.threadRef.threadId}`}
          threadRef={parentUserTasks.threadRef}
          parentTitle={parentUserTasks.title}
          tasks={parentUserTasks.tasks}
          onAnswer={onAnswerUserTask}
        />
      ) : null}
    </div>
  );
}
