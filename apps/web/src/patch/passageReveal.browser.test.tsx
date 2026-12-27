import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type LegendListRef } from "@legendapp/list/react";
import { createRef, useRef, useState, type ComponentProps, type ReactElement } from "react";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { render } from "../../test/render";
import { MessagesTimeline } from "../components/chat/MessagesTimeline";
import { ScrollToEndButton } from "../components/chat/TimelineOverlays";
import { useTimelineFollow } from "../components/chat/useTimelineFollow";
import { createAssistantTextSelector } from "@t3tools/shared/assistantCitations";
import { findPassages } from "@t3tools/shared/assistantPassages";
import { toastManager } from "../components/ui/toast";
import "~/index.css";

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");

const CREATED_AT = "2026-03-17T19:12:28.000Z";

type TimelineProps = ComponentProps<typeof MessagesTimeline>;

type Entry = TimelineProps["timelineEntries"][number];

// The timeline remembers scroll position and open disclosures per thread key,
// so every render gets a fresh thread.
function baseProps(): Omit<TimelineProps, "timelineEntries"> {
  return {
    isWorking: false,
    listRef: createRef<LegendListRef | null>(),
    latestRun: null,
    turnDiffSummaries: [],
    runs: [],
    routeThreadKey: `environment-local:thread-${Math.random().toString(36).slice(2)}`,
    onOpenThread: () => {},
    onForkFromRun: async () => {},
    supportsConversationRollback: false,
    onRevertToTurnCount: () => {},
    isRevertingCheckpoint: false,
    onImageExpand: () => {},
    activeThreadEnvironmentId: ENVIRONMENT_ID,
    markdownCwd: undefined,
    resolvedTheme: "light",
    timestampFormat: "locale",
    workspaceRoot: undefined,
    anchorMessageId: null,
    onAnchorReady: () => {},
    onAnchorSizeChanged: () => {},
    contentInsetEndAdjustment: 0,
    emptyPlaceholderInset: 0,
    liveFollowEnabled: true,
    onIsAtEndChange: () => {},
  };
}

function message(
  text: string,
  overrides: Partial<Extract<Entry, { kind: "message" }>["message"]> = {},
  id = "message-1",
): Entry {
  return {
    id: `entry-${id}`,
    kind: "message",
    createdAt: CREATED_AT,
    message: {
      id: MessageId.make(id),
      role: "user",
      text,
      runId: null,
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
      streaming: false,
      ...overrides,
    },
  };
}

async function renderElement(element: ReactElement) {
  const container = document.createElement("div");
  container.style.cssText = "height: 1200px; width: 900px; display: flex; flex-direction: column;";
  return render(element, { container });
}

const CITATION_REQUEST = {
  key: "activation-1",
  citation: {
    version: 1,
    environmentId: ENVIRONMENT_ID,
    threadId: ThreadId.make("thread-cited"),
    messageId: MessageId.make("cited"),
    text: "the cited answer",
    start: 0,
    end: 16,
    prefix: "",
    suffix: "",
  },
} satisfies NonNullable<TimelineProps["citationRequest"]>;

