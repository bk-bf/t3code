import { useGT } from "gt-react";

import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ComposerControl, ComposerControlIcon } from "./ComposerControl";
import { LaneIcon } from "./lanePresentation";

export function ComposerLaneToggle(props: {
  readonly on: boolean;
  readonly disabled: boolean;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const label = gt({ context: "toggle: messages to a busy agent open a side chat" })`Lane`;
  return (
    <SharedTooltipTrigger
      render={
        <ComposerControl
          data-composer-lane-toggle
          aria-pressed={props.on}
          aria-label={label}
          disabled={props.disabled}
          onClick={props.onToggle}
        />
      }
      side="top"
      label={props.on ? gt`Lane: on` : gt`Lane: off`}
    >
      <ComposerControlIcon icon={LaneIcon} {...(props.on ? { className: "text-current" } : {})} />
      <span
        data-composer-control-label
        className={cn(!props.on && "@max-[480px]/composer-surface:sr-only")}
      >
        {label}
      </span>
    </SharedTooltipTrigger>
  );
}
