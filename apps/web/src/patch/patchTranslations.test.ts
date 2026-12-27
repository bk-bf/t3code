import { describe, expect, it } from "vite-plus/test";

import { SUPPORTED_LOCALES } from "../i18n/locales";
import { withPatchTranslations } from "./patchTranslations";

describe("the patch's own catalog", () => {
  it("is added to the app's catalog", async () => {
    const catalog = await withPatchTranslations("de", { appKey: "Text der App" });
    expect(catalog).toMatchObject({
      appKey: "Text der App",
      "1b6f4ae4aaf16ba4": "In einer Lane senden",
    });
  });

  it("has every message in every language", async () => {
    const keys = Object.keys((await withPatchTranslations("en", {})) as object).toSorted();
    expect(keys.length).toBeGreaterThan(0);
    for (const locale of SUPPORTED_LOCALES) {
      const catalog = (await withPatchTranslations(locale, {})) as object;
      expect(Object.keys(catalog).toSorted(), locale).toEqual(keys);
    }
  });
});
