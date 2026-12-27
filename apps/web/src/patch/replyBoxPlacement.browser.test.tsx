import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useState } from "react";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../test/render";
import { AssistantCitationChip } from "../components/chat/AssistantCitationChip";
import type { AssistantCitationSourceAnchor } from "../lib/assistantTextSelection";

vi.mock(import("../components/chat/AssistantCitationSource"), async (importOriginal) => ({
  ...(await importOriginal()),
  observeAssistantCitationCommentSource: () => () => {},
}));

const citation = {
  version: 1 as const,
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
  messageId: MessageId.make("source"),
  text: "hello",
  start: 0,
  end: 5,
  prefix: "",
  suffix: "",
};

function setup() {
  const source = document.createElement("p");
  source.textContent = "hello";
  document.body.append(source);
  const range = document.createRange();
  range.selectNodeContents(source);
  const sourceAnchor = { source, range, viewport: document.body } as AssistantCitationSourceAnchor;
  return { sourceAnchor, [Symbol.dispose]: () => source.remove() };
}

function mount(sourceAnchor: AssistantCitationSourceAnchor) {
  function Composer() {
    const [open, setOpen] = useState(true);
    return (
      <AssistantCitationChip
        citation={citation}
        commentEditor={{ open, sourceAnchor, onOpenChange: setOpen, onSave: () => true }}
      />
    );
  }
  return render(<Composer />);
}

const textarea = () =>
  document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment on selected text"]');

describe("reply box clear of the passage", () => {
  const passage = (top: number, height: number) => {
    const source = setup();
    source.sourceAnchor.source.style.cssText = `position:absolute;left:40px;width:400px;margin:0;top:${top}px;height:${height}px`;
    source.sourceAnchor.range.selectNode(source.sourceAnchor.source);
    return {
      sourceAnchor: { ...source.sourceAnchor, clearOfText: true },
      [Symbol.dispose]: source[Symbol.dispose],
    };
  };
  const box = () =>
    textarea()!.closest<HTMLElement>("[data-slot=popover-popup]")!.getBoundingClientRect();

  it.each([
    { place: "below", top: 100, height: 60 },
    { place: "above", top: 500, height: 60 },
    { place: "at the window's edge", top: 20, height: 2000 },
  ])("opens $place, focused, at $top px", async ({ place, top, height }) => {
    await page.viewport(800, 600);
    using source = passage(top, height);
    await using _screen = await mount(source.sourceAnchor);
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(textarea());
      if (place === "below") expect(box().top).toBeGreaterThanOrEqual(top + height);
      if (place === "above") expect(box().bottom).toBeLessThanOrEqual(top);
      expect(box().top).toBeGreaterThanOrEqual(0);
      expect(box().bottom).toBeLessThanOrEqual(600);
      if (height > 600) expect(box().top).toBeGreaterThan(300);
    });
  });

  it("stays open with its text while a long passage scrolls", async () => {
    await page.viewport(800, 600);
    using source = passage(20, 3000);
    const viewport = document.createElement("div");
    viewport.style.cssText = "position:fixed;inset:0;overflow:auto";
    source.sourceAnchor.source.before(viewport);
    viewport.append(source.sourceAnchor.source);
    source.sourceAnchor.range.selectNode(source.sourceAnchor.source);
    onTestFinished(() => viewport.remove());
    await using _screen = await mount({ ...source.sourceAnchor, viewport });
    await vi.waitFor(() => expect(document.activeElement).toBe(textarea()));
    await page.getByRole("textbox").fill("Yes, but keep");
    viewport.scrollTop = 1500;
    await vi.waitFor(() => {
      expect(box().bottom).toBeLessThanOrEqual(600);
      expect(box().top).toBeGreaterThan(300);
    });
    const rest = document.createElement("div");
    rest.style.cssText = "position:absolute;top:6000px;width:1px;height:1px";
    viewport.append(rest);
    viewport.scrollTop = 1e6;
    await vi.waitFor(() => {
      expect(source.sourceAnchor.range.getBoundingClientRect().bottom).toBeLessThan(0);
      expect(box().top).toBeLessThan(20);
      expect(box().top).toBeGreaterThanOrEqual(0);
      expect(textarea()!.closest("[data-anchor-hidden]")).toBeNull();
    });
    expect(textarea()?.value).toBe("Yes, but keep");
  });
});
