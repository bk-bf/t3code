import { RegistryContext } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  AuthSourceControlWriteScope,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type AuthSessionState,
  type ScopedThreadRef,
  ThreadIssueLink,
  type ThreadPullRequestLink,
  type AssistantCitation,
  MessageId,
  type UserTask,
  type VcsRef,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { ComponentProps } from "react";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const decodeIssueLink = Schema.decodeUnknownSync(ThreadIssueLink);
const SCRATCH_ROOT = "/home/user/.t3/scratch";

const state = vi.hoisted(() => ({
  workspaceRoot: "",
  folder: "",
  pullRequests: [] as unknown[],
  issues: [] as unknown[],
  configLoaded: true,
  configAtom: null as unknown,
  hasServerThread: true,
  statusAtom: null as unknown,
  refsAtom: null as unknown,
}));

// The read of t3.json is a cache: a re-read is the only way to see what is on disk now.
const t3File = vi.hoisted(() => ({
  disk: "",
  cached: "",
  listeners: new Set<() => void>(),
}));

vi.mock(import("~/components/files/projectFilesQueryState"), async (importOriginal) => {
  const actual = await importOriginal();
  const { useSyncExternalStore } = await import("react");
  return {
    ...actual,
    useProjectFileQuery: ((_environmentId: unknown, _cwd: string, relativePath: string | null) => {
      const contents = useSyncExternalStore(
        (listener) => {
          t3File.listeners.add(listener);
          return () => t3File.listeners.delete(listener);
        },
        () => t3File.cached,
      );
      const refresh = () => {
        t3File.cached = t3File.disk;
        for (const listener of t3File.listeners) listener();
      };
      const data =
        relativePath === "t3.json" && contents !== ""
          ? { relativePath, contents, byteLength: contents.length, truncated: false }
          : null;
      return {
        data,
        error: null,
        isPending: false,
        readError: null,
        isNotFile: false,
        isFile: data !== null,
        refresh,
      };
    }) as never,
  };
});

const userTaskUpdates = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock(import("~/state/use-orchestration-command"), async (importOriginal) => {
  const actual = await importOriginal();
  const { threadEnvironment } = await import("~/state/threads");
  return {
    ...actual,
    useOrchestrationCommand: ((command: unknown, ...rest: unknown[]) => {
      const run = (actual.useOrchestrationCommand as (...args: unknown[]) => unknown)(
        command,
        ...rest,
      );
      return command === threadEnvironment.updateUserTask ? userTaskUpdates.run : run;
    }) as never,
  };
});

vi.mock(import("~/state/entities"), async (importOriginal) => {
  const threadShell = (ref: unknown) =>
    ref === null || !state.hasServerThread
      ? null
      : {
          id: "thread",
          environmentId: "environment",
          projectId: "project",
          worktreePath: state.folder,
          branch: null,
          runtime: null,
          pullRequests: state.pullRequests,
          issues: state.issues,
        };
  return {
    ...(await importOriginal()),
    useProject: ((ref: unknown) =>
      ref === null
        ? null
        : {
            id: "project",
            environmentId: "environment",
            title: state.workspaceRoot === SCRATCH_ROOT ? "No project" : "plain",
            workspaceRoot: state.workspaceRoot,
            scripts: [],
          }) as never,
    useProjects: (() => []) as never,
    useQuietThreadShell: threadShell as never,
    readThreadShell: threadShell as never,
    useThreadIssueLinks: (() => state.issues) as never,
    useServerConfigs: (() =>
      new Map(
        state.configLoaded
          ? [
              [
                EnvironmentId.make("environment"),
                {
                  scratchWorkspaceRoot: SCRATCH_ROOT,
                  environment: { capabilities: { pullRequests: true } },
                },
              ],
            ]
          : [],
      )) as never,
  };
});
vi.mock(import("~/state/server"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: (() => state.configAtom) as never,
    },
  };
});
vi.mock(import("~/state/session"), async (importOriginal) => {
  const actual = await importOriginal();
  const session = Atom.make(
    AsyncResult.success({
      authenticated: true,
      scopes: [AuthSourceControlWriteScope],
      auth: {
        policy: "remote-reachable",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["bearer-access-token"],
        sessionCookieName: "t3_session",
      },
    } as const satisfies AuthSessionState),
  );
  return {
    ...actual,
    environmentSession: {
      ...actual.environmentSession,
      sessionStateAtom: (() => session) as never,
    },
  };
});
// Neither folder is a repository by default, which is what the server reports for both.
vi.mock(import("~/state/vcs"), async (importOriginal) => {
  const actual = await importOriginal();
  const notARepo = Atom.make(
    AsyncResult.success({
      isRepo: false,
      hasPrimaryRemote: false,
      isDefaultRef: false,
      refName: null,
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
      hasUpstream: false,
      aheadCount: 0,
      behindCount: 0,
      aheadOfDefaultCount: 0,
      pr: null,
    }),
  );
  return {
    ...actual,
    vcsEnvironment: {
      ...actual.vcsEnvironment,
      status: (() => state.statusAtom ?? notARepo) as never,
      listRefs: (() => state.refsAtom) as never,
      refreshLocalStatusForPicker: {
        ...actual.vcsEnvironment.refreshLocalStatusForPicker,
        run: () => Effect.void,
      } as never,
      switchRef: {
        ...actual.vcsEnvironment.switchRef,
        run: (_registry: unknown, target: { input: { refName: string } }) =>
          Effect.succeed({ refName: target.input.refName }),
      } as never,
    },
  };
});

