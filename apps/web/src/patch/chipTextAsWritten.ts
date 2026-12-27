import { resolveMarkdownFileLink } from "@t3tools/shared/markdownLinks";

const FILE_CHIP_MARKDOWN = /^(?:`(?<code>.+)`|\[(?<label>.*)\]\((?<target>.*)\))$/s;
const SKILL_CHIP_MARKDOWN = /^[$/@]\S+$/;

export function chipTextAsWritten(element: Element): string | null {
  const written = element.getAttribute("data-written-text");
  if (written !== null) return written;
  const markdown = element.getAttribute("data-markdown-copy") ?? "";
  if (SKILL_CHIP_MARKDOWN.test(markdown)) return markdown;
  const { code, label, target } = FILE_CHIP_MARKDOWN.exec(markdown)?.groups ?? {};
  const path = code ?? target;
  if (path === undefined) return null;
  const linkedWithoutProject = resolveMarkdownFileLink(path) !== null;
  return linkedWithoutProject ? element.textContent : (code ?? label ?? null);
}
