import {
  EventId,
  MessageId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { applyOrchestrationV2ProjectionEvent } from "../state/orchestrationV2Projection.ts";
import { v2Projection } from "../state/orchestrationV2TestFixtures.ts";
import { buildThreadFeed, createThreadFeedCache } from "./threadFeed.ts";

const said = (text: string, second: number, lane?: string): OrchestrationV2TurnItem => {
  const at = DateTime.makeUnsafe(Date.UTC(2026, 11, 28, 14, 18, second));
  return {
    ...(lane === undefined ? {} : { lane: { threadId: ThreadId.make(lane) } }),
    id: TurnItemId.make(lane === undefined ? `turn-item:${text}` : `lane-copy:turn-item:${text}`),
    threadId: v2Projection.thread.id,
    runId: RunId.make("run-lanes"),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1_000_000 + second,
    status: "completed",
    title: null,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
    type: "assistant_message",
    messageId: MessageId.make(text),
    text,
    streaming: false,
    ...(lane === undefined ? {} : { delivery: "async" }),
  };
};

const written = [
  said("Main 1", 9),
  said("Main 2", 19),
  said("Main 3", 29),
  said("Main 4", 39),
  said("Alpha 1", 18, "alpha"),
  said("Alpha 2", 31, "alpha"),
  said("Main 5", 50),
  said("Beta 1", 22, "beta"),
  said("Beta 2", 38, "beta"),
  said("Main 6", 59),
  said("Alpha 3", 49, "alpha"),
];

const inTimeOrder = [
  "Main 1",
  "Alpha 1",
  "Main 2",
  "Beta 1",
  "Main 3",
  "Alpha 2",
  "Beta 2",
  "Main 4",
  "Alpha 3",
  "Main 5",
  "Main 6",
];

it("lists merged lane messages where they were said, live and after a reload", () => {
  const cache = createThreadFeedCache();
  let projection = { ...v2Projection, turnItems: [], visibleTurnItems: [] } as typeof v2Projection;
  const listed = (options?: Parameters<typeof buildThreadFeed>[1]) =>
    buildThreadFeed(projection.visibleTurnItems, options).map((entry) =>
      entry.type === "message" ? entry.message.text : entry.type,
    );
  for (const item of written) {
    projection = applyOrchestrationV2ProjectionEvent(projection, {
      id: EventId.make(`event:${item.id}`),
      type: "turn-item.updated",
      threadId: item.threadId,
      occurredAt: item.updatedAt,
      payload: item,
    })!;
    listed({ cache });
  }
  expect(listed({ cache })).toEqual(inTimeOrder);

  const stored = written.toSorted((left, right) => left.ordinal - right.ordinal);
  projection = {
    ...projection,
    visibleTurnItems: stored.map((item, position) => ({
      position,
      visibility: "local",
      sourceThreadId: item.threadId,
      sourceItemId: item.id,
      item,
    })),
  };
  expect(listed()).toEqual(inTimeOrder);
});