import { render } from "../../../test/render";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { assistantCitationFromLocation } from "../../lib/assistantCitationNavigation";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useRightPanelStore } from "../../rightPanelStore";
import { PopoverCreateHandle } from "../ui/popover";
import { ChatCanvasContext } from "./ChatCanvasContext";
import { resolveChatCanvasLayout } from "./chatCanvasLayout";
import { toastManager } from "../ui/toast";
import { ThreadDetailsPanel } from "./ThreadDetailsPanel";

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
};
const container = { width: 1200, height: 800 };
const placement = { x: 908, y: 0, right: 12, width: 280, height: 400 } as const;

function setup(input: {
  workspaceRoot: string;
  folder: string;
  pullRequests?: ThreadPullRequestLink[];
  issues?: ThreadIssueLink[];
  configLoaded?: boolean;
  hasServerThread?: boolean;
  repo?: { currentBranch: string; refs: readonly VcsRef[] };
  workingTree?: { insertions: number; deletions: number };
  draftId?: DraftId;
}) {
  state.configLoaded = input.configLoaded ?? true;
  if (state.configAtom === null) {
    state.configAtom = Atom.make<unknown>(undefined);
  }
  appAtomRegistry.set(
    state.configAtom as Atom.Writable<unknown>,
    state.configLoaded
      ? {
          scratchWorkspaceRoot: SCRATCH_ROOT,
          environment: { capabilities: { pullRequests: true } },
          settings: {},
        }
      : undefined,
  );
  state.workspaceRoot = input.workspaceRoot;
  state.folder = input.folder;
  state.pullRequests = input.pullRequests ?? [];
  state.issues = input.issues ?? [];
  state.hasServerThread = input.hasServerThread ?? true;
  state.statusAtom = input.repo
    ? Atom.make(
        AsyncResult.success({
          isRepo: true,
          hasPrimaryRemote: true,
          isDefaultRef: false,
          refName: input.repo.currentBranch,
          hasWorkingTreeChanges: input.workingTree !== undefined,
          workingTree: {
            rootPath: input.workspaceRoot,
            files: [],
            insertions: input.workingTree?.insertions ?? 0,
            deletions: input.workingTree?.deletions ?? 0,
          },
          hasUpstream: false,
          aheadCount: 0,
          behindCount: 0,
          aheadOfDefaultCount: 0,
          pr: null,
        }),
      )
    : null;
  state.refsAtom = input.repo
    ? Atom.make(
        AsyncResult.success({
          refs: input.repo.refs,
          isRepo: true,
          hasPrimaryRemote: true,
          nextCursor: null,
          totalCount: input.repo.refs.length,
        }),
      )
    : null;
  useRightPanelStore.setState({ threadPanelVisibilityByThreadKey: {} });
  const anchor = document.createElement("div");
  document.body.append(anchor);
  return {
    anchor: { current: anchor },
    handle: PopoverCreateHandle(),
    [Symbol.dispose]: () => {
      if (input.draftId) useComposerDraftStore.getState().clearDraftThread(input.draftId);
      anchor.remove();
    },
  };
}

