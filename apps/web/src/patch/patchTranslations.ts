import { loadOptionalChunk } from "../lib/chunkReloadGuard";

/** The catalog of the text in this folder, which `gt.patch.config.json` keeps out of the app's own. */
export async function withPatchTranslations(locale: string, catalog: unknown): Promise<unknown> {
  const patch: { default: object } = await loadOptionalChunk(
    () => import(`./translations/${locale}.json`),
  );
  return { ...(catalog as object), ...patch.default };
}
