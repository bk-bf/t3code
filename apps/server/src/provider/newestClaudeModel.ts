import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import { normalizeSelectionOptions } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";

import type { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import type { ProviderRegistry } from "./ProviderRegistry.ts";

const CLAUDE = ProviderDriverKind.make("claudeAgent");
const CATALOG_REFRESH_TIMEOUT = "15 seconds";

const modelNamed = (models: ReadonlyArray<ServerProviderModel>, name: string) =>
  models.find((model) => model.slug === name) ??
  models.find((model) =>
    model.aliases?.some((alias) => alias.toLowerCase() === name.toLowerCase()),
  );

const claudeFamily = (slug: string) => /^claude-(?:\d+-)*([a-z]+)/.exec(slug)?.[1];

const claudeVersion = (slug: string) => {
  const match = /^claude-[a-z]+-(\d+)(?:-(\d{1,2}))?(?!\d)/.exec(slug);
  return match === null ? null : { major: Number(match[1]), minor: Number(match[2] ?? 0) };
};

const isNewer = (slug: string, than: string) => {
  const left = claudeVersion(slug);
  const right = claudeVersion(than);
  if (left === null || right === null) return false;
  return left.major === right.major ? left.minor > right.minor : left.major > right.major;
};

export function withNewestClaudeModel(
  providers: ReadonlyArray<ServerProvider>,
  selection: ModelSelection,
): ModelSelection {
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  if (provider?.driver !== CLAUDE) return selection;
  const name = selection.model.replace(/\[1m\]$/i, "");
  const named = modelNamed(provider.models, name);
  if (named?.isCustom) return selection;
  const slug = named?.slug ?? name;
  const family = claudeFamily(slug);
  const newest = family === undefined ? undefined : modelNamed(provider.models, family);
  const target = newest === undefined || isNewer(slug, newest.slug) ? named : newest;
  if (target === undefined || target.slug === name) return selection;
  return normalizeSelectionOptions(
    { ...selection, model: target.slug },
    provider.driver,
    target.capabilities,
  );
}

export const loadProvidersWithCurrentModels = (
  registry: Pick<ProviderRegistry["Service"], "refreshModelCatalog" | "getProviders">,
) =>
  registry.refreshModelCatalog.pipe(
    Effect.timeout(CATALOG_REFRESH_TIMEOUT),
    Effect.ignoreCause,
    Effect.andThen(registry.getProviders),
  );

export const makeNewestModels = (
  registry: Parameters<typeof loadProvidersWithCurrentModels>[0],
  threads: Pick<ThreadManagementService["Service"], "getThreadShell">,
) => {
  const of = (selection: ModelSelection) =>
    loadProvidersWithCurrentModels(registry).pipe(
      Effect.map((providers) => withNewestClaudeModel(providers, selection)),
    );
  /** Undefined: the thread's model is still the newest of its family. */
  const forFreshSession = Effect.fn("ScheduledTaskService.newestFreshSessionSelection")(function* (
    threadId: ThreadId,
  ) {
    const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
    if (shell === null) return undefined;
    const newest = yield* of(shell.modelSelection);
    return newest.model === shell.modelSelection.model ? undefined : newest;
  });
  return { of, forFreshSession };
};
