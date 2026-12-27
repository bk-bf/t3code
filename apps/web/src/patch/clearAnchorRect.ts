import type { RefObject } from "react";

import type { AssistantCitationSourceAnchor } from "../lib/assistantTextSelection";

const COMMENT_BOX_GAP = 4;
const COMMENT_BOX_MARGIN = 8;

/** Where the answer box opens: below the cited text, or above it when it would not fit there. */
function resolveClearAnchorRect(
  anchor: AssistantCitationSourceAnchor,
  end: DOMRect,
  popup: HTMLElement | null,
) {
  const text = anchor.range.getBoundingClientRect();
  const viewport = anchor.viewport.getBoundingClientRect();
  const windowHeight = anchor.source.ownerDocument.defaultView?.innerHeight ?? viewport.bottom;
  const floor = Math.min(windowHeight, viewport.bottom);
  const room = (popup?.offsetHeight ?? 0) + COMMENT_BOX_GAP + COMMENT_BOX_MARGIN;
  if (text.bottom + room > floor && text.top < floor && text.top - room >= viewport.top) {
    return new DOMRect(end.left, text.top, end.width, text.height);
  }
  const y = Math.max(viewport.top + 1, Math.min(text.bottom, floor - room));
  return new DOMRect(end.left, y, end.width, 0);
}

/** The popup anchor of the answer box, which stays with the chat column. */
export function useClearOfTextAnchor(
  source: AssistantCitationSourceAnchor | null | undefined,
  popupAnchor: { readonly getBoundingClientRect: () => DOMRect } | undefined,
  popupRef: RefObject<HTMLElement | null>,
) {
  if (!source?.clearOfText || popupAnchor === undefined) return undefined;
  return {
    contextElement: source.source.closest("[data-timeline-root]") ?? source.source,
    getBoundingClientRect: () =>
      resolveClearAnchorRect(source, popupAnchor.getBoundingClientRect(), popupRef.current),
  };
}
