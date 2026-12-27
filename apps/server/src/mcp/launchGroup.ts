import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { graphemeSegmenter } from "@t3tools/shared/graphemes";
import { countProjectMonogramGraphemes } from "@t3tools/shared/projectMonogram";
import * as Effect from "effect/Effect";

import type { McpInvocationScope } from "./McpInvocationContext.ts";

/** Refuses a launch into a group before a thread is created for it. */
export const refuseLaunchGroup = Effect.fnUntraced(function* (
  group: ThreadGroup | null | undefined,
  scope: Pick<McpInvocationScope, "threadGroups">,
) {
  if (group == null) return;
  if (scope.threadGroups !== true)
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message:
        "Thread groups is off on this machine, so no thread was created. Launch without `group`, or the user can turn it on in its Settings → Labs.",
    });
  if (
    group.icon?.kind === "monogram" &&
    countProjectMonogramGraphemes(group.icon.text, graphemeSegmenter()) > 2
  )
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Group monograms must contain at most two characters.",
    });
});
