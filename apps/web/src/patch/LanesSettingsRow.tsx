import { useGT } from "gt-react";

import { useEnvironmentIdsWithLanes } from "~/patch/lanes";
import { ScopedSwitch } from "../components/settings/ScopedSwitch";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";
import { SettingsRow } from "../components/settings/settingsLayout";
import { useSearchableSetting } from "../components/settings/settingsSearch";
import {
  useScopedSettings,
  useUpdateScopedSettings,
} from "../components/settings/useScopedSettings";

export function LanesRow() {
  const searchableSetting = useSearchableSetting();
  const { connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  const withLanes = useEnvironmentIdsWithLanes();
  if (
    connectedEnvironments.length === 0 ||
    connectedEnvironments.some((environment) => !withLanes.has(environment.environmentId))
  )
    return null;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("lanes")}
      settingKeys={["lanesEnabled"]}
      description={gt`A message to a busy agent is answered in a side chat that merges back.`}
      control={
        <ScopedSwitch
          settingKeys={["lanesEnabled"]}
          checked={settings.lanesEnabled}
          onCheckedChange={(checked) => updateSettings({ lanesEnabled: Boolean(checked) })}
          aria-label={searchableSetting("lanes").title}
        />
      }
    />
  );
}
