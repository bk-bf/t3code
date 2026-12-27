import { StrictMode } from "react";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { act, render } from "../../test/render";
import { useRightPanelStore } from "../rightPanelStore";
import { PopoverCreateHandle } from "../components/ui/popover";
import { ChatCanvasContext } from "../components/chat/ChatCanvasContext";
import { resolveChatCanvasLayout } from "../components/chat/chatCanvasLayout";
import { ThreadDetailsCard } from "../components/chat/ThreadDetailsCard";
import { ThreadDetailsUserTasks } from "./ThreadDetailsUserTasks";

import "~/index.css";

vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: () => ({ data: null, error: null }) as never,
}));

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
};
const container = { width: 1200, height: 800 };

function setup() {
  useRightPanelStore.setState({ threadPanelVisibilityByThreadKey: {} });
  const anchor = document.createElement("div");
  document.body.append(anchor);
  return {
    anchor: { current: anchor },
    handle: PopoverCreateHandle(),
    [Symbol.dispose]: () => anchor.remove(),
  };
}

function Card({
  inline,
  fixture,
  othersHeight,
  userTasks,
  height,
}: {
  inline: boolean;
  fixture: ReturnType<typeof setup>;
  othersHeight: number;
  userTasks: number;
  height: number;
}) {
  const placement = { x: 908, y: 0, right: 12, width: 280, height } as const;
  return (
    <StrictMode>
      <ChatCanvasContext
        value={{
          container,
          lane: { padding: 48, minChatWidth: 640 },
          layout: resolveChatCanvasLayout({ container, preview: null }),
          previewKey: null,
          measureDetailsCard: () => {},
          detailsCardTopInset: 0,
          preferredDetailsCard: placement,
          detailsCardPlacement: inline ? placement : null,
        }}
      >
        <ThreadDetailsCard
          threadRef={threadRef}
          anchor={fixture.anchor}
          handle={fixture.handle}
          contentKey="card"
        >
          {(density) => (
            <>
              <ThreadDetailsUserTasks
                threadRef={threadRef}
                tasks={Array.from({ length: userTasks }, (_, index) => ({
                  id: `task-${index}`,
                  title: `Merge the faster path number ${index + 1} before the release?`,
                  passage: {
                    messageId: MessageId.make("message"),
                    text: "Merge?",
                    start: 0,
                    end: 6,
                    prefix: "",
                    suffix: "",
                  },
                  createdAt: "2026-12-24T15:46:00.000Z",
                }))}
                onAnswer={() => {}}
              />
              <p style={{ height: density === "full" ? othersHeight : 50 }}>Details</p>
            </>
          )}
        </ThreadDetailsCard>
      </ChatCanvasContext>
    </StrictMode>
  );
}

it.each([
  { place: "beside the chat", inline: true, others: 500, room: 720 },
  { place: "in the phone's popover", inline: false, others: 500, room: 700 },
])("keeps a growing list of tasks inside the card, $place", async ({ inline, others, room }) => {
  using fixture = setup();
  await page.viewport(inline ? 1200 : 390, 830);
  const card = (userTasks: number) => (
    <Card
      inline={inline}
      fixture={fixture}
      othersHeight={others}
      userTasks={userTasks}
      height={room}
    />
  );
  await using screen = await render(card(1));
  if (!inline) {
    await act(() => useRightPanelStore.getState().setThreadPanelOpen(threadRef, "popover", true));
  }
  for (const count of [1, 2, 5, 12]) {
    await screen.rerender(card(count));
    await vi.waitFor(() => {
      const list = document.querySelector<HTMLElement>("[data-thread-details-user-task-list]")!;
      const viewport = list.querySelector<HTMLElement>("[data-slot=scroll-area-viewport]")!;
      const frame = list.closest<HTMLElement>("[data-thread-details-card]")!;
      const frameScroller = [...frame.querySelectorAll<HTMLElement>("*")].filter(
        (element) =>
          element.contains(list) &&
          element !== list &&
          /auto|scroll/.test(getComputedStyle(element).overflowY),
      );
      expect(list.querySelectorAll("li")).toHaveLength(count);
      expect(frame.getBoundingClientRect().bottom).toBeLessThanOrEqual(window.innerHeight);
      for (const element of frameScroller) {
        expect(element.scrollHeight - element.clientHeight).toBeLessThanOrEqual(1);
      }
      expect(viewport.scrollHeight > viewport.clientHeight + 1).toBe(count > 2);
      expect(viewport.clientHeight).toBeGreaterThanOrEqual(count > 2 ? 80 : 30);
    });
  }
});
