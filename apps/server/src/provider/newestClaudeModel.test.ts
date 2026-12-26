import { describe, expect, it } from "@effect/vitest";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";

import { withNewestClaudeModel } from "./newestClaudeModel.ts";

const instanceId = ProviderInstanceId.make("claudeAgent");

const model = (
  slug: string,
  aliases: ReadonlyArray<string> = [],
  overrides: Partial<ServerProviderModel> = {},
): ServerProviderModel => ({
  slug,
  name: slug,
  aliases: [...aliases],
  isCustom: false,
  capabilities: null,
  ...overrides,
});

const provider = (
  models: ReadonlyArray<ServerProviderModel>,
  driver = "claudeAgent",
): ServerProvider => ({
  instanceId,
  driver: ProviderDriverKind.make(driver),
  enabled: true,
  installed: true,
  status: "ready",
  version: null,
  auth: { status: "authenticated" },
  checkedAt: "2026-12-25T00:00:00Z",
  models: [...models],
  slashCommands: [],
  skills: [],
});

const catalog = [
  model("claude-opus-5-6", ["opus", "opus-5.6"]),
  model("claude-opus-5-5", ["opus-5.5"]),
  model("claude-opus-5", ["opus-5"]),
  model("claude-sonnet-5-6", ["sonnet"]),
  model("claude-haiku-5-5", ["haiku"]),
];

const resolve = (
  name: string,
  models: ReadonlyArray<ServerProviderModel> = catalog,
  driver?: string,
) => withNewestClaudeModel([provider(models, driver)], { instanceId, model: name }).model;

describe("withNewestClaudeModel", () => {
  it.each([
    ["opus", "claude-opus-5-6"],
    ["Opus", "claude-opus-5-6"],
    ["sonnet", "claude-sonnet-5-6"],
    ["claude-opus-5-5", "claude-opus-5-6"],
    ["opus-5.5", "claude-opus-5-6"],
    ["claude-opus-5-5[1m]", "claude-opus-5-6"],
    ["claude-opus-4-20250514", "claude-opus-5-6"],
    ["claude-3-5-sonnet-20241022", "claude-sonnet-5-6"],
    ["claude-haiku-5-5", "claude-haiku-5-5"],
  ])("runs %s as %s", (stored, expected) => {
    expect(resolve(stored)).toBe(expected);
  });

  it("keeps a model newer than the one the list calls newest", () => {
    expect(resolve("claude-opus-5-7")).toBe("claude-opus-5-7");
    expect(resolve("claude-opus-6")).toBe("claude-opus-6");
  });

  it("keeps the stored model when the list is empty or has no such alias", () => {
    expect(resolve("claude-opus-5-5", [])).toBe("claude-opus-5-5");
    expect(resolve("opus", [])).toBe("opus");
    expect(resolve("claude-opus-5-5", [model("claude-opus-5-5")])).toBe("claude-opus-5-5");
  });

  it("leaves custom models and other providers alone", () => {
    expect(
      resolve("claude-opus-5-5-mine", [
        ...catalog,
        model("claude-opus-5-5-mine", [], { isCustom: true }),
      ]),
    ).toBe("claude-opus-5-5-mine");
    expect(resolve("claude-opus-5-5", catalog, "cursor")).toBe("claude-opus-5-5");
  });

  it("carries the options the newer model offers and drops the rest", () => {
    const newest = model("claude-opus-5-6", ["opus"], {
      capabilities: {
        optionDescriptors: [
          {
            id: "effort",
            label: "Reasoning",
            type: "select",
            options: [
              { id: "medium", label: "Medium", isDefault: true },
              { id: "high", label: "High" },
            ],
          },
        ],
      },
    });
    const options = (stored: ModelSelection["options"]) =>
      withNewestClaudeModel([provider([newest])], {
        instanceId,
        model: "claude-opus-4-6",
        ...(stored === undefined ? {} : { options: stored }),
      }).options;
    expect(
      options([
        { id: "effort", value: "high" },
        { id: "contextWindow", value: "200k" },
      ]),
    ).toEqual([{ id: "effort", value: "high" }]);
    expect(options([{ id: "effort", value: "gone" }])).toEqual([{ id: "effort", value: "medium" }]);
    expect(options(undefined)).toBeUndefined();
  });
});
