import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { ThreadId } from "@t3tools/contracts";
import { useNavigate, useParams } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { CheckIcon, ChevronDownIcon, EllipsisIcon } from "lucide-react";
import { useState } from "react";

import { useSidebarMobile } from "../components/ui/sidebar";
import { cn } from "../lib/utils";
import { buildThreadRouteParams } from "../threadRoutes";
import { BotAvatar, GroupAvatar } from "./BotAvatar";
import {
  botName,
  botRole,
  botStatus,
  latestMessage,
  useBotMainThread,
  useBotManifest,
  useBotProjects,
  useBotRooms,
  type BotRoom,
} from "./botData";
import "./bots.css";

export function messageDate(iso: string | null | undefined, now = new Date()): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (date.toDateString() === now.toDateString())
    return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return "Yesterday";
  if (now.getTime() - date.getTime() < 6 * 86_400_000)
    return date.toLocaleDateString([], { weekday: "long" });
  return date.toLocaleDateString([], { month: "short", day: "numeric" });
}

function useCloseMobileSidebar() {
  const { isMobile, setOpenMobile } = useSidebarMobile();
  return () => {
    if (isMobile) setOpenMobile(false);
  };
}

export function SidebarBots() {
  const gt = useGT();
  const bots = useBotProjects();
  const rooms = useBotRooms();
  const { isMobile } = useSidebarMobile();
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  if (bots.length === 0) return null;
  const toggle = (key: string) => setCollapsed((current) => ({ ...current, [key]: !current[key] }));
  return (
    <div className={cn("bot-sidebar-section mb-2", isMobile && "mobile-home")}>
      <SectionTitle
        label={gt`Bots`}
        count={bots.length}
        collapsed={collapsed.bots === true}
        onToggle={() => toggle("bots")}
      />
      {collapsed.bots !== true && (
        <div className="flex flex-col gap-px">
          {bots.map((project) => (
            <BotRow key={`${project.environmentId}:${project.id}`} project={project} large={isMobile} />
          ))}
        </div>
      )}
      {rooms.length > 0 && (
        <div className="room-list mt-1">
          <SectionTitle
            label={gt`Rooms`}
            count={rooms.length}
            collapsed={collapsed.rooms === true}
            onToggle={() => toggle("rooms")}
          />
          {collapsed.rooms !== true &&
            rooms.map((room) => <RoomRow key={room.name} room={room} large={isMobile} />)}
        </div>
      )}
    </div>
  );
}

function SectionTitle(props: {
  label: string;
  count: number;
  collapsed: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      onClick={props.onToggle}
      aria-expanded={!props.collapsed}
      className="bot-section-title group flex h-7 w-full items-center gap-1 px-2.5 text-[12.5px] text-muted-foreground hover:text-foreground"
    >
      {props.label}
      {props.collapsed && <span className="section-count">{props.count}</span>}
      <ChevronDownIcon
        className={cn(
          "section-chevron size-3 opacity-0 transition group-hover:opacity-100",
          props.collapsed && "-rotate-90",
        )}
      />
    </button>
  );
}

