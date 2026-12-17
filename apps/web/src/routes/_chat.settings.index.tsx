import { createFileRoute } from "@tanstack/react-router";

import { SettingsHome } from "../components/settings/SettingsHome";

export const Route = createFileRoute("/_chat/settings/")({
  component: SettingsHome,
});
