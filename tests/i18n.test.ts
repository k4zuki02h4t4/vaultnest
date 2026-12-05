import { describe, expect, it } from "vitest";
import { detectLocale, dicts } from "../src/i18n";

const placeholders = (text: string): string[] =>
  [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1] as string).sort();

describe("dictionaries", () => {
  it("en and ja have the same keys", () => {
    expect(Object.keys(dicts.ja).sort()).toEqual(Object.keys(dicts.en).sort());
  });

  // The toggle creates links (it does not publish notes); the label says so.
  it("pins the sharing enable toggle label", () => {
    expect(dicts.en["settings.sharing.enable"]).toBe("Create share links");
    expect(dicts.ja["settings.sharing.enable"]).toBe("共有リンクを作成");
  });

  it("en and ja use the same placeholders for every key", () => {
    for (const key of Object.keys(dicts.en) as Array<keyof typeof dicts.en>) {
      expect(placeholders(dicts.ja[key]), key).toEqual(placeholders(dicts.en[key]));
    }
  });

  // Case 6 (SHARE-SPEC 6.7, C6-2): the pick-up notice is user-facing. It
  // names the count, says the notes are now shared and that the
  // property was set to true, and warns about same-key Obsidian Publish.
  it("the adoption notice carries count, names and key, and no internal terms", () => {
    for (const locale of ["en", "ja"] as const) {
      const text = dicts[locale]["notice.sharing.adoptedPublished"];
      expect([...new Set(placeholders(text))].sort(), locale).toEqual(["count", "key", "names"]);
      expect(text, locale).toContain("Obsidian Publish");
      expect(text, locale).not.toMatch(/\bR\d\b|managed set|receipt|planShares|rule/i);
    }
  });

  // L2: the links are not always "created in Dropbox", and the notice
  // says how to stop (C6-1: key to false with sharelink kept, or delete
  // the link in Dropbox).
  it("the adoption notice describes untracked links accurately and says how to stop", () => {
    const en = dicts.en["notice.sharing.adoptedPublished"];
    expect(en).not.toMatch(/created in Dropbox/i);
    expect(en).toContain("not tracking");
    expect(en).toMatch(/set '\{key\}' to false/);
    expect(en).toContain("sharelink");
    expect(en).toMatch(/delete the link in Dropbox/);
    const ja = dicts.ja["notice.sharing.adoptedPublished"];
    expect(ja).not.toContain("で作られた");
    expect(ja).toContain("把握していない");
    expect(ja).toContain("「{key}」を false");
    expect(ja).toContain("sharelink");
    expect(ja).toContain("Dropbox でリンクを削除");
  });

  it("the enable dialog and first-run preview mention links added in Dropbox", () => {
    for (const locale of ["en", "ja"] as const) {
      expect(placeholders(dicts[locale]["modal.sharing.preview.body"]), locale).toContain("adoptPublish");
      expect(placeholders(dicts[locale]["modal.sharing.enable.body"]), locale).toContain("key");
      expect(dicts[locale]["modal.sharing.enable.body"], locale).toContain("sharelink");
    }
  });
});

// The locale follows the language the user picked inside Obsidian
// (passed in as moment.locale()), not the operating system's
// language: an English Obsidian on a Japanese OS shows English.
describe("detectLocale", () => {
  it("maps Japanese app languages to ja", () => {
    expect(detectLocale("ja")).toBe("ja");
    expect(detectLocale("ja-JP")).toBe("ja");
    expect(detectLocale("JA")).toBe("ja");
  });

  it("maps everything else to en", () => {
    expect(detectLocale("en")).toBe("en");
    expect(detectLocale("en-US")).toBe("en");
    expect(detectLocale("zh-cn")).toBe("en");
    expect(detectLocale("")).toBe("en");
  });
});
