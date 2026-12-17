import { createFileRoute } from "@tanstack/react-router";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";

import { BotOverviewPage } from "../bots/BotOverview";

export const Route = createFileRoute("/_chat/bots/$environmentId/$projectId")({
  component: BotOverviewRoute,
});

function BotOverviewRoute() {
  const params = Route.useParams();
  return (
    <BotOverviewPage
      environmentId={params.environmentId as EnvironmentId}
      projectId={params.projectId as ProjectId}
    />
  );
}
