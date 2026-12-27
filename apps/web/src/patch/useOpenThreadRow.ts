import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useEffect } from "react";

import { useStableCallback } from "../hooks/useStableCallback";
import { type LineageThread, resolveLineageViewRef, useLineageViewStore } from "./lineageViewStore";

/** Opens a sidebar row on the thread last viewed under it, and remembers the one open now. */
export function useOpenThreadRow<Result>(input: {
  readonly routeThreadKey: string | null;
  readonly routeRowThreadKey: string | null;
  readonly threads: readonly LineageThread[];
  readonly navigateToThread: (threadRef: ScopedThreadRef) => Result;
}) {
  const { routeThreadKey, routeRowThreadKey } = input;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records the open thread under its sidebar row in persisted storage, so returning to the row reopens it
  useEffect(() => {
    if (routeThreadKey === null || routeRowThreadKey === null) return;
    useLineageViewStore.getState().rememberView(routeRowThreadKey, routeThreadKey);
  }, [routeThreadKey, routeRowThreadKey]);
  return useStableCallback((threadRef: ScopedThreadRef) =>
    input.navigateToThread(
      resolveLineageViewRef(
        threadRef,
        routeRowThreadKey,
        useLineageViewStore.getState().lastViewedByRowKey,
        input.threads,
      ),
    ),
  );
}
