import type { HostPressureLevel } from "@t3tools/contracts/resourceTelemetry";

export const IO_SEVERE_HOLD_SAMPLES = 18;

/** A disk stall earns the warning only after staying severe for the hold. */
export function heldIoLevel(severeSamples: number, level: HostPressureLevel): HostPressureLevel {
  return level === "severe" && severeSamples < IO_SEVERE_HOLD_SAMPLES ? "elevated" : level;
}
