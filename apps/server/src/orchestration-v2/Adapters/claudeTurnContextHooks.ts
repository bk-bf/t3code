import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";

/** Claude Code caps each hook's text, not their number, so several hooks carry one long context. */
const CONTEXT_HOOKS_PER_TOOL_CALL = 16;

export function claudeTurnContextHooks(
  takeTurnContext: (() => string | undefined) | undefined,
): ReadonlyArray<HookCallback> | undefined {
  if (takeTurnContext === undefined) return undefined;
  const hook: HookCallback = async (input) => {
    if (
      (input.hook_event_name !== "PostToolUse" && input.hook_event_name !== "PostToolUseFailure") ||
      input.agent_id !== undefined
    )
      return {};
    const additionalContext = takeTurnContext();
    return additionalContext === undefined
      ? {}
      : { hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext } };
  };
  return Array.from({ length: CONTEXT_HOOKS_PER_TOOL_CALL }, () => hook);
}
