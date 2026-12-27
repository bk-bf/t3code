import { assert, describe, it } from "@effect/vitest";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

describe("Stop keeps the queue", () => {
  const story = Story.make({
    name: "steering-stop-regressions",
    providers: { codex: { prefersMessageReferences: true } },
  });

  const pendingSteer = (
    thread: ThreadId,
    text: string,
    attachments: Array<ChatAttachment> = [],
  ) => [
    Story.when(Thread.steer(thread, text, { attachments })),
    Story.call(Provider.steerTurn, { threadId: thread, text }),
    Story.succeed(Provider.steerTurn),
    Story.emit(Provider.steerUpdated(thread, { status: "pending" })),
  ];

  const notes = {
    type: "file",
    id: "notes",
    name: "notes.txt",
    mimeType: "text/plain",
    sizeBytes: 5,
  } as const;

  it.effect.each(["pending", "cancelled"] as const)(
    "[t3code-server#32] Stop keeps unread messages in the queue until Send now (provider says %s)",
    (reported) => {
      const t1 = Thread.ref(`stop-keeps-steers-${reported}`);
      return story(
        Story.runningTurn(t1, "first"),
        ...pendingSteer(t1, "steer with a file", [notes]),
        ...pendingSteer(t1, "second steer"),
        Story.when(Thread.queue(t1, "queued later")),
        Story.when(Thread.stop(t1)),
        Story.when(Thread.stop(t1)),
        Story.call(Provider.interruptTurn, { threadId: t1 }),
        Story.succeed(Provider.interruptTurn),
        ...(reported === "cancelled"
          ? [Story.emit(Provider.steerUpdated(t1, { status: "cancelled" }))]
          : []),
        Story.emit(Provider.turnInterrupted(t1)),
        Story.call(Provider.interruptTurn, { threadId: t1 }),
        Story.succeed(Provider.interruptTurn),
        Story.projection(t1, (p) => {
          const waiting = p.runs
            .filter((run) => run.status === "queued")
            .toSorted((left, right) => (left.queuePosition ?? 0) - (right.queuePosition ?? 0))
            .map((run) => {
              const message = p.messages.find((m) => m.id === run.userMessageId);
              return [message?.text, message?.attachments.length, run.queueHeld];
            });
          assert.deepEqual(waiting, [
            ["steer with a file", 1, true],
            ["second steer", 0, true],
            ["queued later", 0, true],
          ]);
          const notices = p.turnItems.flatMap((item) =>
            item.type === "system_notice" ? [item.message] : [],
          );
          assert.lengthOf(notices, 2);
          for (const text of ["steer with a file", "second steer"]) {
            assert.isTrue(
              notices.some(
                (notice) =>
                  notice.includes(text) &&
                  notice.includes(
                    reported === "cancelled" && text === "second steer"
                      ? "had not read"
                      : "may have read",
                  ),
              ),
            );
          }
        }),
        Story.when(Thread.stop(t1)),
        Story.projection(t1, (p) =>
          assert.lengthOf(
            p.runs.filter((run) => run.status === "queued" && run.queueHeld === true),
            3,
          ),
        ),

        Story.when(Thread.startQueued(t1, 0)),
        Story.turnStarts(t1, /steer with a file$/),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, /second steer$/),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, /queued later$/),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["interrupted", "completed", "completed", "completed"]),
      );
    },
  );

  it.effect("[t3code-server#32] Stop does not queue a steer the agent has read", () => {
    const t1 = Thread.ref("stop-after-read-steer");
    return story(
      Story.runningTurn(t1, "first"),
      ...pendingSteer(t1, "read in time"),
      Story.emit(Provider.steerUpdated(t1, { status: "completed" })),
      Story.when(Thread.stop(t1)),
      Story.turnInterrupts(t1),
      Story.runs(t1, ["interrupted"]),
      Story.projection(t1, (p) =>
        assert.isFalse(p.turnItems.some((item) => item.type === "system_notice")),
      ),
    );
  });

  it.effect.each([
    { createdBy: "user", stopped: "after" },
    { createdBy: "agent", stopped: "after" },
    { createdBy: "agent", stopped: "before" },
  ] as const)(
    "[t3code-server#32] a steer from the $createdBy is not lost when declined, with the turn stopped $stopped that",
    ({ createdBy, stopped }) => {
      const sender = Thread.ref(`declined-sender-${createdBy}-${stopped}`);
      const t1 = Thread.ref(`declined-steer-${createdBy}-${stopped}`);
      const from =
        createdBy === "agent"
          ? ({ createdBy, creationSource: "mcp", senderThreadId: sender } as const)
          : {};
      const declined = Story.fail(Provider.steerTurn, Provider.steerDeclined());
      const ended = [
        Story.succeed(Provider.interruptTurn),
        Story.emit(Provider.turnInterrupted(t1)),
      ];
      return story(
        Story.when(Thread.create(sender)),
        Story.runningTurn(t1, "first"),
        Story.when(Thread.steer(t1, "just too late", from)),
        Story.call(Provider.steerTurn, { threadId: t1 }),
        Story.when(Thread.stop(t1)),
        Story.call(Provider.interruptTurn, { threadId: t1 }),
        ...(stopped === "after" ? [declined, ...ended] : [...ended, declined]),
        ...(createdBy === "agent"
          ? [Story.runs(t1, ["interrupted"]), Story.turnStarts(sender, /just too late/)]
          : [
              Story.runs(t1, ["interrupted", "queued:held"]),
              Story.when(Thread.startQueued(t1, 0)),
              Story.turnStarts(t1, /just too late$/),
            ]),
      );
    },
  );
});
