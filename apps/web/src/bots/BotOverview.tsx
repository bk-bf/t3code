import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type ScheduledTask,
  type ThreadId,
} from "@t3tools/contracts";
import { Link, useNavigate } from "@tanstack/react-router";
import { useAtomValue } from "@effect/atom-react";
import { useGT, useMessages } from "gt-react";
import {
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ClockIcon,
  EllipsisIcon,
  MessageCircleIcon,
  SparklesIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { AppRouteModal, AppRouteModalClose } from "../components/AppRouteModal";
import { ProviderInstanceIcon } from "../components/chat/ProviderInstanceIcon";
import { scheduleLabel } from "../components/settings/scheduledTasksSettings.logic";
import { ScrollArea } from "../components/ui/scroll-area";
import { Switch } from "../components/ui/switch";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { useClientSettings } from "../hooks/useSettings";
import { cn } from "../lib/utils";
import { useEnvironmentQuery } from "../state/query";
import { serverEnvironment } from "../state/server";
import { readEnvironmentScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { buildThreadRouteParams } from "../threadRoutes";
import { BotAvatar } from "./BotAvatar";
import {
  THREEBOT_URL,
  botName,
  botRole,
  modelName,
  modelOptionsDetail,
  threadStatusWord,
  useBotMainThread,
  useBotManifest,
  useBotProject,
  useProviderFor,
} from "./botData";
import "./bots.css";

function DetailsSection(props: { title: string; children: ReactNode }) {
  return (
    <div className="mb-5">
      <div className="mb-1.5 flex items-center px-1 text-[12.5px] text-muted-foreground">
        {props.title}
      </div>
      {props.children}
    </div>
  );
}

function ProfileAction(props: {
  icon: ReactNode;
  label: string;
  detail?: string | undefined;
  onClick?: () => void;
  href?: string;
}) {
  const content = (
    <>
      <span className="text-muted-foreground">{props.icon}</span>
      <span className="flex-1 text-[17px]">{props.label}</span>
      <span className="text-[15px] text-muted-foreground">{props.detail}</span>
      <ChevronRightIcon className="size-[18px] text-muted-foreground" />
    </>
  );
  const className =
    "flex w-full items-center gap-3 border-b py-4 text-left last:border-0 text-foreground";
  return props.href ? (
    <a href={props.href} target="_blank" rel="noreferrer" className={className}>
      {content}
    </a>
  ) : (
    <button type="button" className={className} onClick={props.onClick}>
      {content}
    </button>
  );
}

export function BotOverviewPage(props: { environmentId: EnvironmentId; projectId: ProjectId }) {
  const gt = useGT();
  const project = useBotProject(props.environmentId, props.projectId);
  return (
    <AppRouteModal label={gt`Bot details`}>
      <div className="bot-details flex min-h-0 min-w-0 flex-1 flex-col">
        {project ? (
          <BotOverview project={project} />
        ) : (
          <>
            <header className="flex h-[52px] shrink-0 items-center justify-end px-3">
              <AppRouteModalClose />
            </header>
            <p className="p-6 text-sm text-muted-foreground">{gt`This bot is not on this server.`}</p>
          </>
        )}
      </div>
    </AppRouteModal>
  );
}

function BotOverview(props: { project: EnvironmentProject }) {
  const gt = useGT();
  const navigate = useNavigate();
  const { project } = props;
  const manifest = useBotManifest(project);
  const thread = useBotMainThread(project, manifest);
  const role = botRole(manifest);
  const name = botName(project, manifest);
  const status = threadStatusWord(thread);
  const [showRoutines, setShowRoutines] = useState(false);
  const tasksQuery = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId: project.environmentId, input: {} }),
    useMessages(),
  );
  const tasks = (tasksQuery.data?.tasks ?? []).filter((task) => task.projectId === project.id);
  const enabled = tasks.filter((task) => task.enabled).length;
  const openChat = () => {
    if (!thread) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(project.environmentId, thread.id as ThreadId)),
    });
  };
  const back = () => {
    if (showRoutines) {
      setShowRoutines(false);
      return;
    }
    openChat();
  };
  return (
    <>
      <header className="details-header flex h-[52px] shrink-0 items-center gap-2 px-3 max-sm:h-[76px] max-sm:px-[18px]">
        <button
          type="button"
          onClick={back}
          aria-label={showRoutines ? gt`Back to details` : gt`Back to chat`}
          className="details-back grid size-8 place-items-center rounded-full text-foreground hover:bg-accent max-sm:size-11 max-sm:border max-sm:bg-card"
        >
          <ChevronLeftIcon className="size-5" />
        </button>
        <span className="flex-1 text-center text-[17px] font-medium sm:hidden">
          {showRoutines ? gt`Routines` : ""}
        </span>
        <AppRouteModalClose />
      </header>
      <ScrollArea className="min-h-0 flex-1">
        <div className="details-content mx-auto w-full max-w-[560px] px-4 pb-6">
          {!showRoutines && (
            <div className="details-profile flex flex-col items-center pt-1 pb-4">
              <BotAvatar project={project} size={88} role={role} />
              <span className="details-name mt-3 max-w-full px-2 text-[18px] font-medium [overflow-wrap:anywhere]">
                {name}
              </span>
              {role && (
                <span className="mt-1 rounded-full bg-secondary px-2 py-0.5 text-[11px] text-muted-foreground max-sm:text-[13px]">
                  {role}
                </span>
              )}
              {status && (
                <p className="mt-1 text-[12px] text-muted-foreground max-sm:text-[15px]">
                  {status}
                </p>
              )}
              {manifest?.label && (
                <p className="mt-0.5 px-2 text-center text-[13px] text-muted-foreground max-sm:text-[16px]">
                  {manifest.label}
                </p>
              )}
              <a
                href={THREEBOT_URL}
                target="_blank"
                rel="noreferrer"
                className="profile-edit mt-3 items-center rounded-full bg-secondary px-4 font-medium text-foreground"
              >
                {gt`Edit`}
              </a>
            </div>
          )}
          {!showRoutines && (
            <div className="details-tabs mb-4 flex items-center justify-center gap-1" role="tablist">
              <span
                role="tab"
                aria-selected="true"
                className="details-tab inline-flex items-center gap-1.5 rounded-full bg-accent px-3 py-1 text-[13px] text-foreground max-sm:px-4 max-sm:text-[16px]"
              >
                <span className="details-tab-label">{gt`Details`}</span>
              </span>
              <a
                role="tab"
                aria-selected="false"
                href={THREEBOT_URL}
                target="_blank"
                rel="noreferrer"
                className="details-tab inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[13px] text-muted-foreground hover:text-foreground max-sm:px-4 max-sm:text-[16px]"
              >
                <span className="details-tab-label">{gt`Library`}</span>
              </a>
              <a
                href={THREEBOT_URL}
                target="_blank"
                rel="noreferrer"
                aria-label={gt`More in Threebot`}
                title={gt`More in Threebot`}
                className="grid size-8 place-items-center rounded-full text-muted-foreground hover:bg-accent max-sm:size-11"
              >
                <EllipsisIcon className="size-[17px]" />
              </a>
            </div>
          )}
          {!showRoutines && (
            <div className="profile-actions mb-6 overflow-hidden rounded-[20px] bg-card px-4">
              <ProfileAction
                icon={<ClockIcon className="size-5" />}
                label={gt`Routines`}
                detail={gt`${{ count: enabled }} on`}
                onClick={() => setShowRoutines(true)}
              />
              <ProfileAction
                icon={<SparklesIcon className="size-5" />}
                label={gt`Skills`}
                href={THREEBOT_URL}
              />
            </div>
          )}
          {!showRoutines && <ModelSection project={project} mainModel={thread?.modelSelection ?? null} newModel={manifest?.model ?? null} />}
          {!showRoutines && (
            <div className="details-skills mb-5">
              <a
                href={THREEBOT_URL}
                target="_blank"
                rel="noreferrer"
                className="flex min-h-11 w-full items-center gap-3 rounded-2xl bg-card px-3.5 py-2.5 text-left transition-colors hover:bg-accent"
              >
                <span className="min-w-0 flex-1">
                  <span className="block text-[17px]">{gt`Skills`}</span>
                  <span className="block text-[12px] text-muted-foreground">{gt`View skills`}</span>
                </span>
                <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
              </a>
            </div>
          )}
          {!showRoutines && thread && (
            <button
              type="button"
              onClick={openChat}
              className="mb-5 inline-flex h-8 items-center gap-1.5 rounded-full bg-secondary px-3 text-[12.5px] font-medium text-foreground hover:bg-accent"
            >
              <MessageCircleIcon className="size-3.5" />
              {gt`Chat with ${{ name }}`}
            </button>
          )}
          <div className={showRoutines ? "" : "details-routines-desktop"}>
            <RoutinesSection environmentId={project.environmentId} tasks={tasks} />
          </div>
        </div>
      </ScrollArea>
    </>
  );
}

