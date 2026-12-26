import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { resolveLineageViewRef, useLineageViewStore } from "./lineageViewStore";

const environmentId = EnvironmentId.make("env-1");
const ref = (id: string) => scopeThreadRef(environmentId, ThreadId.make(id));
const key = (id: string) => scopedThreadKey(ref(id));

const thread = (
  id: string,
  lineage: {
    parentThreadId?: string;
    relationshipToParent?: "fork" | "subagent";
    delegatedBy?: string;
    archived?: boolean;
  } = {},
) => ({
  id: ThreadId.make(id),
  environmentId,
  archivedAt: lineage.archived ? "2026-12-01T00:00:00.000Z" : null,
  delegatedFrom: lineage.delegatedBy
    ? { environmentId, threadId: ThreadId.make(lineage.delegatedBy), title: lineage.delegatedBy }
    : null,
  lineage: {
    parentThreadId: lineage.parentThreadId ? ThreadId.make(lineage.parentThreadId) : null,
    relationshipToParent: lineage.relationshipToParent ?? null,
    rootThreadId: ThreadId.make(lineage.parentThreadId ?? lineage.delegatedBy ?? id),
  },
});

const threads = [
  thread("lead"),
  thread("other"),
  thread("child", { delegatedBy: "lead", parentThreadId: "lead" }),
  thread("grandchild", { delegatedBy: "child", parentThreadId: "child" }),
  thread("subagent", { parentThreadId: "lead", relationshipToParent: "subagent" }),
  thread("archived-child", { delegatedBy: "lead", parentThreadId: "lead", archived: true }),
];

beforeEach(() => {
  useLineageViewStore.setState({ lastViewedByRowKey: {} });
});

describe("rememberView", () => {
  it("keeps a descendant and forgets it once the row's own thread is open again", () => {
    const { rememberView } = useLineageViewStore.getState();
    rememberView(key("lead"), key("child"));
    expect(useLineageViewStore.getState().lastViewedByRowKey).toEqual({
      [key("lead")]: key("child"),
    });
    rememberView(key("lead"), key("lead"));
    expect(useLineageViewStore.getState().lastViewedByRowKey).toEqual({});
  });
});

describe("resolveLineageViewRef", () => {
  it("reopens the delegated child left open when coming back from another row", () => {
    expect(
      resolveLineageViewRef(ref("lead"), key("other"), { [key("lead")]: key("child") }, threads),
    ).toEqual(ref("child"));
  });

  it("reopens nested children and subagents", () => {
    expect(
      resolveLineageViewRef(ref("lead"), null, { [key("lead")]: key("grandchild") }, threads),
    ).toEqual(ref("grandchild"));
    expect(
      resolveLineageViewRef(ref("lead"), key("other"), { [key("lead")]: key("subagent") }, threads),
    ).toEqual(ref("subagent"));
  });

  it("opens the row's own thread from inside its lineage", () => {
    expect(
      resolveLineageViewRef(ref("lead"), key("lead"), { [key("lead")]: key("child") }, threads),
    ).toEqual(ref("lead"));
  });

  it("opens the row's own thread when the remembered one is gone, archived or moved", () => {
    const resolve = (saved: string) =>
      resolveLineageViewRef(ref("lead"), key("other"), { [key("lead")]: saved }, threads);
    expect(resolve(key("deleted"))).toEqual(ref("lead"));
    expect(resolve(key("archived-child"))).toEqual(ref("lead"));
    expect(resolve(key("other"))).toEqual(ref("lead"));
    expect(resolve("not a key")).toEqual(ref("lead"));
  });
});
