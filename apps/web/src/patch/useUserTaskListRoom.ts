import { useLayoutEffect } from "react";

import { observeResize } from "../lib/observeResize";

export function useUserTaskListRoom(
  contentElement: HTMLElement | null,
  placedHeight: number | null,
): void {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the laid-out card via ResizeObserver to give the user's task list the room the other sections leave
  useLayoutEffect(() => {
    const frame = contentElement?.closest<HTMLElement>("[data-thread-details-card]");
    if (!contentElement || !frame) return;
    const measure = () => {
      const list = contentElement.querySelector<HTMLElement>(
        "[data-thread-details-user-task-list]",
      );
      const maxHeight = placedHeight ?? Number.parseFloat(getComputedStyle(frame).maxHeight);
      if (!list || Number.isNaN(maxHeight)) return;
      const border = frame.offsetHeight - frame.clientHeight;
      const otherSections = contentElement.offsetHeight - list.offsetHeight;
      const room = Math.max(0, Math.floor(maxHeight) - border - otherSections - 1);
      contentElement.style.setProperty("--thread-details-user-tasks-room", `${room}px`);
    };
    measure();
    return observeResize([contentElement, frame, document.documentElement], measure);
  }, [contentElement, placedHeight]);
}