function BotRow(props: { project: EnvironmentProject; large: boolean }) {
  const gt = useGT();
  const navigate = useNavigate();
  const closeMobile = useCloseMobileSidebar();
  const params = useParams({ strict: false });
  const manifest = useBotManifest(props.project);
  const thread = useBotMainThread(props.project, manifest);
  const status = botStatus(thread);
  const name = botName(props.project, manifest);
  const selected =
    thread !== null &&
    params.environmentId === props.project.environmentId &&
    params.threadId === thread.id;
  const latest = latestMessage(thread);
  const preview =
    status === "waiting"
      ? latest
        ? gt`Waiting: ${latest.text}`
        : gt`Waiting for you`
      : (latest?.text ?? (manifest?.label || gt`New bot`));
  const working = status === "working";
  const dot = status === "waiting" ? "needs_you" : status === "failed" ? "failed" : null;
  const openChat = () => {
    if (!manifest?.mainThreadId) return;
    closeMobile();
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(
        scopeThreadRef(props.project.environmentId, manifest.mainThreadId as ThreadId),
      ),
    });
  };
  const openOverview = () => {
    closeMobile();
    void navigate({
      to: "/bots/$environmentId/$projectId",
      params: { environmentId: props.project.environmentId, projectId: props.project.id },
    });
  };
  return (
    <div className="roster-row relative" data-status={status} data-working={working || undefined}>
      <button
        type="button"
        aria-label={gt`Chat with ${name}`}
        aria-current={selected ? "page" : undefined}
        onClick={openChat}
        className={cn(
          "bot-row flex w-full items-center gap-3 rounded-[10px] px-2 py-[9px] text-left transition-colors",
          selected ? "bg-accent" : "hover:bg-accent/60",
        )}
      >
        <BotAvatar project={props.project} size={props.large ? 44 : 36} working={working} />
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-2">
            <span className="bot-row-name block min-w-0 flex-1 truncate text-[13.5px] leading-5 text-foreground">
              {name}
            </span>
            <span className="bot-row-time hidden shrink-0 text-[12px] text-muted-foreground/70">
              {messageDate(latest ? String(latest.updatedAt) : (thread?.updatedAt ?? null))}
            </span>
          </span>
          <span
            className={cn(
              "bot-row-preview flex min-w-0 items-center gap-1.5 text-[12.5px] leading-[18px]",
              status === "waiting" ? "text-warning" : "text-muted-foreground",
            )}
          >
            {status === "done" && <CheckIcon className="size-3.5 shrink-0 opacity-70" aria-hidden />}
            <span className="min-w-0 truncate">{preview.split("\n")[0]}</span>
          </span>
        </span>
        <span className="row-indicators">
          {working && (
            <span className="working-dots row-status" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
          )}
          <span className="row-dot-slot">
            {dot && <span className="semantic-dot" data-dot={dot} aria-hidden="true" />}
          </span>
        </span>
      </button>
      <button
        type="button"
        aria-label={gt`Details for ${name}`}
        title={gt`Details for ${name}`}
        onClick={openOverview}
        className="row-options absolute top-1/2 right-1 grid size-7 -translate-y-1/2 place-items-center rounded-full text-muted-foreground hover:bg-accent"
      >
        <EllipsisIcon className="size-4" />
      </button>
    </div>
  );
}

function RoomRow(props: { room: BotRoom; large: boolean }) {
  const gt = useGT();
  const navigate = useNavigate();
  const closeMobile = useCloseMobileSidebar();
  const params = useParams({ strict: false }) as { roomName?: string };
  const selected = params.roomName === props.room.name;
  const latest = props.room.members
    .map((member) => latestMessage(member.thread))
    .filter((message) => message != null)
    .toSorted((a, b) => String(a.updatedAt).localeCompare(String(b.updatedAt)))
    .at(-1);
  const preview =
    latest?.text.trim() ||
    gt`${props.room.members.length} members`;
  return (
    <div className="relative">
      <button
        type="button"
        aria-current={selected ? "page" : undefined}
        aria-label={gt`Open room ${props.room.name}`}
        onClick={() => {
          closeMobile();
          void navigate({ to: "/rooms/$roomName", params: { roomName: props.room.name } });
        }}
        className={cn(
          "bot-row flex w-full items-center gap-3 rounded-[10px] px-2 py-[9px] text-left transition-colors",
          selected ? "bg-accent" : "hover:bg-accent/60",
        )}
      >
        <span className="relative shrink-0">
          <GroupAvatar
            members={props.room.members.map((member) => member.project)}
            size={props.large ? 44 : 36}
          />
        </span>
        <span className="min-w-0 flex-1 pr-7">
          <span className="bot-row-name block truncate text-[13.5px] leading-5 text-foreground">
            {props.room.name}
          </span>
          <span className="bot-row-preview flex min-w-0 items-center gap-1.5 text-[12.5px] leading-[18px] text-muted-foreground">
            <span className="min-w-0 truncate">{preview.split("\n")[0]}</span>
          </span>
        </span>
      </button>
    </div>
  );
}
