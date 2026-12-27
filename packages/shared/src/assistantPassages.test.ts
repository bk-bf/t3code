import { describe, expect, it } from "vite-plus/test";
import { findAssistantCitationText } from "./assistantCitations.ts";
import { findPassages } from "./assistantPassages.ts";

describe("passages", () => {
  const text = "Two (2) caches.\nThe old one fills /var/lib/tiles daily.\nShould it go? Say yes.";
  const passage = (quote: string, quoteEnd?: string) =>
    findPassages(text, quote, quoteEnd).map(({ start, end }) => text.slice(start, end));

  it("finds a quote whatever marks and line breaks it was copied with", () => {
    expect(passage("**Two (2)** caches. The `old one`")).toEqual(["Two (2) caches.\nThe old one"]);
    expect(passage("The old one", "Should it go?")).toEqual([
      "The old one fills /var/lib/tiles daily.\nShould it go?",
    ]);
    expect(passage("e")).toHaveLength(5);
    expect(passage("not there")).toEqual([]);
    expect(passage("...")).toEqual([]);
  });

  it("finds a cited passage whose middle now renders differently", () => {
    const opening = "The cache keeps every tile that a player has ever looked at, in full size, ";
    const ending = " which is why the disk fills up within a week. Should it go now, yes or no?";
    const selector = {
      text: `${opening}/var/lib/tiles${ending}`,
      start: 0,
      end: 1,
      prefix: "",
      suffix: "",
    };
    const shown = `Before. ${opening}tiles${ending} After.`;
    expect(findAssistantCitationText(shown, selector)).toEqual({
      start: 8,
      end: shown.length - " After.".length,
    });
  });
});
