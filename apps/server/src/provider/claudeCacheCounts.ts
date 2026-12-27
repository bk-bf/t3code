export interface ClaudeModelCounts {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

export const cacheCounts = (cachedInputTokens: number, cacheCreationTokens: number) => ({
  ...(cachedInputTokens > 0 ? { cachedInputTokens } : {}),
  ...(cacheCreationTokens > 0 ? { cacheCreationTokens } : {}),
});
