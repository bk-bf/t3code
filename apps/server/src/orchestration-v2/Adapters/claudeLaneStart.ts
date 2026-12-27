import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";

import { compileClaudeModelSelection } from "../../claudeModelOptions.ts";
import { claudeReportedContextWindow } from "../../provider/ClaudeTurnTokenUsage.ts";
import { field } from "../unknownField.ts";
import {
  activeChain,
  type ClaudeTranscript,
  isChainEntry,
  isCompactionEntry,
  isCompletedEntry,
  messageIdOf,
  queuedCommand,
  uuidOf,
} from "./claudePreparedCompaction.ts";

const CLAUDE_LARGEST_AUTO_COMPACT_WINDOW = "1000000";

const CLAUDE_LANE_START_TOKENS = 40_000;

/** A lane carries its main chat's whole context, so it must not compact before it answers. */
export const claudeSettingsFor = <A extends object>(
  thread: Pick<OrchestrationV2AppThread, "lineage">,
  settings: A,
) =>
  thread.lineage.lane === undefined
    ? settings
    : { ...settings, autoCompactWindow: CLAUDE_LARGEST_AUTO_COMPACT_WINDOW };

export const claudeAfterToolHooks = (hooks: ReadonlyArray<HookCallback> | undefined) =>
  hooks === undefined
    ? {}
    : { PostToolUse: [{ hooks: [...hooks] }], PostToolUseFailure: [{ hooks: [...hooks] }] };

function claudeCompactedForkPoint(
  entries: ClaudeTranscript["entries"],
  cursor: string,
): string | undefined {
  const chain = entries === undefined ? undefined : activeChain(entries);
  if (entries === undefined || chain === undefined) return undefined;
  const summary = chain.findLastIndex((entry) => field(entry, "isCompactSummary") === true);
  const at = entries.findIndex((entry) => uuidOf(entry) === cursor);
  if (summary < 0 || at < 0 || entries.indexOf(chain[summary]!) < at) return undefined;
  let end = summary;
  while (field(chain[end + 1], "type") === "attachment" && !queuedCommand(chain[end + 1]!)) end++;
  return uuidOf(chain[end]!);
}

function claudeCachedForkPoint(
  entries: ClaudeTranscript["entries"],
  cursor: string,
): string | undefined {
  let answerId: string | undefined;
  let before: unknown;
  for (const entry of (entries ?? []).toReversed()) {
    const uuid = uuidOf(entry);
    if (uuid === undefined || field(entry, "isSidechain") === true) continue;
    if (uuid === cursor || isCompactionEntry(entry)) {
      return uuid === before && uuid !== cursor ? uuid : undefined;
    }
    if (answerId === undefined) {
      const id = messageIdOf(entry);
      if (id === undefined || field(field(entry, "message"), "model") === "<synthetic>") continue;
      if (isCompletedEntry(entry)) return uuid;
      answerId = id;
      before = field(entry, "parentUuid");
    } else if (uuid === before) {
      if (isChainEntry(entry) && messageIdOf(entry) !== answerId) return uuid;
      before = field(entry, "parentUuid");
    }
  }
  return undefined;
}

type TranscriptRead<E> = Effect.Effect<Pick<ClaudeTranscript, "entries"> | undefined, E>;

/** Where a lane's copy of the main chat starts, when that is not where a plain fork starts. */
export const makeClaudeLaneStart = (deps: {
  readonly sessionSelection: ModelSelection;
  readonly reportedContextWindows: ReadonlyMap<string, number>;
  readonly modelCatalog: () => Parameters<typeof compileClaudeModelSelection>[1];
  readonly contextWindow: (selection: ModelSelection) => number | null;
  readonly autoCompactReserveTokens: number;
}) => {
  const laneCopyIsTooLarge = (forkInput: ProviderAdapter.ProviderAdapterForkThreadInput) => {
    const selection = forkInput.modelSelection ?? deps.sessionSelection;
    const window =
      claudeReportedContextWindow(
        deps.reportedContextWindows,
        compileClaudeModelSelection(selection, deps.modelCatalog()).apiModelId,
      ) ?? deps.contextWindow(selection);
    const copied = forkInput.sourceProviderTurns?.find(
      (turn) => turn.id === forkInput.providerTurnId,
    )?.tokenUsage?.usedTokens;
    return (
      window !== null &&
      copied !== undefined &&
      copied + CLAUDE_LANE_START_TOKENS >= window - deps.autoCompactReserveTokens
    );
  };

  return Effect.fn("ClaudeAdapter.laneStart")(function* <E>(
    forkInput: ProviderAdapter.ProviderAdapterForkThreadInput,
    sessionId: string,
    upToMessageId: string | undefined,
    transcriptRead: TranscriptRead<E>,
  ) {
    if (forkInput.lane === undefined) return {};
    const lane = { sinceCompaction: true };
    const at = (forkPoint: string) => ({ ...lane, options: { upToMessageId: forkPoint } });
    const readEntries = transcriptRead.pipe(
      Effect.map((transcript) => transcript?.entries),
      Effect.orElseSucceed(() => undefined),
    );
    if (laneCopyIsTooLarge(forkInput)) {
      const compacted =
        upToMessageId === undefined
          ? undefined
          : claudeCompactedForkPoint(yield* readEntries, upToMessageId);
      if (compacted !== undefined) return at(compacted);
      const { prepared } = forkInput.lane;
      return prepared?.sourceNativeThreadId === sessionId
        ? { ...lane, sessionId: prepared.nativeThreadId, options: {} }
        : lane;
    }
    if (
      upToMessageId === undefined ||
      forkInput.sourceProviderThread.nativeConversationHeadRef !== null
    )
      return lane;
    const cached = claudeCachedForkPoint(yield* readEntries, upToMessageId);
    return cached === undefined ? lane : at(cached);
  });
};