const machines = (["This Mac", "Server"] as const).map((label, index) => ({
  environmentId: EnvironmentId.make(index === 0 ? "environment" : "other"),
  projectId: ProjectId.make("project"),
  label,
  isPrimary: index === 0,
  machine: "server" as const,
}));

function Panel({
  fixture,
  draftId,
  draftEnvMode,
  worktreePath,
  isGitRepo = false,
  offersWorkspaceModes = false,
  forceNewWorktree = false,
  onMachines = false,
  withScripts = false,
  userTasks = [],
  parentUserTasks = null,
  onAnswerUserTask,
}: {
  fixture: ReturnType<typeof setup>;
  draftId?: DraftId;
  /** Renders an unsent draft in this mode instead of a started thread. */
  draftEnvMode?: "local" | "worktree";
  worktreePath?: string | null;
  isGitRepo?: boolean;
  offersWorkspaceModes?: boolean;
  forceNewWorktree?: boolean;
  onMachines?: boolean;
  withScripts?: boolean;
  userTasks?: ReadonlyArray<UserTask>;
  parentUserTasks?: ComponentProps<typeof ThreadDetailsPanel>["parentUserTasks"];
  onAnswerUserTask?: (passage: AssistantCitation, activation: string) => void;
}) {
  const noop = () => {};
  const scriptResult = async () => ({ ok: true }) as never;
  return (
    <RegistryContext.Provider value={appAtomRegistry}>
      <ChatCanvasContext
        value={{
          container,
          lane: { padding: 48, minChatWidth: 640 },
          layout: resolveChatCanvasLayout({ container, preview: null }),
          previewKey: null,
          measureDetailsCard: noop,
          detailsCardTopInset: 0,
          preferredDetailsCard: placement,
          detailsCardPlacement: placement,
        }}
      >
        <ThreadDetailsPanel
          anchor={fixture.anchor}
          handle={fixture.handle}
          environmentId={threadRef.environmentId}
          threadId={threadRef.threadId}
          projectId={ProjectId.make("project")}
          {...(draftId ? { draftId } : {})}
          composerDraftTarget={draftId ?? threadRef}
          worktreePath={
            worktreePath !== undefined
              ? worktreePath
              : draftEnvMode === undefined
                ? state.folder
                : null
          }
          isServerThread={draftEnvMode === undefined}
          activeProjectName={state.workspaceRoot === SCRATCH_ROOT ? "No project" : "plain"}
          activeProjectScripts={withScripts ? [] : undefined}
          preferredScriptId={null}
          keybindings={[]}
          availableEditors={[]}
          showOpenInPicker={false}
          openInShortcutEnabled={false}
          gitCwd={state.folder}
          workspaceMutationId={null}
          isGitRepo={isGitRepo}
          offersWorkspaceModes={offersWorkspaceModes}
          forceNewWorktree={forceNewWorktree}
          envLocked={draftEnvMode === undefined}
          availableEnvironments={onMachines ? machines : []}
          {...(onMachines ? { onEnvironmentChange: noop } : {})}
          onEnvModeChange={noop}
          envMode={draftEnvMode ?? "local"}
          startFromOrigin={false}
          onStartFromOriginChange={noop}
          onComposerFocusRequest={noop}
          onRunProjectScript={noop}
          onAddProjectScript={scriptResult}
          onUpdateProjectScript={scriptResult}
          onDeleteProjectScript={scriptResult}
          usage={{} as never}
          taskList={
            userTasks.length === 0
              ? null
              : ({
                  steps: [{ id: "1", text: "Measure the frame times", status: "running" }],
                } as never)
          }
          userTasks={userTasks}
          parentUserTasks={parentUserTasks}
          onAnswerUserTask={onAnswerUserTask}
        />
      </ChatCanvasContext>
    </RegistryContext.Provider>
  );
}

