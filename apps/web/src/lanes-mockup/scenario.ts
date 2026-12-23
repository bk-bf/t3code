import {
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  CLAUDE_PROVIDER,
  assistantItem,
  commandItem,
  run,
  userItem,
  type FakeThread,
} from "./fakeEnvironment";

const NOW = Date.now();
const ago = (minutes: number) => DateTime.makeUnsafe(new Date(NOW - minutes * 60_000));
const iso = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

const CLAUDE = ProviderInstanceId.make("claudeAgent");
const MODEL = { instanceId: CLAUDE, model: "claude-fable-5-2" };
export const PROVIDERS = [
  {
    ...CLAUDE_PROVIDER,
    models: [
      { slug: "claude-fable-5-2", name: "Fable 5.2", isCustom: false, capabilities: null },
      { slug: "claude-haiku-5-5", name: "Haiku 5.5", isCustom: false, capabilities: null },
    ],
  },
];

const FANTASIA = ProjectId.make("project-fantasia4x");
const DASHBOARD = ProjectId.make("project-dashboard");
const HOME = ProjectId.make("project-render");
const TETRA = ProjectId.make("project-tetra");
export const PROJECTS = [
  {
    id: FANTASIA,
    title: "Fantasia4x",
    projectIcon: { kind: "monogram", text: "F", color: "amber" },
  },
  {
    id: DASHBOARD,
    title: "dashboard",
    projectIcon: { kind: "monogram", text: "DD", color: "emerald" },
  },
  { id: TETRA, title: "tetra", projectIcon: { kind: "lucide", name: "shapes", color: "rose" } },
] as const;

const BOTS = { id: "bots", name: "Bots", icon: { kind: "lucide", name: "bot", color: "violet" } };

export type LaneState = "working" | "replied" | "merged";
export interface Lane {
  readonly id: ThreadId;
  readonly parent: ThreadId;
  readonly title: string;
  readonly state: LaneState;
  readonly openedAt: string;
  readonly mergedAt: string | null;
  readonly messages: number;
}

export const LEAD = ThreadId.make("lead");
const PERF = ThreadId.make("perf");
const FORK = ThreadId.make("fork");
const TRAILER = ThreadId.make("trailer");

const LANE_WORKTREE = ThreadId.make("lane-worktree");
const LANE_SWEEP = ThreadId.make("lane-sweep");
const LANE_GATE = ThreadId.make("lane-gate");

export const LANES: ReadonlyArray<Lane> = [
  {
    id: LANE_WORKTREE,
    parent: LEAD,
    title: "Which worktree is pathing in?",
    state: "merged",
    openedAt: iso(19),
    mergedAt: iso(15),
    messages: 4,
  },
  {
    id: LANE_SWEEP,
    parent: LEAD,
    title: "Hold the sweep until landing is green?",
    state: "replied",
    openedAt: iso(6),
    mergedAt: null,
    messages: 2,
  },
  {
    id: LANE_GATE,
    parent: LEAD,
    title: "Last gate run on the caravan map",
    state: "working",
    openedAt: iso(1),
    mergedAt: null,
    messages: 1,
  },
  ...(["a", "b", "c"] as const).map(
    (suffix, index): Lane => ({
      id: ThreadId.make(`lane-fork-${suffix}`),
      parent: FORK,
      title: "Fork lane",
      state: index === 0 ? "replied" : "working",
      openedAt: iso(9 - index),
      mergedAt: null,
      messages: 2,
    }),
  ),
  {
    id: ThreadId.make("lane-perf-a"),
    parent: PERF,
    title: "Perf lane",
    state: "working",
    openedAt: iso(3),
    mergedAt: null,
    messages: 1,
  },
  {
    id: ThreadId.make("lane-trailer-a"),
    parent: TRAILER,
    title: "Trailer lane",
    state: "replied",
    openedAt: iso(12),
    mergedAt: null,
    messages: 2,
  },
];

const lanesById = new Map<string, Lane>(LANES.map((lane) => [lane.id, lane]));
export const laneById = (threadId: string | null | undefined) =>
  threadId == null ? undefined : lanesById.get(threadId);
export const openLanesOf = (threadId: string) =>
  LANES.filter((lane) => lane.parent === threadId && lane.state !== "merged");
export const lanesOf = (threadId: string) => LANES.filter((lane) => lane.parent === threadId);

const itemLanes = new Map<string, Lane>();
export const laneOfItem = (itemId: string | null | undefined) =>
  itemId == null ? undefined : itemLanes.get(itemId);