function ModelTrigger(props: { environmentId: EnvironmentId; selection: ModelSelection | null }) {
  const gt = useGT();
  const provider = useProviderFor(props.environmentId, props.selection);
  const detail = props.selection ? modelOptionsDetail(props.selection, provider) : "";
  return (
    <a
      href={THREEBOT_URL}
      target="_blank"
      rel="noreferrer"
      title={gt`Change the model in Threebot`}
      className="mt-2 flex min-h-11 min-w-0 items-center gap-2 rounded-xl bg-background/60 px-3 py-2 text-[14px] text-foreground hover:bg-accent max-sm:text-[17px]"
    >
      {props.selection ? (
        <>
          {provider && (
            <ProviderInstanceIcon
              driverKind={provider.driver}
              displayName={provider.displayName ?? provider.driver}
              iconClassName="size-4"
            />
          )}
          <span className="shrink-0">{modelName(props.selection, provider)}</span>
          {detail && (
            <span className="min-w-0 truncate rounded-full bg-secondary px-2 py-0.5 text-[12px] text-muted-foreground max-sm:text-[15px]">
              {detail}
            </span>
          )}
        </>
      ) : (
        <span className="text-muted-foreground">{gt`Same as the main chat`}</span>
      )}
      <ChevronDownIcon className="ms-auto size-4 shrink-0 text-muted-foreground" />
    </a>
  );
}

