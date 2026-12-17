import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject, EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type {
  EnvironmentId,
  ModelSelection,
  ProjectId,
  ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import { resolveThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import { formatModelSlugName } from "@t3tools/shared/model";
import { useMessages } from "gt-react";

import { useEnvironmentProviders } from "../state/environments";
import { useProject, useProjects, useThreadShell, useThreadShells } from "../state/entities";
import { projectEnvironment } from "../state/projects";
import { useEnvironmentQuery } from "../state/query";

export const THREEBOT_URL = "https://threebot.callmedaddy.dedyn.io";

const BOT_AVATAR_PATH = /^\.bot\/avatar-[0-9a-f]+\.svg$/;

export type BotManifest = {
  readonly name: string;
  readonly label: string;
  readonly color: string;
  readonly primary: boolean;
  readonly creator: boolean;
  readonly mainThreadId: string | null;
  readonly model: ModelSelection | null;
};

export type BotStatus = "new" | "waiting" | "working" | "failed" | "done" | "idle";

export function isBotProject(project: Pick<EnvironmentProject, "faviconPath">): boolean {
  return project.faviconPath != null && BOT_AVATAR_PATH.test(project.faviconPath);
}

export function useBotProjects(): ReadonlyArray<EnvironmentProject> {
  return useProjects().filter(isBotProject);
}

export function useBotProject(environmentId: EnvironmentId, projectId: ProjectId) {
  return useProject(scopeProjectRef(environmentId, projectId));
}

function parseManifest(contents: string): BotManifest | null {
  try {
    const raw: unknown = JSON.parse(contents);
    if (raw === null || typeof raw !== "object") return null;
    const value = raw as Record<string, unknown>;
    const text = (key: string) => (typeof value[key] === "string" ? (value[key] as string) : "");
    const model = value.model;
    return {
      name: text("name"),
      label: text("label"),
      color: text("color"),
      primary: value.primary === true,
      creator: value.creator === true,
      mainThreadId: text("mainThreadId") || null,
      model:
        model !== null &&
        typeof model === "object" &&
        typeof (model as Record<string, unknown>).model === "string"
          ? (model as ModelSelection)
          : null,
    };
  } catch {
    return null;
  }
}

export function useBotManifest(project: EnvironmentProject | null): BotManifest | null {
  const query = useEnvironmentQuery(
    project
      ? projectEnvironment.readFile({
          environmentId: project.environmentId,
          input: { cwd: project.workspaceRoot, relativePath: ".bot/bot.json", allowMissing: true },
        })
      : null,
    useMessages(),
  );
  const contents = query.data?.exists === false ? null : (query.data?.contents ?? null);
  return contents === null ? null : parseManifest(contents);
}

export function useBotMainThread(
  project: EnvironmentProject | null,
  manifest: BotManifest | null,
): EnvironmentThreadShell | null {
  return useThreadShell(
    project && manifest?.mainThreadId
      ? scopeThreadRef(project.environmentId, manifest.mainThreadId as ThreadId)
      : null,
  );
}

export function botStatus(thread: EnvironmentThreadShell | null): BotStatus {
  if (!thread) return "new";
  switch (resolveThreadListStatus(thread)) {
    case "approval":
    case "input":
    case "request":
      return "waiting";
    case "preparing":
    case "working":
      return "working";
    case "failed":
    case "limited":
      return "failed";
    default:
      return thread.latestRun?.status === "completed" ? "done" : "idle";
  }
}

export function latestMessage(thread: EnvironmentThreadShell | null) {
  return thread?.source.latestVisibleMessage ?? null;
}

export function threadStatusWord(thread: EnvironmentThreadShell | null): string | null {
  if (!thread) return null;
  const status = botStatus(thread);
  if (status === "waiting") return "Waiting";
  if (status === "working") return "Working";
  if (status === "failed") return "Failed";
  switch (thread.latestRun?.status ?? "idle") {
    case "completed":
      return "Done";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
    case "interrupted":
      return "Stopped";
    case "rolled_back":
      return "Rolled back";
    default:
      return "Idle";
  }
}

export function botRole(manifest: BotManifest | null): "Main Bot" | "Creator" | null {
  if (manifest?.primary) return "Main Bot";
  if (manifest?.creator) return "Creator";
  return null;
}

export function botName(project: EnvironmentProject, manifest: BotManifest | null): string {
  return manifest?.name || project.title;
}

export type BotRoom = {
  readonly name: string;
  readonly members: ReadonlyArray<{
    readonly project: EnvironmentProject;
    readonly thread: EnvironmentThreadShell;
  }>;
  readonly updatedAt: string | null;
};

function shellUpdatedAt(thread: EnvironmentThreadShell): string | null {
  return thread.latestUserMessageAt ?? thread.updatedAt;
}

export function useBotRooms(): ReadonlyArray<BotRoom> {
  const projects = useBotProjects();
  const shells = useThreadShells();
  const byKey = new Map(projects.map((p) => [`${p.environmentId}:${p.id}`, p] as const));
  const rooms = new Map<string, BotRoom["members"][number][]>();
  for (const thread of shells) {
    if (!thread.title.startsWith("#") || thread.archivedAt) continue;
    const project = byKey.get(`${thread.environmentId}:${thread.projectId}`);
    if (!project) continue;
    const name = thread.title.slice(1);
    const members = rooms.get(name) ?? [];
    members.push({ project, thread });
    rooms.set(name, members);
  }
  return [...rooms].map(([name, members]) => ({
    name,
    members,
    updatedAt:
      members
        .map((member) => shellUpdatedAt(member.thread))
        .filter((at): at is string => at !== null)
        .toSorted()
        .at(-1) ?? null,
  }));
}

export function useBotRoom(name: string): BotRoom | null {
  return useBotRooms().find((room) => room.name === name) ?? null;
}

export function useProviderFor(
  environmentId: EnvironmentId,
  selection: ModelSelection | null,
): ServerProvider | null {
  const providers = useEnvironmentProviders().get(environmentId) ?? [];
  if (!selection) return null;
  return providers.find((provider) => provider.instanceId === selection.instanceId) ?? null;
}

export function modelName(selection: ModelSelection, provider: ServerProvider | null): string {
  const model = provider?.models.find((candidate) => candidate.slug === selection.model);
  return model?.shortName ?? model?.name ?? formatModelSlugName(selection.model);
}

function titleCase(value: string): string {
  return value.length === 0 ? value : value[0]!.toUpperCase() + value.slice(1);
}

export function modelOptionsDetail(
  selection: ModelSelection,
  provider: ServerProvider | null,
): string {
  const model = provider?.models.find((candidate) => candidate.slug === selection.model);
  const descriptors = model?.capabilities?.optionDescriptors ?? [];
  const options = Array.isArray(selection.options) ? selection.options : [];
  return options
    .map((option) => {
      const descriptor = descriptors.find((candidate) => candidate.id === option.id);
      if (descriptor?.type === "boolean") {
        return `${descriptor.label} ${option.value === true ? "On" : "Off"}`;
      }
      if (descriptor?.type === "select") {
        return (
          descriptor.options.find((choice) => choice.id === option.value)?.label ??
          titleCase(String(option.value))
        );
      }
      return typeof option.value === "boolean"
        ? `${titleCase(option.id)} ${option.value ? "On" : "Off"}`
        : titleCase(String(option.value));
    })
    .join(" · ");
}

function luminance(hex: string): number | null {
  const match = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!match) return null;
  const channel = (offset: number) => {
    const value = Number.parseInt(match[1]!.slice(offset, offset + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4);
}

export function botBubbleStyle(color: string | undefined): Record<string, string> {
  const fill = color ? luminance(color) : null;
  if (fill === null || !color) return {};
  const onWhite = 1.05 / (fill + 0.05);
  const onDark = (fill + 0.05) / (luminance("#141414")! + 0.05);
  return { "--bot-color": color, "--bot-bubble-fg": onWhite >= onDark ? "#fff" : "#141414" };
}