const issue = (projectId: ProjectId, key: number, title: string) => ({
  tracker: "github" as const,
  host: "github.com",
  scope: "bk-bf/Fantasia4x",
  key: String(key),
  projectId,
  url: `https://github.com/bk-bf/Fantasia4x/issues/${key}`,
  source: "agent" as const,
  linkedAt: iso(300),
  displayKey: `#${key}`,
  title,
});
const issues = (projectId: ProjectId, count: number, first: number) =>
  Array.from({ length: count }, (_, index) =>
    issue(projectId, first + index, `Sample issue ${first + index}`),
  );
const pullRequest = (number: number, title: string) => ({
  host: "github.com",
  repository: "bk-bf/Fantasia4x",
  number,
  url: `https://github.com/bk-bf/Fantasia4x/pull/${number}`,
  source: "agent" as const,
  linkedAt: iso(200),
  snapshot: {
    state: "open" as const,
    title,
    headBranch: "creature-pathing",
    baseBranch: "dev",
    isDraft: false,
    updatedAt: iso(30),
    syncedAt: iso(2),
  },
  stack: null,
});

const working = (minutes: number, runId: string): Partial<OrchestrationV2ThreadShell> => ({
  status: "running",
  activeRunId: RunId.make(runId),
  activityRunStatus: "running",
  activityRunStartedAt: ago(minutes),
  latestRunStartedAt: ago(minutes),
});

const bot = (order: string): Partial<OrchestrationV2ThreadShell> =>
  ({
    group: BOTS,
    pinnedAt: ago(5000),
    pinOrderKey: order,
  }) as Partial<OrchestrationV2ThreadShell>;

function plainThread(
  name: string,
  title: string,
  projectId: ProjectId,
  minutes: number,
  shell: Partial<OrchestrationV2ThreadShell>,
): FakeThread {
  const id = ThreadId.make(name);
  const runId = RunId.make(`${name}-run`);
  const at = ago(minutes);
  return {
    id,
    title,
    projectId,
    modelSelection: MODEL,
    at,
    runs: [run(id, runId, 1, `${name}-user`, MODEL, at)],
    items: [
      userItem(id, runId, `${name}-user`, 0, `${title}: status?`, at),
      assistantItem(id, runId, `${name}-assistant`, 1, "Nothing new since the last check.", false, at),
    ],
    shell: { ...shell, latestUserMessageAt: at, updatedAt: at },
  };
}

function laneThread(
  lane: Lane,
  exchanges: ReadonlyArray<{
    readonly minutes: number;
    readonly user: string;
    readonly assistant: string | null;
  }>,
): { readonly thread: FakeThread; readonly items: ReadonlyArray<OrchestrationV2TurnItem> } {
  const runs = [];
  const items: OrchestrationV2TurnItem[] = [];
  let ordinal = 0;
  for (const [index, exchange] of exchanges.entries()) {
    const runId = RunId.make(`${lane.id}-run-${index}`);
    const at = ago(exchange.minutes);
    const answered = exchange.assistant !== null;
    runs.push(run(lane.id, runId, index + 1, `${lane.id}-user-${index}`, MODEL, at, !answered));
    items.push(userItem(lane.id, runId, `${lane.id}-user-${index}`, ordinal++, exchange.user, at));
    if (exchange.assistant !== null) {
      items.push(
        assistantItem(
          lane.id,
          runId,
          `${lane.id}-assistant-${index}`,
          ordinal++,
          exchange.assistant,
          false,
          at,
        ),
      );
    }
  }
  for (const item of items) itemLanes.set(item.id, lane);
  const last = exchanges.at(-1)!;
  return {
    items,
    thread: {
      id: lane.id,
      title: lane.title,
      projectId: FANTASIA,
      modelSelection: MODEL,
      sideChatOf: lane.parent,
      at: ago(last.minutes),
      runs,
      items,
      shell: {
        latestUserMessageAt: ago(last.minutes),
        ...(lane.state === "working" ? working(last.minutes, `${lane.id}-run-${runs.length - 1}`) : {}),
        ...(lane.state === "merged"
          ? { settledOverride: "settled" as const, settledAt: ago(15) }
          : {}),
      },
    },
  };
}

const worktreeLane = laneThread(LANES[0]!, [
  {
    minutes: 19,
    user: "which worktree is the pathing branch in? i want to look at the flow field code",
    assistant:
      "`~/.t3/worktrees/Fantasia4x/creature-pathing-3f9c`. The flow field is in `src/sim/pathing/flowField.ts`; the cache I changed is `FlowFieldCache`, from line 212.",
  },
  {
    minutes: 17,
    user: "keep that worktree after landing, i'm not done reading",
    assistant: "Kept. I'll skip the cleanup step for it and note that on the pull request.",
  },
]);
const sweepLane = laneThread(LANES[1]!, [
  {
    minutes: 6,
    user: "perf says tps dropped on the caravan map, hold the sweep until landing is green?",
    assistant:
      "Yes. The sweep has not started; I'll hold it until the TPS gate passes and tell Perf. Do you want the gate rerun on the caravan map as well?",
  },
]);
const gateLane = laneThread(LANES[2]!, [
  {
    minutes: 1,
    user: "what did the last gate run report for the caravan map?",
    assistant: null,
  },
]);

