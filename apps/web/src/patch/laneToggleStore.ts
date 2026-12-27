import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "../lib/storage";

interface LaneToggleStoreState {
  onByThreadKey: Record<string, true>;
  toggle: (threadKey: string) => void;
}

export const useLaneToggleStore = create<LaneToggleStoreState>()(
  persist(
    (set) => ({
      onByThreadKey: {},
      toggle: (threadKey) =>
        set(({ onByThreadKey }) => {
          const { [threadKey]: on, ...rest } = onByThreadKey;
          return { onByThreadKey: on ? rest : { ...rest, [threadKey]: true } };
        }),
    }),
    {
      name: "t3code:lane-toggle:v1",
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      partialize: ({ onByThreadKey }) => ({ onByThreadKey }),
    },
  ),
);
