import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject, EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { ChevronRightIcon } from "lucide-react";

import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { ScrollArea } from "../components/ui/scroll-area";
import { SidebarInset } from "../components/ui/sidebar";
import { isElectron } from "../env";
import { buildThreadRouteParams } from "../threadRoutes";
import { BotAvatar, GroupAvatar } from "./BotAvatar";
import {
  THREEBOT_URL,
  botName,
  latestMessage,
  threadStatusWord,
  useBotManifest,
  useBotRoom,
} from "./botData";
import { messageDate } from "./SidebarBots";
import "./bots.css";

export function RoomPage(props: { name: string }) {
  const gt = useGT();
  const room = useBotRoom(props.name);
  const messages = (room?.members ?? [])
    .flatMap((member) => {
      const message = latestMessage(member.thread);
      return message ? [{ ...member, message }] : [];
    })
    .toSorted((a, b) => String(a.message.updatedAt).localeCompare(String(b.message.updatedAt)));
  return (
    <SidebarInset role="main" className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <WorkspacePageHeader electron={isElectron}>
        {room && <GroupAvatar members={room.members.map((member) => member.project)} size={32} />}
        <div className="min-w-0 flex-1">
          <div className="truncate text-[15px] font-medium">{props.name}</div>
          {room && (
            <div className="truncate text-[12px] text-muted-foreground">
              {room.members.map((member) => member.project.title).join(", ")}
            </div>
          )}
        </div>
      </WorkspacePageHeader>
      <ScrollArea className="min-h-0 flex-1" data-bot-chat="">
        <div className="mx-auto flex w-full max-w-[760px] flex-col gap-4 px-4 py-6">
          {!room ? (
            <p className="text-sm text-muted-foreground">{gt`This room has no threads on this server.`}</p>
          ) : (
            <>
              {messages.map((entry) => (
                <RoomMessage
                  key={`${entry.thread.environmentId}:${entry.thread.id}`}
                  project={entry.project}
                  thread={entry.thread}
                  text={entry.message.text}
                  role={entry.message.role}
                  at={String(entry.message.updatedAt)}
                />
              ))}
              <div className="mt-2">
                <div className="mb-1.5 px-1 text-[12.5px] text-muted-foreground">{gt`Members`}</div>
                <div className="overflow-hidden rounded-2xl bg-card">
                  {room.members.map((member) => (
                    <MemberRow
                      key={`${member.thread.environmentId}:${member.thread.id}`}
                      project={member.project}
                      thread={member.thread}
                    />
                  ))}
                </div>
              </div>
              <a
                href={THREEBOT_URL}
                target="_blank"
                rel="noreferrer"
                className="self-center rounded-full bg-secondary px-4 py-2 text-[13px] font-medium text-foreground hover:bg-accent"
              >
                {gt`Post to this room in Threebot`}
              </a>
            </>
          )}
        </div>
      </ScrollArea>
    </SidebarInset>
  );
}

function RoomMessage(props: {
  project: EnvironmentProject;
  thread: EnvironmentThreadShell;
  text: string;
  role: string;
  at: string;
}) {
  const manifest = useBotManifest(props.project);
  const name = botName(props.project, manifest);
  if (props.role !== "assistant") {
    return (
      <div className="flex flex-col items-end" data-message-role="user">
        <div data-user-message-bubble="" className="whitespace-pre-wrap">
          {props.text}
        </div>
      </div>
    );
  }
  return (
    <div className="flex items-end gap-2" data-message-role="assistant">
      <BotAvatar project={props.project} size={28} />
      <div className="flex min-w-0 flex-1 flex-col items-start gap-1">
        <span className="px-1 text-[12px] text-muted-foreground">
          {name} · {messageDate(props.at)}
        </span>
        <div data-thread-find-text="true" className="whitespace-pre-wrap">
          {props.text}
        </div>
      </div>
    </div>
  );
}

function MemberRow(props: { project: EnvironmentProject; thread: EnvironmentThreadShell }) {
  const navigate = useNavigate();
  const manifest = useBotManifest(props.project);
  const status = threadStatusWord(props.thread);
  return (
    <button
      type="button"
      onClick={() =>
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(scopeThreadRef(props.thread.environmentId, props.thread.id)),
        })
      }
      className="flex w-full items-center gap-3 border-b px-3.5 py-2.5 text-left last:border-0 hover:bg-accent"
    >
      <BotAvatar project={props.project} size={32} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13.5px] max-sm:text-[16px]">
          {botName(props.project, manifest)}
        </span>
        <span className="block truncate text-[12px] text-muted-foreground max-sm:text-[14px]">
          {[status, manifest?.label].filter(Boolean).join(" · ")}
        </span>
      </span>
      <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
    </button>
  );
}