function ModelSection(props: {
  project: EnvironmentProject;
  mainModel: ModelSelection | null;
  newModel: ModelSelection | null;
}) {
  const gt = useGT();
  const mainProvider = useProviderFor(props.project.environmentId, props.mainModel);
  const newProvider = useProviderFor(props.project.environmentId, props.newModel);
  const mainDetail = props.mainModel ? modelOptionsDetail(props.mainModel, mainProvider) : "";
  const newDetail = props.newModel
    ? modelOptionsDetail(props.newModel, newProvider)
    : mainDetail;
  return (
    <div className="details-model">
      <DetailsSection title={gt`Model`}>
        <div className="min-w-0 rounded-2xl bg-card px-3.5 py-3">
          <div className="min-w-0 space-y-3">
            <div className="min-w-0">
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                <span className="text-[13px] font-medium max-sm:text-[16px]">{gt`Main chat`}</span>
                {mainDetail && (
                  <span className="text-[12px] text-muted-foreground max-sm:text-[15px]">
                    {mainDetail}
                  </span>
                )}
              </div>
              <ModelTrigger environmentId={props.project.environmentId} selection={props.mainModel} />
            </div>
            <div className="min-w-0">
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                <span className="text-[13px] font-medium max-sm:text-[16px]">{gt`New chats`}</span>
                {newDetail && (
                  <span className="text-[12px] text-muted-foreground max-sm:text-[15px]">
                    {newDetail}
                  </span>
                )}
              </div>
              <p className="mt-0.5 text-[12px] text-muted-foreground max-sm:text-[15px]">
                {gt`Side chats, routines, and future chats.`}
              </p>
              <ModelTrigger
                environmentId={props.project.environmentId}
                selection={props.newModel ?? props.mainModel}
              />
            </div>
          </div>
        </div>
      </DetailsSection>
    </div>
  );
}

function RoutinesSection(props: { environmentId: EnvironmentId; tasks: ReadonlyArray<ScheduledTask> }) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const canOperate = useAtomValue(
    serverEnvironment.setScheduledTaskEnabled.permissionAtom(props.environmentId),
  );
  const setTaskEnabled = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    label: "bot routine toggle",
  });
  const [busy, setBusy] = useState<string | null>(null);
  const toggle = async (task: ScheduledTask, enabled: boolean) => {
    if (busy !== null || !readEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope))
      return;
    setBusy(task.id);
    const result = await setTaskEnabled({
      environmentId: props.environmentId,
      input: { id: task.id, enabled },
    });
    setBusy(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not update routine`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? "",
        }),
      );
    }
  };
  return (
    <DetailsSection title={gt`Routines`}>
      {props.tasks.length === 0 ? (
        <div className="rounded-2xl bg-card px-3.5 py-3 text-[13px] leading-relaxed text-muted-foreground">
          {gt`No routines yet.`}
        </div>
      ) : (
        <div className="overflow-hidden rounded-2xl bg-card">
          {props.tasks.map((task) => (
            <div key={task.id} className="border-b last:border-0">
              <div className="flex items-center gap-3 px-3.5 py-2.5">
                <Link
                  to="/settings/scheduled-tasks"
                  search={{ environmentId: props.environmentId }}
                  className="min-w-0 flex-1 text-left hover:text-muted-foreground"
                >
                  <span className="block truncate text-[13.5px] max-sm:text-[16px]">{task.title}</span>
                  <span
                    className={cn(
                      "block text-[12px] max-sm:text-[14px]",
                      task.lastRunStatus === "failed" ? "text-destructive" : "text-muted-foreground",
                    )}
                  >
                    {task.enabled ? "" : `${gt`Paused`} · `}
                    {scheduleLabel(task.schedule, timestampFormat)}
                  </span>
                </Link>
                <Switch
                  checked={task.enabled}
                  disabled={!canOperate || busy !== null}
                  aria-label={gt`Routine enabled: ${{ title: task.title }}`}
                  onCheckedChange={(enabled) => void toggle(task, enabled)}
                />
              </div>
            </div>
          ))}
        </div>
      )}
    </DetailsSection>
  );
}
