import { describe, expect, it } from "vitest";
import { bodyParagraphs } from "../src/app/modal-body";
import { dicts } from "../src/i18n";

describe("bodyParagraphs", () => {
  it("returns a body without breaks as one paragraph of one line", () => {
    expect(bodyParagraphs("Just one sentence.")).toEqual([["Just one sentence."]]);
  });

  it("keeps single newlines as separate lines of one paragraph", () => {
    expect(bodyParagraphs("a\nb\nc")).toEqual([["a", "b", "c"]]);
  });

  it("splits paragraphs on blank lines, in order", () => {
    expect(bodyParagraphs("one\n\ntwo\nthree\n\nfour")).toEqual([["one"], ["two", "three"], ["four"]]);
  });

  it("tolerates CRLF and surrounding blank lines", () => {
    expect(bodyParagraphs("\n\none\r\ntwo\r\n\r\nthree\n\n")).toEqual([["one", "two"], ["three"]]);
  });

  it("splits the real sharing-enable bodies into 5 lines in one paragraph", () => {
    for (const locale of ["en", "ja"] as const) {
      const raw = dicts[locale]["modal.sharing.enable.body"];
      const paragraphs = bodyParagraphs(raw);
      expect(paragraphs, locale).toHaveLength(1);
      expect(paragraphs[0], locale).toHaveLength(5);
      expect(paragraphs[0]?.join("\n"), locale).toBe(raw);
    }
  });

  it("keeps the leading spaces of preview list lines", () => {
    const body = "Preview intro.\n\ncreate:\n  a.md\n  b.md";
    expect(bodyParagraphs(body)).toEqual([["Preview intro."], ["create:", "  a.md", "  b.md"]]);
  });

  it("splits a guard-style body joined by blank lines into its parts", () => {
    const parts = ["First part.", "Second part.", "Third part."];
    expect(bodyParagraphs(parts.join("\n\n"))).toEqual(parts.map((p) => [p]));
  });

  it("splits a multi-block preview into one paragraph per block", () => {
    expect(bodyParagraphs("Intro.\n\ncreate:\n  a.md\n\nrevoke:\n  b.md")).toEqual([
      ["Intro."],
      ["create:", "  a.md"],
      ["revoke:", "  b.md"],
    ]);
  });

  it("keeps the ellipsis line of a truncated list", () => {
    expect(bodyParagraphs("create:\n  a.md\n  …")).toEqual([["create:", "  a.md", "  …"]]);
  });

  it("falls back to the original string for an empty or whitespace-only body", () => {
    expect(bodyParagraphs("")).toEqual([[""]]);
    expect(bodyParagraphs(" \n \n")).toEqual([[" \n \n"]]);
  });
});