function leadThread(): FakeThread {
  const first = RunId.make("lead-run-0");
  const second = RunId.make("lead-run-1");
  const own: OrchestrationV2TurnItem[] = [
    userItem(LEAD, first, "lead-user-0", 0, "where is creature pathing?", ago(52)),
    assistantItem(
      LEAD,
      first,
      "lead-assistant-0",
      1,
      "Ready to land. The flow field cache passes the sim suite and holds 60 TPS on the 400-creature map; pull request 702 is green.",
      false,
      ago(51),
    ),
    userItem(
      LEAD,
      second,
      "lead-user-1",
      2,
      "land it on dev, then start the perf sweep on the caravan map",
      ago(24),
    ),
    assistantItem(
      LEAD,
      second,
      "lead-assistant-1",
      3,
      "Landing first. The chain runs lint, the sim suite and the TPS gate; the sweep starts when it is green.",
      false,
      ago(24),
    ),
    commandItem(LEAD, second, "lead-command-0", 4, "git fetch origin && git rebase origin/dev", ago(23)),
    commandItem(LEAD, second, "lead-command-1", 5, "pnpm chain land creature-pathing", ago(22)),
    assistantItem(
      LEAD,
      second,
      "lead-assistant-2",
      6,
      "Lint and the sim suite are green; the TPS gate is still running. The `creature-pathing-3f9c` worktree stays, as you asked in the lane.",
      false,
      ago(13),
    ),
    commandItem(LEAD, second, "lead-command-2", 7, "pnpm chain wait tps-gate", ago(12), true),
  ];
  const visible = [
    ...own.map((item) => ({ item, sourceThreadId: LEAD })),
    ...[...worktreeLane.items, ...sweepLane.items, ...gateLane.items].map((item) => ({
      item,
      sourceThreadId: item.threadId,
    })),
  ].sort(
    (left, right) =>
      DateTime.toEpochMillis(right.item.startedAt!) * -1 +
      DateTime.toEpochMillis(left.item.startedAt!),
  );
  return {
    id: LEAD,
    title: "Lead",
    projectId: FANTASIA,
    modelSelection: MODEL,
    at: ago(24),
    runs: [
      run(LEAD, first, 1, "lead-user-0", MODEL, ago(52)),
      run(LEAD, second, 2, "lead-user-1", MODEL, ago(24), true),
    ],
    items: own,
    visible,
    issues: issues(FANTASIA, 9, 640),
    pullRequests: [
      pullRequest(702, "Flow field cache for creature pathing"),
      pullRequest(698, "Caravan AI perf sweep harness"),
      pullRequest(695, "Sim suite: 400-creature map"),
    ],
    shell: {
      ...bot("a0"),
      ...working(24, "lead-run-1"),
      runningSubagentCount: 1,
      latestUserMessageAt: ago(24),
      branch: "dev",
    } as Partial<OrchestrationV2ThreadShell>,
  };
}

export const THREADS: ReadonlyArray<FakeThread> = [
  leadThread(),
  worktreeLane.thread,
  sweepLane.thread,
  gateLane.thread,
  {
    ...plainThread("lead-explore", "Explore pathing callers", FANTASIA, 20, working(20, "lead-explore-run")),
    providerSubagentOf: LEAD,
  },
  {
    ...plainThread("perf", "Perf", FANTASIA, 34, bot("a1")),
    issues: issues(FANTASIA, 5, 610),
    pullRequests: [pullRequest(689, "TPS gate on the caravan map")],
  },
  {
    ...plainThread("devops", "DevOps", DASHBOARD, 75, bot("a2")),
    issues: issues(DASHBOARD, 1, 13),
  },
  plainThread("hr", "HR", HOME, 190, bot("a3")),
  {
    ...plainThread("fork", "Fork", HOME, 9, {
      ...bot("a4"),
      ...working(9, "fork-run"),
      runningSubagentCount: 2,
    }),
    issues: issues(HOME, 8, 4),
    pullRequests: [pullRequest(11, "Lanes behind the Labs switch")],
  },
  { ...plainThread("tetra", "Tetra", TETRA, 240, bot("a5")), issues: issues(TETRA, 6, 20) },
  plainThread("trailer", "Cinematic trailer pipeline", FANTASIA, 17, working(17, "trailer-run")),
  plainThread("caravan", "Caravan AI perf sweep", FANTASIA, 41, {
    ...working(41, "caravan-run"),
    runningSubagentCount: 3,
  }),
  plainThread("saves", "Save format migration", FANTASIA, 130, {}),
];
