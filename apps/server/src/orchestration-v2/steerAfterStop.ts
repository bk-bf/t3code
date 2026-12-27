import type { RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2ServerCommand,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { IdAllocatorV2 } from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";
import type { EmitEvent } from "./threadChanges.ts";

type MessageCommand = Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }>;
type RunItem = OrchestrationV2TurnItem & { readonly runId: RunId };
type SourceRun = Pick<OrchestrationV2Run, "id" | "providerInstanceId">;

/** Stop drops steers from agents; the user's own stay in the queue. */
export const waitsAfterStop = (
  message: Pick<OrchestrationV2ConversationMessage, "createdBy">,
  thread: Pick<OrchestrationV2AppThread, "archivedAt" | "deletedAt">,
) => message.createdBy === "user" && thread.archivedAt === null && thread.deletedAt === null;

/** A steer Stop cancelled before the agent read it stays pending, so it joins the queue. */
export const keptUnreadAtStop = Effect.fnUntraced(function* (
  projections: Pick<ProjectionStoreV2Shape, "hasRunInterruptRequest">,
  item: Pick<OrchestrationV2TurnItem, "type" | "status" | "threadId" | "runId">,
  status: OrchestrationV2TurnItem["status"],
) {
  const unread =
    status === "cancelled" &&
    item.type === "user_message" &&
    item.status === "pending" &&
    item.runId !== null &&
    (yield* projections.hasRunInterruptRequest(item.threadId, item.runId));
  return unread ? { status: "pending" as const, startedAt: null, completedAt: null } : {};
});

export const makeSteerAfterStop = (idAllocator: IdAllocatorV2["Service"]) => {
  const unconfirmedSteerNotice = (
    item: RunItem,
    messageId: MessageCommand["messageId"],
    message: string,
    now: DateTime.Utc,
    title = "Steer delivery not confirmed",
  ) => ({
    type: "turn-item.updated" as const,
    threadId: item.threadId,
    runId: item.runId,
    ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
    occurredAt: now,
    payload: {
      id: idAllocator.derive.runSignalTurnItem({
        runId: item.runId,
        signal: `unread-steer:${messageId}`,
      }),
      threadId: item.threadId,
      runId: item.runId,
      nodeId: item.nodeId,
      providerThreadId: item.providerThreadId ?? null,
      providerTurnId: item.providerTurnId ?? null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: item.ordinal,
      type: "system_notice" as const,
      status: "completed" as const,
      title,
      message,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    },
  });

  /** Drops a follow-up the agent had not read at Stop. False when nothing was left to drop. */
  const dropUnreadFollowUp = Effect.fnUntraced(function* (
    command: MessageCommand,
    source: SourceRun | undefined,
    turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
    emit: EmitEvent,
  ) {
    const unsent = turnItems.find(
      (item) =>
        item.type === "user_message" &&
        item.messageId === command.messageId &&
        item.status !== "cancelled",
    );
    if (source === undefined || unsent === undefined) return false;
    const now = yield* DateTime.now;
    const { providerInstanceId } = source;
    const item = { ...unsent, runId: source.id };
    yield* emit({
      type: "turn-item.updated",
      threadId: item.threadId,
      runId: item.runId,
      ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
      occurredAt: now,
      payload: { ...item, status: "cancelled" as const, completedAt: now, updatedAt: now },
      providerInstanceId,
    });
    yield* emit({
      ...unconfirmedSteerNotice(
        item,
        command.messageId,
        `The agent did not confirm reading your steer before Stop. It may not have been delivered. Resend it if needed: "${command.text}"`,
        now,
      ),
      providerInstanceId,
    });
    return true;
  });

  /** Tells the user that a follow-up Stop overtook now waits in the queue. */
  const noticeHeldFollowUp = Effect.fnUntraced(function* (
    command: MessageCommand,
    source: SourceRun | undefined,
    item: OrchestrationV2TurnItem | null | undefined,
    now: DateTime.Utc,
    emit: EmitEvent,
  ) {
    if (source === undefined || item?.status !== "pending") return;
    const unread = item.startedAt === null;
    yield* emit({
      ...unconfirmedSteerNotice(
        { ...item, runId: source.id },
        command.messageId,
        unread
          ? `The agent had not read your message when you pressed Stop. It waits in the queue: "${command.text}"`
          : `The agent may have read this message before Stop, so check before you send it again. It waits in the queue: "${command.text}"`,
        now,
        unread ? "Message waits in the queue" : undefined,
      ),
      providerInstanceId: source.providerInstanceId,
    });
  });

  return { dropUnreadFollowUp, noticeHeldFollowUp };
};
