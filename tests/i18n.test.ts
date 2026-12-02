import { describe, expect, it } from "vitest";
import { detectLocale } from "../src/i18n";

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
