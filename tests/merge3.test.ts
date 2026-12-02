import { describe, expect, it } from "vitest";
import { mergeMarkdown } from "../src/merge/merge3";

describe("mergeMarkdown (golden cases)", () => {
  it("merges edits in different regions", () => {
    const base = "l1\nl2\nl3\nl4\nl5\n";
    const local = "L1\nl2\nl3\nl4\nl5\n";
    const remote = "l1\nl2\nl3\nl4\nL5\n";
    const out = mergeMarkdown(base, local, remote);
    expect(out.clean).toBe(true);
    expect(out.text).toBe("L1\nl2\nl3\nl4\nL5\n");
  });

  it("identical change on both sides is clean", () => {
    const out = mergeMarkdown("a\nb\n", "a\nB\n", "a\nB\n");
    expect(out.clean).toBe(true);
    expect(out.text).toBe("a\nB\n");
  });

  it("same-line edits conflict and produce no text", () => {
    const out = mergeMarkdown("a\nb\nc\n", "a\nX\nc\n", "a\nY\nc\n");
    expect(out.clean).toBe(false);
    expect(out.text).toBe("");
  });

  it("one side unchanged takes the other side", () => {
    const out = mergeMarkdown("a\nb\n", "a\nb\n", "a\nb\nc\n");
    expect(out.clean).toBe(true);
    expect(out.text).toBe("a\nb\nc\n");
  });

  it("adjacent body-line edits on both sides conflict at line level", () => {
    const out = mergeMarkdown("a\nb\nc\nd\n", "a\nB\nc\nd\n", "a\nb\nC\nd\n");
    expect(out.clean).toBe(false);
  });

  it("frontmatter edits in different keys merge when lines differ", () => {
    const base = "---\ntitle: a\ntags: [x]\n---\nbody\n";
    const local = "---\ntitle: b\ntags: [x]\n---\nbody\n";
    const remote = "---\ntitle: a\ntags: [y]\n---\nbody\n";
    const out = mergeMarkdown(base, local, remote);
    expect(out.clean).toBe(true);
    expect(out.text).toContain("title: b");
    expect(out.text).toContain("tags: [y]");
  });
});
