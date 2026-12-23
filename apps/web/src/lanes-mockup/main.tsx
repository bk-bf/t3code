import "~/i18n/initializeI18n";

import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";

import { ENVIRONMENT_ID, fakeDriver, installFakeEnvironment } from "./fakeEnvironment";
import { LEAD, PROJECTS, PROVIDERS, THREADS } from "./scenario";

const query = new URLSearchParams(window.location.search);

installFakeEnvironment(THREADS, {
  acceptCommands: true,
  providers: PROVIDERS,
  extraProjects: PROJECTS,
  settings: { threadGroupsEnabled: true },
});

Object.assign(globalThis, {
  __lanesFakeDriver: fakeDriver,
  __lanesHistory: createMemoryHistory({
    initialEntries: [`/${ENVIRONMENT_ID}/${query.get("thread") ?? LEAD}`],
  }),
});

const { __setClientSettingsForTests } = await import("~/hooks/useSettings");
__setClientSettingsForTests({
  ...DEFAULT_CLIENT_SETTINGS,
  onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  sidebarRowLayout: {
    top: ["projectIcon", "title", "spacer", "time"],
    middle: [],
    bottom: ["environment:wide", "spacer", "subagents", "issues", "pullRequest", "agents"],
    hidden: ["projectName", "branch:wide", "terminals"],
    keep: ["middle", "bottom"],
  },
});

await import("~/bootstrap");

const OPEN_SELECTORS: Record<string, string> = {
  sidebar: '[data-slot="sidebar-trigger"]',
  details: 'button[aria-label="Toggle thread details panel"]',
};
const openSelector = OPEN_SELECTORS[query.get("open") ?? ""];
if (openSelector) {
  const started = Date.now();
  const timer = window.setInterval(() => {
    const target = document.querySelector<HTMLElement>(openSelector);
    if (target && document.querySelector("[data-timeline-row-id]")) {
      window.clearInterval(timer);
      window.setTimeout(() => target.click(), 400);
    } else if (Date.now() - started > 30_000) {
      window.clearInterval(timer);
    }
  }, 200);
}
