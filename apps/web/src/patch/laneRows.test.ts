import type { ThreadLane } from "@t3tools/client-runtime/state/thread-lanes";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { arrangeLaneRows } from "./laneRows";
import type { MessagesTimelineRow } from "../components/chat/MessagesTimeline.logic";

const laneId = ThreadId.make("lane");
const message = (id: string, lane?: ThreadId, createdAt = "2026-12-24T00:00:00.000Z") =>
  ({
    kind: "message",
    id,
    createdAt,
    message: { id },
    projectedItem: { item: lane === undefined ? {} : { lane: { threadId: lane } } },
  }) as unknown as MessagesTimelineRow;
const rows = [
  message("main-1"),
  message("ask", laneId),
  message("main-2"),
  message("reply", laneId),
];
const lane: ThreadLane = {
  threadId: laneId,
  title: "Lane",
  open: true,
  merged: false,
  status: "idle",
  openedAt: "2026-12-24T00:00:00.000Z",
  mergedAt: null,
};
const merged = { ...lane, open: false, merged: true, mergedAt: "2026-12-24T00:05:00.000Z" };
const arrange = (lanes: ReadonlyArray<ThreadLane>, expanded: ReadonlyArray<ThreadId> = []) =>
  arrangeLaneRows(rows, lanes, new Set(expanded)).map((row) => row.id);

describe("arrangeLaneRows", () => {
  it("leaves the rows of a chat without lanes untouched", () => {
    const plain = [message("main-1"), message("main-2")];
    expect(arrangeLaneRows(rows, [], new Set())).toBe(rows);
    expect(arrangeLaneRows(plain, [lane], new Set())).toBe(plain);
  });

  it("shows only the opening message of an open lane, and that it works", () => {
    const opened = rows.slice(0, 3);
    expect(
      arrangeLaneRows(opened, [{ ...lane, status: "running" }], new Set()).map((row) => row.id),
    ).toEqual(["main-1", "ask", "lane-working:lane", "main-2"]);
  });

  it("leaves messages an older server copied from an open lane in time order", () => {
    expect(arrange([lane])).toEqual(["main-1", "ask", "main-2", "reply"]);
    expect(arrange([{ ...lane, status: "running" }]).at(-1)).toBe("lane-working:lane");
  });

  it("places a lane message copied late where it was said", () => {
    const copiedLate = [
      message("ask", laneId, "2026-12-24T03:48:56.000Z"),
      message("main", undefined, "2026-12-24T03:49:58.000Z"),
      message("steer", undefined, "2026-12-24T03:50:18.000Z"),
      message("before-steer", laneId, "2026-12-24T03:50:12.000Z"),
      message("after-steer", laneId, "2026-12-24T03:50:21.000Z"),
    ];
    expect(arrangeLaneRows(copiedLate, [lane], new Set()).map((row) => row.id)).toEqual([
      "ask",
      "main",
      "before-steer",
      "steer",
      "after-steer",
    ]);
  });

  it("shows a merged lane as one row that unfolds without main messages inside it", () => {
    const collapsed = arrangeLaneRows(rows, [merged], new Set());
    expect(collapsed.map((row) => row.id)).toEqual(["main-1", "lane-start:lane", "main-2"]);
    expect(collapsed[1]).toMatchObject({ kind: "lane", messageCount: 2, expanded: false });
    expect(arrange([merged], [laneId])).toEqual([
      "main-1",
      "lane-start:lane",
      "ask",
      "reply",
      "lane-end:lane",
      "main-2",
    ]);
  });

  it("orders two merged lanes and a follow-up by time, whatever order they were copied in", () => {
    const other = ThreadId.make("other-lane");
    const at = (id: string, second: number, from?: ThreadId) =>
      message(id, from, `2026-12-24T00:00:${second}.000Z`);
    const copiedAtEachMerge = [
      at("main-1", 10),
      at("ask", 15, laneId),
      at("other-ask", 19, other),
      at("main-2", 29),
      at("main-3", 39),
      at("other-reply", 22, other),
      at("other-last", 38, other),
      at("follow-up", 48, laneId),
      at("reply", 18, laneId),
      at("main-4", 50),
      at("follow-up-reply", 49, laneId),
    ];
    const lanes = [merged, { ...merged, threadId: other }];
    const ids = (expanded: ReadonlyArray<ThreadId>) =>
      arrangeLaneRows(copiedAtEachMerge, lanes, new Set(expanded)).map((row) => row.id);
    expect(ids([])).toEqual([
      "main-1",
      "lane-start:lane",
      "lane-start:other-lane",
      "main-2",
      "main-3",
      "main-4",
    ]);
    expect(ids([laneId, other])).toEqual([
      "main-1",
      "lane-start:lane",
      "ask",
      "reply",
      "follow-up",
      "follow-up-reply",
      "lane-end:lane",
      "lane-start:other-lane",
      "other-ask",
      "other-reply",
      "other-last",
      "lane-end:other-lane",
      "main-2",
      "main-3",
      "main-4",
    ]);
  });

  it("keeps the merged part folded while a follow-up runs in the lane", () => {
    const reopened = { ...merged, open: true, status: "running" };
    expect(arrange([reopened])).toEqual(["main-1", "lane-start:lane", "main-2"]);
    expect(arrange([reopened], [laneId])).toEqual(arrange([merged], [laneId]));
  });

  it("names an open lane once per run of its messages, and a merged one only by its own rows", () => {
    const other = ThreadId.make("other-lane");
    const replies = [
      message("ask", laneId),
      message("reply", laneId),
      message("main"),
      message("more", laneId),
      message("other-ask", other),
      message("last", laneId),
    ];
    const named = (lanes: ReadonlyArray<ThreadLane>) =>
      arrangeLaneRows(replies, lanes, new Set([laneId])).flatMap((row) =>
        row.kind === "message" && row.namesLane ? [row.id] : [],
      );
    const openOther = { ...lane, threadId: other };
    expect(named([lane, openOther])).toEqual(["ask", "more", "other-ask", "last"]);
    expect(named([merged, openOther])).toEqual(["other-ask"]);
  });
});