describe("a task's passage", () => {
  it("marks a passage saved without the project's folder where the chat draws chips", async () => {
    const text = [
      "**The frames.** Can I delete the frames in `~/upscale-scratch/ngtest` on the desktop? I recommend yes.",
      "Is the limit in `src/limits.ts:12` right?",
      "Should [main.ts:4](src/main.ts:4) and `/etc/hosts` stay as they are?",
      "Does [Forks](t3-thread://v2/environment-local/thread-forks) take this over?",
      "May I run $report on it?",
    ].join("\n\n");
    const saved = [
      "The frames. Can I delete the frames in ~/upscale-scratch/ngtest on the desktop? I recommend yes.",
      "Is the limit in src/limits.ts:12 right?",
      "Should main.ts:4 and hosts stay as they are?",
      "Does Forks take this over?",
      "May I run $report on it?",
    ].join("\n");
    const reveal = (activation: string, quote: string) => {
      const [place] = findPassages(saved, quote);
      return {
        key: activation,
        citation: {
          ...CITATION_REQUEST.citation,
          ...createAssistantTextSelector(saved, place!.start, place!.end)!,
        },
      };
    };
    const props = {
      ...baseProps(),
      markdownCwd: "/home/user/project",
      skills: [{ name: "report", displayName: "Status report", path: "/skills/report" }],
    } as Omit<TimelineProps, "timelineEntries">;
    const timeline = (citationRequest: TimelineProps["citationRequest"]) => (
      <MessagesTimeline
        {...props}
        timelineEntries={[message(text, { role: "assistant" }, "cited")]}
        citationRequest={citationRequest ?? null}
        citationHistory={{ _tag: "found" }}
      />
    );
    const warned = vi.spyOn(toastManager, "add");
    onTestFinished(() => warned.mockRestore());
    await using screen = await renderElement(timeline(null));
    for (const [quote, start, end] of [
      ["Can I delete the frames in ~/upscale-scratch/ngtest on the desktop?", "Can I", "desktop?"],
      ["Is the limit in src/limits.ts:12 right?", "Is the", "right?"],
      ["Should main.ts:4 and hosts stay as they are?", "Should", "they are?"],
      ["Does Forks take this over?", "Does", "this over?"],
      ["May I run $report on it?", "May I", "on it?"],
    ] as const) {
      await screen.rerender(timeline(reveal(quote, quote)));
      await vi.waitFor(() => {
        const [range] = CSS.highlights.get("t3-assistant-citation") ?? [];
        const marked = (range as Range | undefined)?.toString() ?? "";
        expect(marked.startsWith(start) && marked.endsWith(end), `${quote}: ${marked}`).toBe(true);
      });
    }
    expect(warned).not.toHaveBeenCalled();

    await screen.rerender(
      timeline({
        key: "changed",
        citation: { ...CITATION_REQUEST.citation, text: "Can I delete the other frames?" },
      }),
    );
    await vi.waitFor(() =>
      expect(warned).toHaveBeenCalledWith(
        expect.objectContaining({ title: "The quoted text has changed" }),
      ),
    );
  });

  function CitationFollowTimeline({
    entries,
    routeThreadKey,
    citationRequest,
  }: {
    entries: Entry[];
    routeThreadKey: string;
    citationRequest: NonNullable<TimelineProps["citationRequest"]> | null;
  }) {
    const [staticProps] = useState(baseProps);
    const listRef = useRef<LegendListRef | null>(null);
    const [, setTimelineAnchor] = useState<{
      readonly threadKey: string | null;
      readonly messageId: MessageId | null;
    }>({ threadKey: routeThreadKey, messageId: null });
    const follow = useTimelineFollow({
      legendListRef: listRef,
      composerTimelineInset: 0,
      routeThreadKey,
      activeThreadKey: routeThreadKey,
      isServerThread: false,
      detailLoaded: false,
      conversationRows: [],
      workRows: [],
      threadStatus: "live",
      activeActivityRun: null,
      activeRunningTurnId: null,
      timelineEntries: entries,
      timelineAnchorMessageId: null,
      setTimelineAnchor,
    });
    return (
      <div className="relative flex h-80 w-[640px] flex-col">
        <MessagesTimeline
          {...staticProps}
          listRef={listRef}
          routeThreadKey={routeThreadKey}
          displayThreadKey={routeThreadKey}
          timelineEntries={entries}
          citationRequest={citationRequest}
          citationHistory={{ _tag: "found" }}
          liveFollowEnabled={follow.timelineLiveFollowEnabled}
          onIsAtEndChange={follow.onIsAtEndChangeStable}
          onViewportAttach={follow.attachTimelineViewport}
        />
        {follow.showScrollToBottom ? (
          <ScrollToEndButton
            summary={null}
            bottom={4}
            onScrollToEnd={() => follow.scrollToEnd(true)}
          />
        ) : null}
      </div>
    );
  }

  it("hands over a passage once it is in view, with room below it for the reply box", async () => {
    const routeThreadKey = `environment-local:thread-answer-${Math.random().toString(36).slice(2)}`;
    const entries = Array.from({ length: 12 }, (_, index) =>
      message(
        index === 4 ? "the cited answer" : `Answer ${index} `.repeat(60),
        { role: "assistant" },
        index === 4 ? "cited" : `answer-${index}`,
      ),
    );
    const revealed: Array<{ text: string; above: number; below: number }> = [];
    const onRevealed: NonNullable<TimelineProps["citationRequest"]>["onRevealed"] = (anchor) => {
      const viewport = anchor!.viewport.getBoundingClientRect();
      const passage = anchor!.range.getBoundingClientRect();
      revealed.push({
        text: String(anchor!.range),
        above: passage.top - viewport.top,
        below: viewport.bottom - passage.bottom,
      });
    };
    await using screen = await renderElement(
      <CitationFollowTimeline
        entries={entries}
        routeThreadKey={routeThreadKey}
        citationRequest={{ ...CITATION_REQUEST, onRevealed }}
      />,
    );
    await vi.waitFor(() => expect(revealed).toHaveLength(1));
    expect(revealed[0]!.text).toBe("the cited answer");
    expect(revealed[0]!.above).toBeGreaterThanOrEqual(0);
    expect(revealed[0]!.below).toBeGreaterThan(180);
    expect(screen.container.contains(document.activeElement)).toBe(false);
  });
});
