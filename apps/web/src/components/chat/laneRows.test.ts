import type { ThreadLane } from "@t3tools/client-runtime/state/thread-lanes";
import { ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { arrangeLaneRows } from "./laneRows";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

const laneId = ThreadId.make("lane");
const message = (id: string, lane?: ThreadId) =>
  ({
    kind: "message",
    id,
    createdAt: "2026-12-24T00:00:00.000Z",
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
  status: "idle",
  openedAt: "2026-12-24T00:00:00.000Z",
  mergedAt: null,
};
const merged = { ...lane, open: false, mergedAt: "2026-12-24T00:05:00.000Z" };
const arrange = (lanes: ReadonlyArray<ThreadLane>, expanded: ReadonlyArray<ThreadId> = []) =>
  arrangeLaneRows(rows, lanes, new Set(expanded)).map((row) => row.id);

describe("arrangeLaneRows", () => {
  it("leaves the rows of a chat without lanes untouched", () => {
    const plain = [message("main-1"), message("main-2")];
    expect(arrangeLaneRows(rows, [], new Set())).toBe(rows);
    expect(arrangeLaneRows(plain, [lane], new Set())).toBe(plain);
  });

  it("keeps an open lane's messages in time order under one start row", () => {
    expect(arrange([lane])).toEqual(["main-1", "lane-start:lane", "ask", "main-2", "reply"]);
    expect(arrange([{ ...lane, status: "running" }]).at(-1)).toBe("lane-working:lane");
  });

  it("shows a merged lane as one row until it is expanded", () => {
    const collapsed = arrangeLaneRows(rows, [merged], new Set());
    expect(collapsed.map((row) => row.id)).toEqual(["main-1", "lane-start:lane", "main-2"]);
    expect(collapsed[1]).toMatchObject({ kind: "lane", messageCount: 2, expanded: false });
    expect(arrange([merged], [laneId])).toEqual([
      "main-1",
      "lane-start:lane",
      "ask",
      "main-2",
      "reply",
      "lane-end:lane",
    ]);
  });
});
