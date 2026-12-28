import { MessageId } from "@t3tools/contracts/baseSchemas";
import type { UserTask } from "@t3tools/contracts/userTasks";
import type * as Context from "effect/Context";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/components/ChatView";
import "../index.css";
import { toastManager } from "../components/ui/toast";
import { assistantCitationFromLocation } from "../lib/assistantCitationNavigation";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
  type FakeThread,
} from "../../test/fakeEnvironment";
import { openApp } from "../../test/openApp";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

function threadWithTask(name: string, title: string): FakeThread & { userTasks: UserTask[] } {
  const passage = {
    messageId: MessageId.make(`${name}-assistant-0`),
    text: `Answer 0 for ${name}.`,
    start: 0,
    end: `Answer 0 for ${name}.`.length,
    prefix: "",
    suffix: "",
  };
  return {
    ...threadWithHistory(name, 1),
    userTasks: [{ id: `${name}-task`, title, passage, createdAt: "2026-12-24T15:46:00.000Z" }],
  };
}

const heldBack = () => Promise.withResolvers<void>();
const taskButton = (name: string) => page.getByRole("button", { name, exact: true });
const answerOf = (thread: FakeThread) => page.getByText(`Answer 0 for ${thread.id}.`).first();

it("lists a chat's tasks before the chat has arrived, and answers one once it has", async () => {
  const { promise: arrives, resolve: arrive } = heldBack();
  const thread = { ...threadWithTask("tasks-early", "Merge the faster path?"), arrives };
  using _environment = installFakeEnvironment([thread]);
  await page.viewport(1440, 900);
  const toast = vi.spyOn(toastManager, "add");
  onTestFinished(() => toast.mockRestore());
  await using app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);

  await expect.element(taskButton("Merge the faster path?")).toBeVisible();
  await expect.element(answerOf(thread)).not.toBeInTheDocument();
  await taskButton("Answer Merge the faster path?").click();
  expect(assistantCitationFromLocation(app.router.state.location.href)).toBeNull();

  arrive();
  await expect
    .poll(() => assistantCitationFromLocation(app.router.state.location.href))
    .toMatchObject({ threadId: thread.id, messageId: thread.userTasks[0]!.passage.messageId });
  await expect.element(answerOf(thread)).toBeVisible();
  expect(toast).not.toHaveBeenCalled();
});

it("does not bring back a task that was dismissed while another chat was open", async () => {
  const thread = threadWithTask("tasks-return", "Merge the faster path?");
  const other = threadWithHistory("tasks-other", 1);
  using _environment = installFakeEnvironment([thread, other]);
  await page.viewport(1440, 900);
  await using app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const open = (threadId: string) =>
    app.router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId },
    });
  await expect.element(answerOf(thread)).toBeVisible();
  await expect.element(taskButton("Merge the faster path?")).toBeVisible();
  await open(other.id);
  await expect.element(answerOf(other)).toBeVisible();

  const { promise: arrives, resolve: arrive } = heldBack();
  const dismissed = {
    ...thread,
    userTasks: thread.userTasks.map((task) => ({
      ...task,
      closed: { at: "2026-12-28T12:00:00.000Z", by: "user" as const },
    })),
    arrives,
  };
  using _changed = installFakeEnvironment([dismissed, other]);
  await new Promise((resolve) => setTimeout(resolve, 200));
  await open(thread.id);
  await expect.element(answerOf(thread)).toBeVisible();
  await expect.element(taskButton("Merge the faster path?")).not.toBeInTheDocument();
  arrive();
});

it("lists the parent's tasks in a helper chat without loading the parent", async () => {
  const { promise: arrives, resolve: arrive } = heldBack();
  const parent = { ...threadWithTask("tasks-parent", "Pick the title?"), arrives };
  const helper = { ...threadWithHistory("tasks-helper", 1), sideChatOf: parent.id };
  using _environment = installFakeEnvironment([parent, helper]);
  await page.viewport(1440, 900);
  await using app = await openApp(`/${ENVIRONMENT_ID}/${helper.id}`);

  await expect.element(answerOf(helper)).toBeVisible();
  await expect.element(taskButton("Pick the title?")).toBeVisible();
  await taskButton("Pick the title?").click();
  arrive();
  await expect
    .poll(() => assistantCitationFromLocation(app.router.state.location.href))
    .toMatchObject({ threadId: parent.id, messageId: parent.userTasks[0]!.passage.messageId });
});

it("still lists the tasks of a server that sends only their number", async () => {
  const parent = {
    ...threadWithTask("tasks-counted-parent", "Pick the title?"),
    countsTasksOnly: true as const,
  };
  const helper = {
    ...threadWithTask("tasks-counted", "Merge the faster path?"),
    sideChatOf: parent.id,
    countsTasksOnly: true as const,
  };
  using _environment = installFakeEnvironment([parent, helper]);
  await page.viewport(1440, 900);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${helper.id}`);

  await expect.element(taskButton("Merge the faster path?")).toBeVisible();
  await expect.element(taskButton("Pick the title?")).toBeVisible();
});
