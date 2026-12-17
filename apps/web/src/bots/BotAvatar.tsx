import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { WandSparklesIcon } from "lucide-react";

import { ProjectFavicon } from "../components/ProjectFavicon";
import { cn } from "../lib/utils";

export function BotAvatar(props: {
  readonly project: EnvironmentProject;
  readonly size: number;
  readonly role?: "Main Bot" | "Creator" | null;
  readonly working?: boolean;
  readonly className?: string;
}) {
  const badge = Math.max(12, props.size * 0.32);
  return (
    <span
      className={cn("bot-avatar relative inline-block shrink-0", props.className)}
      style={{ width: props.size, height: props.size }}
      data-working={props.working || undefined}
    >
      <ProjectFavicon project={props.project} className="size-full" />
      {props.role && (
        <span
          role="img"
          title={props.role}
          aria-label={props.role}
          className="bot-avatar-role absolute -right-0.5 -bottom-0.5 grid place-items-center rounded-full bg-foreground text-background ring-2 ring-[var(--bot-ring,var(--sidebar))]"
          style={{ width: badge, height: badge, fontSize: Math.max(7, props.size * 0.2) }}
        >
          {props.role === "Main Bot" ? (
            "★"
          ) : (
            <WandSparklesIcon aria-hidden="true" style={{ width: badge * 0.6 }} />
          )}
        </span>
      )}
    </span>
  );
}

export function GroupAvatar(props: {
  readonly members: ReadonlyArray<EnvironmentProject>;
  readonly size: number;
}) {
  const { size } = props;
  const visible = props.members.slice(0, 3);
  const count = props.members.length - visible.length;
  const two = props.members.length === 2;
  const spot = two ? size * 0.62 : size * 0.56;
  const spots = two
    ? [
        { left: size * 0.02, top: size * 0.19 },
        { left: size * 0.36, top: size * 0.19 },
      ]
    : [
        { left: size * 0.22, top: 0 },
        { left: 0, top: size * 0.44 },
        { left: size * 0.44, top: size * 0.44 },
      ];
  return (
    <span
      className="relative inline-block shrink-0"
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      {visible.length === 1 ? (
        <span className="absolute" style={{ left: size * 0.1, top: size * 0.1 }}>
          <BotAvatar project={visible[0]!} size={size * 0.8} />
        </span>
      ) : (
        visible.map((member, index) => (
          <span key={`${member.environmentId}:${member.id}`} className="absolute" style={spots[index]}>
            <BotAvatar project={member} size={spot} />
          </span>
        ))
      )}
      {count > 0 && (
        <span
          className="absolute grid place-items-center rounded-full border bg-card font-medium text-foreground"
          style={{
            right: 0,
            bottom: 0,
            width: size * 0.42,
            height: size * 0.42,
            fontSize: Math.max(8, size * 0.2),
          }}
        >
          +{count}
        </span>
      )}
    </span>
  );
}
