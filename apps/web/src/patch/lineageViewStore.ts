import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { resolveListedAncestorThreadRef } from "@t3tools/client-runtime/state/threads";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "../lib/storage";

export type LineageThread = Parameters<typeof resolveListedAncestorThreadRef>[1][number];

interface LineageViewStoreState {
  lastViewedByRowKey: Record<string, string>;
  rememberView: (rowKey: string, threadKey: string) => void;
}

export const useLineageViewStore = create<LineageViewStoreState>()(
  persist(
    (set) => ({
      lastViewedByRowKey: {},
      rememberView: (rowKey, threadKey) =>
        set((state) => {
          const current = state.lastViewedByRowKey[rowKey];
          if (rowKey === threadKey) {
            if (current === undefined) return state;
            const { [rowKey]: _removed, ...rest } = state.lastViewedByRowKey;
            return { lastViewedByRowKey: rest };
          }
          if (current === threadKey) return state;
          return { lastViewedByRowKey: { ...state.lastViewedByRowKey, [rowKey]: threadKey } };
        }),
    }),
    {
      name: "t3code:lineage-view:v1",
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      partialize: (state) => ({ lastViewedByRowKey: state.lastViewedByRowKey }),
    },
  ),
);

export function resolveLineageViewRef(
  rowRef: ScopedThreadRef,
  currentRowKey: string | null,
  lastViewedByRowKey: Readonly<Record<string, string>>,
  threads: readonly LineageThread[],
): ScopedThreadRef {
  const rowKey = scopedThreadKey(rowRef);
  if (currentRowKey === rowKey) return rowRef;
  const saved = lastViewedByRowKey[rowKey];
  const savedRef = saved === undefined ? null : parseScopedThreadKey(saved);
  if (savedRef === null) return rowRef;
  const thread = threads.find(
    (entry) => entry.id === savedRef.threadId && entry.environmentId === savedRef.environmentId,
  );
  if (thread === undefined || thread.archivedAt !== null) return rowRef;
  return scopedThreadKey(resolveListedAncestorThreadRef(savedRef, threads)) === rowKey
    ? savedRef
    : rowRef;
}
