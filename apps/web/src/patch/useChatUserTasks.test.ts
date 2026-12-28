import { MessageId } from "@t3tools/contracts/baseSchemas";
import type { UserTask } from "@t3tools/contracts/userTasks";
import { expect, it } from "vite-plus/test";

import { currentUserTasks } from "./useChatUserTasks";

const task = (id: string, closed?: UserTask["closed"]): UserTask => ({
  id,
  title: `Task ${id}`,
  passage: {
    messageId: MessageId.make(`message-${id}`),
    text: "Why",
    start: 0,
    end: 3,
    prefix: "",
    suffix: "",
  },
  createdAt: "2026-12-24T15:46:00.000Z",
  ...(closed === undefined ? {} : { closed }),
});
const summaryOf = (...ids: string[]) => ids.map((id) => ({ id, title: `Task ${id}` }));
const dismissed = task("a", { at: "2026-12-24T16:00:00.000Z", by: "user" });

it.each([
  ["nothing loaded", null, 0, false, ["a", "b"]],
  ["a saved chat from before task b", { userTasks: [task("a")] }, 1, false, ["a", "b"]],
  ["a saved chat from after a was dismissed", { userTasks: [dismissed] }, 3, false, []],
  ["a saved chat as old as the summary", { userTasks: [task("a")] }, 2, false, ["a"]],
  ["a live chat, whatever the times say", { userTasks: [dismissed] }, 1, true, []],
  ["a live chat without tasks", {}, 1, true, []],
])("with %s", (_name, loaded, loadedTime, live, ids) => {
  const tasks = currentUserTasks({
    summary: summaryOf("a", "b"),
    summaryTime: 2,
    loaded,
    loadedTime,
    live,
  });
  expect(tasks.map(({ id }) => id)).toEqual(ids);
});

it("waits for the chat when the server sends no tasks with the summary", () => {
  const input = { summary: null, summaryTime: 2, loadedTime: 1, live: false };
  expect(currentUserTasks({ ...input, loaded: null })).toEqual([]);
  expect(currentUserTasks({ ...input, loaded: { userTasks: [task("a")] } })).toHaveLength(1);
});