it("updates the draft base branch instead of checking out a previous worktree when forceNewWorktree is set", async () => {
  const worktreePath = "/work/repo/.t3/worktrees/prev";
  const draftId = DraftId.make("multi-model-draft");
  using fixture = setup({
    workspaceRoot: "/work/repo",
    folder: worktreePath,
    hasServerThread: false,
    repo: {
      currentBranch: "t3/previous",
      refs: [
        { name: "t3/previous", current: true, isDefault: false, worktreePath },
        { name: "feature", current: false, isDefault: false, worktreePath: null },
        { name: "main", current: false, isDefault: true, worktreePath: "/work/repo" },
      ],
    },
    draftId,
  });
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(
    scopeProjectRef(threadRef.environmentId, ProjectId.make("project")),
    draftId,
  );
  store.setDraftThreadContext(draftId, {
    branch: "t3/previous",
    worktreePath,
    envMode: "worktree",
  });

  await using _screen = await render(
    <Panel
      fixture={fixture}
      draftId={draftId}
      draftEnvMode="worktree"
      worktreePath={worktreePath}
      isGitRepo
      offersWorkspaceModes
      forceNewWorktree
    />,
  );

  const branchTrigger = page.getByRole("combobox", { name: /^Branch:/ });
  await expect.element(branchTrigger).toHaveAccessibleName("Branch: From t3/previous");
  await branchTrigger.click();
  await page.getByRole("option", { name: "feature", exact: true }).click();

  await expect.element(branchTrigger).toHaveAccessibleName("Branch: From feature");
  expect(useComposerDraftStore.getState().getDraftSession(draftId)).toMatchObject({
    branch: "feature",
    worktreePath: null,
    envMode: "worktree",
  });
});

it("names the Changes row's line counts in words for screen readers", async () => {
  using fixture = setup({
    workspaceRoot: "/work/repo",
    folder: "/work/repo",
    repo: {
      currentBranch: "feature",
      refs: [{ name: "feature", current: true, isDefault: false, worktreePath: "/work/repo" }],
    },
    workingTree: { insertions: 84, deletions: 2 },
  });

  await using _screen = await render(<Panel fixture={fixture} isGitRepo />);

  const changes = page.getByRole("button", { name: /^Changes/ });
  await expect.element(changes).toHaveAccessibleName(/84 additions, 2 deletions/);
});

it("lists a linked issue when the project root is not a repository", async () => {
  using fixture = setup({
    workspaceRoot: "/work/plain",
    folder: "/work/plain",
    issues: [
      decodeIssueLink({
        tracker: "jira",
        host: "example.atlassian.net",
        scope: "PROJ",
        key: "PROJ-7",
        projectId: "project",
        url: "https://example.atlassian.net/browse/PROJ-7",
        source: "agent",
        linkedAt: "2026-12-10T00:00:00.000Z",
        displayKey: "PROJ-7",
        title: "Linked from a plain folder",
      }),
    ],
  });

  await using _screen = await render(<Panel fixture={fixture} />);

  await expect
    .element(page.getByRole("link", { name: "Issue PROJ-7: Linked from a plain folder" }))
    .toBeInTheDocument();
});

const userTask = (id: string, title: string): UserTask => ({
  id,
  title,
  passage: {
    messageId: MessageId.make(`message-${id}`),
    text: `Why ${title}`,
    start: 4,
    end: 4 + `Why ${title}`.length,
    prefix: "",
    suffix: "",
  },
  createdAt: "2026-12-24T15:46:00.000Z",
});

it("lists what waits for the user above everything else, and opens the passage of the clicked task", async () => {
  using fixture = setup({ workspaceRoot: "/work/repo", folder: "/work/repo" });
  await using screen = await render(
    <Panel
      fixture={fixture}
      userTasks={[userTask("a", "Merge the faster path?"), userTask("b", "Keep the old save?")]}
      onAnswerUserTask={() => {}}
    />,
  );
  const headings = page.getByRole("heading");
  await expect.element(headings.first()).toHaveTextContent("Waiting for you");
  await expect.element(page.getByText(/Measure the frame times/)).toBeVisible();

  await page.getByRole("button", { name: "Keep the old save?", exact: true }).click();
  await expect
    .poll(() => assistantCitationFromLocation(screen.router!.state.location.href))
    .toMatchObject({ ...threadRef, messageId: "message-b", text: "Why Keep the old save?" });
});

