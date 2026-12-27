import { useGT } from "gt-react";

import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { ComposerControl, ComposerControlIcon } from "../components/chat/ComposerControl";
import { LaneIcon } from "./lanePresentation";

export function ComposerLaneToggle(props: {
  readonly on: boolean;
  readonly disabled: boolean;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  return (
    <SharedTooltipTrigger
      render={
        <ComposerControl
          data-composer-lane-toggle
          aria-pressed={props.on}
          aria-label={gt({ context: "toggle: messages to a busy agent open a side chat" })`Lane`}
          disabled={props.disabled}
          onClick={props.onToggle}
        />
      }
      side="top"
      label={props.on ? gt`Lane: on` : gt`Lane: off`}
    >
      <ComposerControlIcon icon={LaneIcon} {...(props.on ? { className: "text-primary" } : {})} />
    </SharedTooltipTrigger>
  );
}
