import { useAtom } from "@effect/atom-react";
import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { useGT } from "gt-react";
import { type RefObject, useEffect } from "react";

import { useStableCallback } from "../hooks/useStableCallback";
import { answeringPassageAtom } from "../lib/assistantCitationNavigation";
import type { AssistantCitationSourceAnchor } from "../lib/assistantTextSelection";
import { toastManager } from "../components/ui/toast";
import type { ChatComposerHandle } from "../components/chat/ChatComposer";

/** Answering a task reveals the passage it points at, then cites it in the composer. */
export function useUserTaskAnswer(
  composerRef: RefObject<ChatComposerHandle | null>,
  citationActivation: string,
) {
  const gt = useGT();
  const [answeringPassage, setAnsweringPassage] = useAtom(answeringPassageAtom);
  const openAnswerBox = useStableCallback((sourceAnchor: AssistantCitationSourceAnchor | null) => {
    if (answeringPassage === null) return;
    setAnsweringPassage(null);
    const cited = composerRef.current?.citeAssistantText(
      answeringPassage.citation,
      sourceAnchor ?? undefined,
    );
    if (cited) return;
    toastManager.add({
      type: "warning",
      title: gt`The composer is not ready`,
      description: gt`Try citing the selection after the connection or pending input is resolved.`,
    });
  });
  const answerUserTask = useStableCallback((citation: AssistantCitation, activation: string) =>
    setAnsweringPassage({ citation, activation }),
  );
  const answering = answeringPassage?.activation === citationActivation;
  return {
    answering,
    openAnswerBox,
    answerUserTask,
    request: answering ? { onRevealed: openAnswerBox } : {},
  };
}

export function useAnswerWithoutSource(
  {
    answering,
    openAnswerBox,
  }: Pick<ReturnType<typeof useUserTaskAnswer>, "answering" | "openAnswerBox">,
  historyFailed: boolean,
): void {
  const sourceMissing = answering && historyFailed;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cites the passage in the composer without its source once the history load, an external request, has failed
  useEffect(() => {
    if (sourceMissing) openAnswerBox(null);
  }, [sourceMissing, openAnswerBox]);
}
