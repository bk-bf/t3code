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
  ["nothing loaded", null, false, ["a", "b"]],
  ["a chat from before task b", { userTasks: [task("a")] }, true, ["a", "b"]],
  ["a chat from after a was dismissed", { userTasks: [dismissed] }, false, []],
  ["a chat without tasks", {}, false, []],
])("with %s", (_name, loaded, summaryIsAhead, ids) => {
  const tasks = currentUserTasks({ summary: summaryOf("a", "b"), summaryIsAhead, loaded });
  expect(tasks.map(({ id }) => id)).toEqual(ids);
});

it("waits for the chat when the server sends no tasks with the summary", () => {
  const input = { summary: null, summaryIsAhead: true };
  expect(currentUserTasks({ ...input, loaded: null })).toEqual([]);
  expect(currentUserTasks({ ...input, loaded: { userTasks: [task("a")] } })).toHaveLength(1);
});