it("lists the parent's tasks in a helper chat, and opens them in the parent", async () => {
  using fixture = setup({ workspaceRoot: "/work/repo", folder: "/work/repo" });
  const parentRef = { ...threadRef, threadId: ThreadId.make("parent") };
  await using screen = await render(
    <Panel
      fixture={fixture}
      parentUserTasks={{
        threadRef: parentRef,
        title: "Logo scenes",
        tasks: [userTask("a", "Pick the title?")],
      }}
      onAnswerUserTask={() => {}}
    />,
  );
  await expect
    .element(page.getByRole("heading", { name: "Waiting for you · Logo scenes" }))
    .toBeVisible();
  await page.getByRole("button", { name: "Pick the title?", exact: true }).click();
  await expect
    .poll(() => assistantCitationFromLocation(screen.router!.state.location.href))
    .toMatchObject({ ...parentRef, messageId: "message-a" });
});

it("hands the passage of a task to the composer, and only to someone who may answer", async () => {
  using fixture = setup({ workspaceRoot: "/work/repo", folder: "/work/repo" });
  const onAnswer = vi.fn();
  const tasks = [userTask("a", "Merge the faster path?")];
  await using screen = await render(
    <Panel fixture={fixture} userTasks={tasks} onAnswerUserTask={onAnswer} />,
  );
  await page.getByRole("button", { name: "Answer Merge the faster path?" }).click();
  expect(onAnswer).toHaveBeenCalledExactlyOnceWith(
    { version: 1, ...threadRef, ...tasks[0]!.passage },
    screen.router!.state.location.state.assistantCitationActivation,
  );

  await screen.rerender(<Panel fixture={fixture} userTasks={tasks} />);
  await expect
    .element(page.getByRole("button", { name: "Merge the faster path?", exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: /^(Answer|Dismiss) / }))
    .not.toBeInTheDocument();
});

it("renames a task in place, and keeps the old title on Escape and when emptied", async () => {
  using fixture = setup({ workspaceRoot: "/work/repo", folder: "/work/repo" });
  userTaskUpdates.run.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  await using _screen = await render(
    <Panel
      fixture={fixture}
      userTasks={[userTask("a", "Keep the old save?")]}
      onAnswerUserTask={() => {}}
    />,
  );
  const title = page.getByRole("button", { name: "Keep the old save?", exact: true });
  const input = page.getByRole("textbox", { name: "Task title" });

  for (const [typed, key] of [
    ["Something else", "{Escape}"],
    ["  ", "{Enter}"],
  ] as const) {
    await title.dblClick();
    await expect.element(input).toHaveFocus();
    await input.fill(typed);
    await userEvent.keyboard(key);
    await expect.element(title).toBeVisible();
  }
  expect(userTaskUpdates.run).not.toHaveBeenCalled();

  await title.dblClick();
  await input.fill(" Keep the save from 0.7? ");
  await userEvent.keyboard("{Enter}");
  expect(userTaskUpdates.run).toHaveBeenCalledExactlyOnceWith({
    environmentId: threadRef.environmentId,
    input: {
      threadId: threadRef.threadId,
      change: { type: "edit", id: "a", title: "Keep the save from 0.7?" },
    },
  });
  await expect.element(input).not.toBeInTheDocument();
});

it("shows the old title and the error when a rename fails", async () => {
  using fixture = setup({ workspaceRoot: "/work/repo", folder: "/work/repo" });
  userTaskUpdates.run
    .mockReset()
    .mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("The thread is read-only."))));
  const toast = vi.spyOn(toastManager, "add");
  onTestFinished(() => toast.mockRestore());
  await using _screen = await render(
    <Panel
      fixture={fixture}
      userTasks={[userTask("a", "Keep the old save?")]}
      onAnswerUserTask={() => {}}
    />,
  );
  const title = page.getByRole("button", { name: "Keep the old save?", exact: true });
  await title.dblClick();
  await page.getByRole("textbox", { name: "Task title" }).fill("Another title");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(toast).toHaveBeenCalledWith({
      type: "error",
      title: "Failed to rename task",
      description: "The thread is read-only.",
    }),
  );
  await expect.element(title).toBeVisible();
});
