import type { AssistantCitation, ScopedThreadRef, UserTask } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { MessageCircleQuestionMarkIcon, ReplyIcon, XIcon } from "lucide-react";

import { openAssistantCitation } from "../../lib/assistantCitationNavigation";
import { useRightPanelStore } from "../../rightPanelStore";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { textDirection } from "../../textDirection";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS } from "./threadDetailsPanelStyles";

const citationOf = (threadRef: ScopedThreadRef, task: UserTask): AssistantCitation => ({
  version: 1,
  ...threadRef,
  ...task.passage,
});

/** What the agent waits for the user on. Each row leads to the passage that explains it. */
export function ThreadDetailsUserTasks({
  threadRef,
  tasks,
  onAnswer,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly tasks: ReadonlyArray<UserTask>;
  /** Puts the passage in the composer. Undefined while this client may not write to the thread. */
  readonly onAnswer: ((passage: AssistantCitation) => void) | undefined;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const updateUserTask = useOrchestrationCommand(threadEnvironment.updateUserTask);
  const reveal = (task: UserTask) => {
    // The popover covers the passage on a phone.
    useRightPanelStore.getState().setThreadPanelOpen(threadRef, "popover", false);
    openAssistantCitation(navigate, citationOf(threadRef, task), null);
  };
  const update = (change: Parameters<typeof updateUserTask>[0]["input"]["change"]) =>
    updateUserTask({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, change },
    });
  const dismiss = async (task: UserTask) => {
    const result = await update({ type: "close", id: task.id, by: "user" });
    if (result._tag !== "Success") return;
    const toast = toastManager.add({
      type: "success",
      title: gt`Task dismissed`,
      description: task.title,
      actionProps: {
        children: gt`Undo`,
        onClick: () => {
          toastManager.close(toast);
          void update({ type: "reopen", id: task.id });
        },
      },
    });
  };

  return (
    <ThreadDetailsSection headingId="thread-details-user-tasks-heading" title={gt`Waiting for you`}>
      <ul
        data-thread-details-user-task-list
        className="flex max-h-64 flex-col overflow-y-auto"
      >
        {tasks.map((task) => (
          <li key={task.id} className={THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS}>
            <ThreadDetailsControl
              part="primary"
              multiline
              className="items-start"
              onClick={() => reveal(task)}
            >
              <MessageCircleQuestionMarkIcon
                aria-hidden
                className="mt-px size-4 shrink-0 text-indigo-600 dark:text-indigo-300/90"
              />
              <span
                className="line-clamp-3 min-w-0 flex-1 text-start leading-snug wrap-anywhere whitespace-normal"
                dir={textDirection(task.title)}
                title={task.title}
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
                      onClick={() => {
                        reveal(task);
                        onAnswer(citationOf(threadRef, task));
                      }}
                    />
                  }
                >
                  <ReplyIcon aria-hidden className="size-3.5" />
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
        ))}
      </ul>
    </ThreadDetailsSection>
  );
}
