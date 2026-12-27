import { msg } from "gt-react";

export const LANES_SETTING_ITEM = {
  id: "lanes",
  title: msg({ context: "side chats that answer while the agent is busy" })`Lanes`,
  to: "/settings/labs",
  scope: "environment-defaults",
  lanesOnly: true,
  searchTerms: [msg("beta lanes side chat busy agent follow-up merge back parallel")],
} as const;
