import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";

const refA = scopeThreadRef(EnvironmentId.make("environment"), ThreadId.make("thread"));

it("returns to the explorer when the file opened from it closes", () => {
  const store = useRightPanelStore.getState();
  store.open(refA, "files");
  store.openFile(refA, "src/index.ts");
  store.closeSurface(refA, "file:src/index.ts");

  const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
  expect(state.isOpen).toBe(true);
  expect(state.activeSurfaceId).toBe("files");
  expect(state.surfaces).toEqual([{ id: "files", kind: "files" }]);
});
