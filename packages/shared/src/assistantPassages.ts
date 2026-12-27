const WORD_CHARACTER = /[\p{L}\p{N}]/u;
const LEADING_MARKS = /[^\s\p{L}\p{N}]+$/u;
const TRAILING_MARKS = /^[^\s\p{L}\p{N}]+/u;
const PASSAGE_EDGE_LENGTH = 40;

const NOT_WORD_CHARACTERS = /[^\p{L}\p{N}]+|[\u{10000}-\u{10FFFF}]+/gu;

/** The letters and digits of `text`, which Markdown marks and line breaks do not change. */
export const wordText = (text: string): string => text.replace(NOT_WORD_CHARACTERS, "");

function wordCharacters(text: string): { text: string; offsets: number[] } {
  const offsets: number[] = [];
  let characters = "";
  for (let index = 0; index < text.length; index += 1) {
    if (!WORD_CHARACTER.test(text[index]!)) continue;
    characters += text[index];
    offsets.push(index);
  }
  return { text: characters, offsets };
}

/**
 * Where `quote` occurs in `text`, comparing only letters and digits. With `quoteEnd`, each place
 * runs from `quote` through the next `quoteEnd`.
 */
export function findPassages(
  text: string,
  quote: string,
  quoteEnd?: string,
): { start: number; end: number }[] {
  const words = wordCharacters(text);
  const first = wordText(quote);
  const last = quoteEnd === undefined ? "" : wordText(quoteEnd);
  if (first === "") return [];
  const passages: { start: number; end: number }[] = [];
  for (
    let at = words.text.indexOf(first);
    at !== -1;
    at = words.text.indexOf(first, at + first.length)
  ) {
    let through = at + first.length;
    if (last !== "") {
      const lastAt = words.text.indexOf(last, at);
      if (lastAt === -1) break;
      through = Math.max(through, lastAt + last.length);
    }
    const start = words.offsets[at]!;
    const end = words.offsets[through - 1]! + 1;
    passages.push({
      start: start - (LEADING_MARKS.exec(text.slice(0, start).slice(-8))?.[0].length ?? 0),
      end: end + (TRAILING_MARKS.exec(text.slice(end, end + 8))?.[0].length ?? 0),
    });
  }
  return passages;
}

/** The one place `quote` occurs in `text` once their Markdown marks are set aside. */
export function findReformattedText(text: string, quote: string) {
  const whole = findPassages(text, quote);
  if (whole.length > 0) return whole.length === 1 ? whole[0]! : null;
  const words = wordText(quote);
  if (words.length <= 2 * PASSAGE_EDGE_LENGTH) return null;
  const edges = findPassages(
    text,
    words.slice(0, PASSAGE_EDGE_LENGTH),
    words.slice(-PASSAGE_EDGE_LENGTH),
  );
  return edges.length === 1 ? edges[0]! : null;
}
