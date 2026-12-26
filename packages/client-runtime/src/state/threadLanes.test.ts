import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { switcherLanes, threadLanes } from "./threadLanes.ts";

type Child = Parameters<typeof threadLanes>[0][number];

const child = (
  id: string,
  lane?: { status: "open" | "collapsed"; openedAt: string },
  overrides: Partial<Child> = {},
) =>
  ({
    id: ThreadId.make(id),
    title: id,
    status: "idle",
    archivedAt: null,
    lineage: {
      sideChat: true,
      ...(lane === undefined
        ? {}
        : {
            lane: {
              ...lane,
              collapsedAt: lane.status === "open" ? null : lane.openedAt,
              collapsedThroughRunOrdinal: lane.status === "open" ? 0 : 1,
            },
          }),
    },
    ...overrides,
  }) as unknown as Child;

const lanes = threadLanes([
  child("late", { status: "open", openedAt: "2026-12-24T00:02:00.000Z" }),
  child("side-chat"),
  child("merged", { status: "collapsed", openedAt: "2026-12-24T00:01:00.000Z" }),
  child("early", { status: "open", openedAt: "2026-12-24T00:00:00.000Z" }),
  child(
    "archived",
    { status: "open", openedAt: "2026-12-24T00:03:00.000Z" },
    { archivedAt: "2026-12-24T00:04:00.000Z" as never },
  ),
]);

const ids = (list: ReadonlyArray<{ readonly threadId: ThreadId }>) =>
  list.map((lane) => lane.threadId);

describe("threadLanes", () => {
  it("counts open lanes, not ordinary side chats, merged or archived lanes", () => {
    expect(ids(lanes.filter((lane) => lane.open))).toEqual(["early", "late"]);
  });

  it("lists the open lanes in opening order, and a merged one only while it is viewed", () => {
    expect(ids(switcherLanes(lanes, ThreadId.make("main")))).toEqual(["early", "late"]);
    expect(ids(switcherLanes(lanes, ThreadId.make("early")))).toEqual(["early", "late"]);
    expect(ids(switcherLanes(lanes, ThreadId.make("merged")))).toEqual(["early", "merged", "late"]);
  });
});
