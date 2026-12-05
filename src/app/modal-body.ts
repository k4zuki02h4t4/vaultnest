/**
 * Modal body rendering. Several bodies carry "\n" (list lines) and "\n\n"
 * (paragraph) separators, which HTML collapses when the whole string is
 * one text node. The split is pure so it can be tested without a DOM.
 */

/**
 * Split a body into paragraphs on blank lines, each a list of lines split
 * on single newlines. A trailing "\r" is stripped per line; whitespace-only
 * lines are dropped and paragraphs left empty are discarded. Line text is
 * otherwise kept exactly, including leading spaces (the preview lists rely
 * on them; renderModalBody preserves them visually via pre-wrap). The
 * [[body]] fallback (the original string) applies only when the body is
 * empty or all whitespace.
 */
export function bodyParagraphs(body: string): string[][] {
  const normalized = body.replace(/\r\n/g, "\n");
  const paragraphs: string[][] = [];
  for (const block of normalized.split(/\n[ \t]*\n/)) {
    const lines = block
      .split("\n")
      .map((line) => line.replace(/\r$/, ""))
      .filter((line) => line.trim() !== "");
    if (lines.length > 0) paragraphs.push(lines);
  }
  // An empty or whitespace-only body still renders as one (empty) paragraph.
  return paragraphs.length > 0 ? paragraphs : [[body]];
}

/** Render a body as one <p> per paragraph, with <br> between its lines. */
export function renderModalBody(contentEl: HTMLElement, body: string): void {
  for (const lines of bodyParagraphs(body)) {
    // The class lives in the shipped styles.css: the Obsidian lint rules
    // require CSS classes for static styles (no direct style assignment, no
    // static setCssProps). It keeps authored leading spaces visible.
    const p = contentEl.createEl("p", { cls: "vaultnest-modal-body" });
    lines.forEach((line, i) => {
      if (i > 0) p.createEl("br");
      p.appendText(line);
    });
  }
}
