import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { UserTask } from "@t3tools/contracts/userTasks";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { toastManager } from "../components/ui/toast";
import { assistantCitationFromLocation } from "../lib/assistantCitationNavigation";
import { ThreadDetailsUserTaskSections, type UserTaskSections } from "./ThreadDetailsUserTasks";

const state = vi.hoisted(() => ({ lanes: [] as unknown[] }));

vi.mock(import("~/patch/lanes"), async (importOriginal) => ({
  ...(await importOriginal()),
  useTimelineLanes: (() => state.lanes) as never,
}));

const userTaskUpdates = vi.hoisted(() => ({ run: vi.fn() }));

vi.mock(import("~/state/use-orchestration-command"), async (importOriginal) => {
  const actual = await importOriginal();
  const { threadEnvironment } = await import("~/state/threads");
  return {
    ...actual,
    useOrchestrationCommand: ((command: unknown, ...rest: unknown[]) => {
      const run = (actual.useOrchestrationCommand as (...args: unknown[]) => unknown)(
        command,
        ...rest,
      );
      return command === threadEnvironment.updateUserTask ? userTaskUpdates.run : run;
    }) as never,
  };
});

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
};

function Panel({
  userTasks = [],
  parentUserTasks = null,
  onAnswerUserTask,
}: Partial<UserTaskSections>) {
  return (
    <ThreadDetailsUserTaskSections
      threadRef={threadRef}
      userTasks={userTasks}
      parentUserTasks={parentUserTasks}
      onAnswerUserTask={onAnswerUserTask}
    />
  );
}

const userTask = (id: string, title: string): UserTask => ({
  id,
  title,
  passage: {
    messageId: MessageId.make(`message-${id}`),
    text: `Why ${title}`,
    start: 4,
    end: 4 + `Why ${title}`.length,
    prefix: "",
    suffix: "",
  },
  createdAt: "2026-12-24T15:46:00.000Z",
});

it("lists what waits for the user, and opens the passage of the clicked task", async () => {
  await using screen = await render(
    <Panel
      userTasks={[userTask("a", "Merge the faster path?"), userTask("b", "Keep the old save?")]}
      onAnswerUserTask={() => {}}
    />,
  );
  await expect.element(page.getByRole("heading")).toHaveTextContent("Waiting for you");

  await page.getByRole("button", { name: "Keep the old save?", exact: true }).click();
  await expect
    .poll(() => assistantCitationFromLocation(screen.router!.state.location.href))
    .toMatchObject({ ...threadRef, messageId: "message-b", text: "Why Keep the old save?" });
});

it("opens a task on a lane's message in the lane while it is open, and in the main chat after", async () => {
  const laneThreadId = ThreadId.make("lane");
  const task = userTask("a", "Merge the faster path?");
  const userTasks = [{ ...task, passage: { ...task.passage, laneThreadId } }];
  const panel = <Panel userTasks={userTasks} onAnswerUserTask={() => {}} />;
  state.lanes = [{ threadId: laneThreadId, open: true }];
  onTestFinished(() => {
    state.lanes = [];
  });
  await using screen = await render(panel);
  const open = async () => {
    await page.getByRole("button", { name: task.title, exact: true }).click();
    return expect.poll(() => assistantCitationFromLocation(screen.router!.state.location.href));
  };
  await (await open()).toMatchObject({ threadId: laneThreadId, messageId: "message-a" });

  state.lanes = [{ threadId: laneThreadId, open: false }];
  await screen.rerender(<Panel userTasks={[...userTasks]} onAnswerUserTask={() => {}} />);
  await (await open()).toMatchObject({ ...threadRef, messageId: "message-a" });
});

it("lists the parent's tasks in a helper chat, and opens them in the parent", async () => {
  const parentRef = { ...threadRef, threadId: ThreadId.make("parent") };
  await using screen = await render(
    <Panel
      parentUserTasks={{
        threadRef: parentRef,
        title: "Logo scenes",
        tasks: [userTask("a", "Pick the title?")],
      }}
      onAnswerUserTask={() => {}}
    />,
  );
  await expect
    .element(page.getByRole("heading", { name: "Waiting for you · Logo scenes" }))
    .toBeVisible();
  await page.getByRole("button", { name: "Pick the title?", exact: true }).click();
  await expect
    .poll(() => assistantCitationFromLocation(screen.router!.state.location.href))
    .toMatchObject({ ...parentRef, messageId: "message-a" });
});

it("hands the passage of a task to the composer, and only to someone who may answer", async () => {
  const onAnswer = vi.fn();
  const tasks = [userTask("a", "Merge the faster path?")];
  await using screen = await render(<Panel userTasks={tasks} onAnswerUserTask={onAnswer} />);
  await page.getByRole("button", { name: "Answer Merge the faster path?" }).click();
  expect(onAnswer).toHaveBeenCalledExactlyOnceWith(
    { version: 1, ...threadRef, ...tasks[0]!.passage },
    screen.router!.state.location.state.assistantCitationActivation,
  );

  await screen.rerender(<Panel userTasks={tasks} />);
  await expect
    .element(page.getByRole("button", { name: "Merge the faster path?", exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: /^(Answer|Dismiss) / }))
    .not.toBeInTheDocument();
});

it("renames a task in place, and keeps the old title on Escape and when emptied", async () => {
  userTaskUpdates.run.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  await using _screen = await render(
    <Panel userTasks={[userTask("a", "Keep the old save?")]} onAnswerUserTask={() => {}} />,
  );
  const title = page.getByRole("button", { name: "Keep the old save?", exact: true });
  const input = page.getByRole("textbox", { name: "Task title" });

  for (const [typed, key] of [
    ["Something else", "{Escape}"],
    ["  ", "{Enter}"],
  ] as const) {
    await title.dblClick();
    await expect.element(input).toHaveFocus();
    await input.fill(typed);
    await userEvent.keyboard(key);
    await expect.element(title).toBeVisible();
  }
  expect(userTaskUpdates.run).not.toHaveBeenCalled();

  await title.dblClick();
  await input.fill(" Keep the save from 0.7? ");
  await userEvent.keyboard("{Enter}");
  expect(userTaskUpdates.run).toHaveBeenCalledExactlyOnceWith({
    environmentId: threadRef.environmentId,
    input: {
      threadId: threadRef.threadId,
      change: { type: "edit", id: "a", title: "Keep the save from 0.7?" },
    },
  });
  await expect.element(input).not.toBeInTheDocument();
});

it("shows the old title and the error when a rename fails", async () => {
  userTaskUpdates.run
    .mockReset()
    .mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("The thread is read-only."))));
  const toast = vi.spyOn(toastManager, "add");
  onTestFinished(() => toast.mockRestore());
  await using _screen = await render(
    <Panel userTasks={[userTask("a", "Keep the old save?")]} onAnswerUserTask={() => {}} />,
  );
  const title = page.getByRole("button", { name: "Keep the old save?", exact: true });
  await title.dblClick();
  await page.getByRole("textbox", { name: "Task title" }).fill("Another title");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(toast).toHaveBeenCalledWith({
      type: "error",
      title: "Failed to rename task",
      description: "The thread is read-only.",
    }),
  );
  await expect.element(title).toBeVisible();
});
