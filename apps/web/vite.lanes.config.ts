import { defineConfig, type Plugin } from "vite-plus";

import baseConfig from "./vite.config";

const DROPPED_PLUGINS = new Set([
  "t3code:third-party-licenses",
  "t3code:chunk-cycle-guard",
  "t3code:desktop-frontend",
]);

function lanesSeamsPlugin(): Plugin {
  return {
    name: "lanes-mockup:seams",
    enforce: "pre",
    transform(code, id) {
      const path = id.split("?")[0]!.replaceAll("\\", "/");
      if (path.endsWith("/client-runtime/src/connection/driver.ts")) {
        const next = code.replace(
          "export const layer = Layer.effect(ConnectionDriver, make);",
          "export const layer = Layer.succeed(ConnectionDriver, (globalThis as any).__lanesFakeDriver);",
        );
        if (next === code) this.error("driver layer seam not found");
        return { code: next, map: null };
      }
      if (path.endsWith("/apps/web/src/appInit.tsx")) {
        const next = code.replace(
          "isElectron ? createHashHistory() : createBrowserHistory()",
          "(globalThis as any).__lanesHistory",
        );
        if (next === code) this.error("history seam not found");
        return { code: next, map: null };
      }
      return null;
    },
  };
}

export default defineConfig(async (env) => {
  const base = await (
    baseConfig as (env: unknown) => Promise<Record<string, any>> | Record<string, any>
  )(env);
  const plugins = (await Promise.all((base.plugins as unknown[]).flat(4)))
    .flat(4)
    .filter((plugin: any) => plugin && !DROPPED_PLUGINS.has(plugin.name));
  console.log(plugins.map((plugin: any) => plugin.name).join(" "));
  return {
    ...base,
    base: "./",
    plugins: [lanesSeamsPlugin(), ...plugins],
    server: { host: "127.0.0.1", port: 5791, strictPort: true, watch: base.server.watch },
    build: {
      ...base.build,
      outDir: "dist-lanes",
      sourcemap: false,
      manifest: false,
      rolldownOptions: { ...base.build.rolldownOptions, input: ["lanes-app.html"] },
    },
    test: undefined,
  };
});
