import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import {
  BellIcon,
  ChevronRightIcon,
  DownloadIcon,
  GlobeIcon,
  LayoutGridIcon,
  LibraryIcon,
  NetworkIcon,
  SearchIcon,
  ShieldIcon,
  UserRoundIcon,
  VaultIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { BotAvatar } from "../../bots/BotAvatar";
import { THREEBOT_URL, botName, botRole, useBotManifest, useBotProjects } from "../../bots/botData";
import "../../bots/bots.css";
import { Input } from "../ui/input";
import { SettingsSectionIcon } from "./SettingsSidebarNav";
import {
  revealSettingsSearchTarget,
  searchSettings,
  settingsNavGroups,
  SETTINGS_NAV_LABELS,
  type SettingsSearchItem,
} from "./settingsSearch";
import {
  useAvailableSettingsSearchItems,
  useHasMcpGatewayEnvironment,
  useHasSecretProvidersEnvironment,
} from "./useAvailableSettingsSearchItems";

export function SettingsHome() {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const bots = useBotProjects();
  const searchable = useAvailableSettingsSearchItems();
  const groups = settingsNavGroups(
    useHasSecretProvidersEnvironment(),
    useHasMcpGatewayEnvironment(),
  );
  const results = query.trim() ? searchSettings(query, searchable, m) : null;
  const openResult = (item: SettingsSearchItem) => {
    const targetId = item.targetId ?? item.id;
    revealSettingsSearchTarget(targetId);
    void navigate({
      to: item.to,
      hash: targetId,
      hashScrollIntoView: false,
      state: { settingsTargetHighlight: true },
    });
  };
  const threebotRows = [
    { key: "account", title: gt`Account`, icon: <UserRoundIcon /> },
    { key: "notifications", title: gt`Notifications`, icon: <BellIcon /> },
    { key: "skills", title: gt`Skills`, icon: <LibraryIcon /> },
    { key: "apps", title: gt`Apps`, icon: <LayoutGridIcon /> },
    { key: "machines", title: gt`Machines`, icon: <NetworkIcon /> },
    { key: "permissions", title: gt`Permissions`, icon: <ShieldIcon /> },
    { key: "vault", title: gt`Vault`, icon: <VaultIcon /> },
    { key: "access", title: gt`Remote access`, icon: <GlobeIcon /> },
    { key: "updates", title: gt`Updates`, icon: <DownloadIcon /> },
  ];

  return (
    <div className="settings-home mx-auto flex w-full max-w-xl flex-col gap-5 overflow-y-auto px-4 pt-3 pb-[max(24px,env(safe-area-inset-bottom))]">
      <label className="relative block">
        <SearchIcon className="pointer-events-none absolute start-3.5 top-1/2 z-10 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && results?.[0]) openResult(results[0]);
          }}
          placeholder={gt`Search settings`}
          aria-label={gt`Search settings`}
          size="lg"
          className="rounded-xl ps-7 text-[15px]"
        />
      </label>
      {results ? (
        <HomeGroup>
          {results.length === 0 ? (
            <p className="px-5 py-4 text-[14px] text-muted-foreground">{gt`No settings found`}</p>
          ) : (
            results.map((item) => (
              <HomeRow
                key={item.id}
                icon={<SettingsSectionIcon to={item.to} />}
                title={m(item.title)}
                description={m(SETTINGS_NAV_LABELS[item.to])}
                onClick={() => openResult(item)}
              />
            ))
          )}
        </HomeGroup>
      ) : (
        <>
          {groups.map((group) =>
            group.paths.length === 0 ? null : (
              <HomeGroup key={group.heading} label={group.headingHidden ? null : m(group.heading)}>
                {group.paths.map((to) => (
                  <HomeRow
                    key={to}
                    icon={<SettingsSectionIcon to={to} />}
                    title={m(SETTINGS_NAV_LABELS[to])}
                    onClick={() => void navigate({ to })}
                  />
                ))}
              </HomeGroup>
            ),
          )}
          {bots.length > 0 && (
            <HomeGroup label={gt`Bots`}>
              {bots.map((project) => (
                <BotHomeRow key={`${project.environmentId}:${project.id}`} project={project} />
              ))}
            </HomeGroup>
          )}
          <HomeGroup label={gt`Threebot`}>
            {threebotRows.map((row) => (
              <HomeRow key={row.key} icon={row.icon} title={row.title} href={THREEBOT_URL} />
            ))}
          </HomeGroup>
        </>
      )}
    </div>
  );
}

function HomeGroup(props: { label?: string | null; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      {props.label && (
        <h3 className="px-1 text-[13px] font-normal text-muted-foreground">{props.label}</h3>
      )}
      <div className="overflow-hidden rounded-[18px] border bg-card">{props.children}</div>
    </section>
  );
}

function HomeRow(props: {
  icon: ReactNode;
  title: string;
  description?: string | undefined;
  onClick?: () => void;
  href?: string;
}) {
  const body = (
    <>
      <span className="shrink-0 text-muted-foreground [&_svg]:size-4">{props.icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[14.5px]">{props.title}</span>
        {props.description && (
          <span className="mt-0.5 block truncate text-[13px] leading-5 text-muted-foreground">
            {props.description}
          </span>
        )}
      </span>
      <ChevronRightIcon className="size-[18px] shrink-0 text-muted-foreground" />
    </>
  );
  const className =
    "settings-home-row flex w-full items-center gap-3 px-5 py-3.5 text-left hover:bg-accent/60";
  return props.href ? (
    <a href={props.href} target="_blank" rel="noreferrer" className={className}>
      {body}
    </a>
  ) : (
    <button type="button" onClick={props.onClick} className={className}>
      {body}
    </button>
  );
}

function BotHomeRow(props: { project: EnvironmentProject }) {
  const navigate = useNavigate();
  const manifest = useBotManifest(props.project);
  const role = botRole(manifest);
  return (
    <HomeRow
      icon={<BotAvatar project={props.project} size={28} role={role} />}
      title={botName(props.project, manifest)}
      description={manifest?.label}
      onClick={() =>
        void navigate({
          to: "/bots/$environmentId/$projectId",
          params: { environmentId: props.project.environmentId, projectId: props.project.id },
        })
      }
    />
  );
}
