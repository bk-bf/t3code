import type { ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpScheduleTaskInput,
} from "@t3tools/contracts/orchestratorMcp";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";

import {
  loadProvidersWithCurrentModels,
  withNewestClaudeModel,
} from "../provider/newestClaudeModel.ts";
import type { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import {
  providerOptionDescriptors,
  refuseAgentModePick,
  resolveRuntimeMode,
} from "./delegatedTaskModes.ts";
import * as OrchestratorMcp from "./OrchestratorMcpService.ts";

const failure = (code: OrchestratorMcpFailure["code"], message: string) =>
  new OrchestratorMcpFailure({ code, message });

export const validateModelSelection = Effect.fn("mcp.validateModelSelection")(function* (
  provider: ServerProvider | undefined,
  requested: ModelSelection,
  caller: {
    readonly runtimeMode: RuntimeMode;
    readonly heldOptions: ReadonlyArray<ProviderOptionSelection> | undefined;
    readonly savedIn?: Parameters<typeof OrchestratorMcp.savedModelOptions>[0] | undefined;
  },
): Effect.fn.Return<ModelSelection, OrchestratorMcpFailure> {
  yield* refuseAgentModePick({
    callerRuntimeMode: caller.runtimeMode,
    picked: requested.options,
    descriptors: providerOptionDescriptors(provider),
    held: caller.heldOptions,
  });
  if (provider === undefined) return requested;
  const { model } = withNewestClaudeModel([provider], requested);
  const optionCatalogModel = OrchestratorMcp.modelCatalogSwitchedByOptions(
    provider,
    model,
    requested.options,
  );
  if (optionCatalogModel === undefined)
    yield* OrchestratorMcp.requireAdvertisedModel(provider, model);
  const savedOptions =
    requested.options === undefined && caller.savedIn !== undefined
      ? OrchestratorMcp.savedModelOptions(caller.savedIn, provider, model)
      : undefined;
  if (savedOptions !== undefined) return { ...requested, model, options: savedOptions };
  const options = yield* OrchestratorMcp.validateModelOptions(
    provider,
    model,
    requested.options,
    optionCatalogModel,
  );
  return { ...requested, model, ...(options === undefined ? {} : { options }) };
});

export const requireNewThreadPerRun = (
  threadId: ScheduledTask["threadId"],
  input: Pick<OrchestratorMcpScheduleTaskInput, "modelSelection" | "workspaceStrategy">,
) =>
  threadId === null || (input.modelSelection === undefined && input.workspaceStrategy === undefined)
    ? Effect.void
    : Effect.fail(
        failure(
          "invalid_request",
          "A task that posts in a bound thread uses that thread's model and folder. Leave out modelSelection and workspaceStrategy, or pass bindToCurrentThread: false for a new thread per run.",
        ),
      );

/** What the next run of a task starts on; a bound thread keeps its own model and folder. */
export const scheduledTaskRunsOn = (
  task: ScheduledTask,
  providers: ReadonlyArray<ServerProvider>,
) =>
  task.threadId === null
    ? {
        modelSelection: withNewestClaudeModel(providers, task.modelSelection),
        workspaceStrategy: { type: task.workspaceStrategy.type },
      }
    : {};

export const makeScheduledTaskModel = <E2>(deps: {
  readonly providerRegistry: ProviderRegistry["Service"];
  readonly scanWorkspace: (
    instanceId: ServerProvider["instanceId"],
    cwd: string,
  ) => Effect.Effect<ReadonlyArray<ServerProvider>, E2>;
}) =>
  Effect.fn("OrchestratorMcpService.scheduledTaskModel")(function* <E, E3>(
    requested: ModelSelection | undefined,
    task: {
      readonly project: Effect.Effect<{ readonly workspaceRoot: string }, E>;
      readonly runtimeMode: RuntimeMode;
      readonly held: ModelSelection | undefined;
      readonly unasked: Effect.Effect<ModelSelection, E3>;
    },
  ) {
    if (requested === undefined) {
      return { modelSelection: yield* task.unasked, runtimeMode: task.runtimeMode };
    }
    const { instanceId } = requested;
    const { workspaceRoot } = yield* task.project;
    const validate = Effect.fnUntraced(function* (providers: ReadonlyArray<ServerProvider>) {
      const provider = OrchestratorMcp.withWorkspaceModels(providers, workspaceRoot).find(
        (candidate) => candidate.instanceId === instanceId,
      );
      if (provider === undefined)
        return yield* failure(
          "provider_unavailable",
          `Provider instance ${instanceId} is not registered.`,
        );
      const modelSelection = yield* validateModelSelection(provider, requested, {
        runtimeMode: task.runtimeMode,
        heldOptions: task.held?.instanceId === instanceId ? task.held.options : undefined,
      });
      const runtimeMode = yield* resolveRuntimeMode(task.runtimeMode, undefined, {
        modelSelection,
        supportedRuntimeModes: provider.supportedRuntimeModes,
      });
      return { modelSelection, runtimeMode };
    });
    return yield* validate(yield* loadProvidersWithCurrentModels(deps.providerRegistry)).pipe(
      Effect.catchIf(
        (error) => error.code === "model_unavailable",
        () => deps.scanWorkspace(instanceId, workspaceRoot).pipe(Effect.flatMap(validate)),
      ),
    );
  });
