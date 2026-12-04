import { describe, expect, it } from "vitest";
import { isConflictCopyPath, conflictCopyPath, numberedVariant } from "../src/engine/paths";
import { dropboxLinkKeyOf } from "../src/providers/dropbox/link-key";
import {
  applySharePropsChange,
  extractFrontmatter,
  isValidTriggerKey,
  readShareProps,
  type PublishState,
} from "../src/share/props";
import { miniYaml } from "./share-helpers";

const URL_A = "https://www.dropbox.com/scl/fi/abc123/note012.md?rlkey=key1&dl=0";
const URL_A_RENAMED = "https://www.dropbox.com/scl/fi/abc123/note345.md?rlkey=key1&dl=0";
const URL_B = "https://www.dropbox.com/scl/fi/zzz999/note012.md?rlkey=key2&dl=0";

function props(text: string, key = "publish") {
  return readShareProps(text, key, miniYaml, dropboxLinkKeyOf);
}

describe("SHARE-SPEC 4.1: publish interpretation (every row)", () => {
  const rows: [string, string, PublishState][] = [
    ["boolean true", "publish: true", "T"],
    ["boolean false", "publish: false", "F"],
    ["empty (key with no value)", "publish:", "E"],
    ["explicit null", "publish: null", "E"],
    ["tilde null", "publish: ~", "E"],
    ["no property", "title: x", "absent"],
    // Owner's decision 2026-12-04: 1/0 and the strings
    // true/yes/on/1 and false/no/off/0 (any case) are read as T/F.
    ["number 1", "publish: 1", "T"],
    ["number 0", "publish: 0", "F"],
    ['string "yes"', 'publish: "yes"', "T"],
    ["plain yes", "publish: yes", "T"],
    ['string "Yes"', 'publish: "Yes"', "T"],
    ['string "true"', 'publish: "true"', "T"],
    ['string "TRUE"', 'publish: "TRUE"', "T"],
    ['string "no"', 'publish: "no"', "F"],
    ["plain NO", "publish: NO", "F"],
    ['string "false"', 'publish: "false"', "F"],
    ['string "False"', 'publish: "False"', "F"],
    ['string "on"', 'publish: "on"', "T"],
    ["plain on", "publish: on", "T"],
    ['string "ON"', 'publish: "ON"', "T"],
    ['string "off"', 'publish: "off"', "F"],
    ["plain Off", "publish: Off", "F"],
    ['string "1"', 'publish: "1"', "T"],
    ['string "0"', 'publish: "0"', "F"],
    ['empty string ""', 'publish: ""', "E"],
    // Everything else stays a wrong type (R2).
    ["number 2", "publish: 2", "invalid"],
    ["number -1", "publish: -1", "invalid"],
    ["number 0.5", "publish: 0.5", "invalid"],
    ['string "enabled"', 'publish: "enabled"', "invalid"],
    ['string "2"', 'publish: "2"', "invalid"],
    ['string "01"', 'publish: "01"', "invalid"],
    ['string "1.0"', 'publish: "1.0"', "invalid"],
    ['string "on " (spaces are not trimmed)', 'publish: "on "', "invalid"],
    ['string " yes" (spaces are not trimmed)', 'publish: " yes"', "invalid"],
    ["list", "publish: [a, b]", "invalid"],
    ["list of true", "publish: [true]", "invalid"],
    ["plain string", "publish: yes please", "invalid"],
  ];
  for (const [label, line, expected] of rows) {
    it(`${label} -> ${expected}`, () => {
      const p = props(`---\n${line}\n---\nbody`);
      expect(p.publish).toBe(expected);
      if (expected === "invalid") expect(p.invalidReason).toBe("type");
      else expect(p.invalidReason).toBeUndefined();
    });
  }

  it("broken YAML is 'cannot judge', not 'no property'", () => {
    const p = props("---\npublish: true\n  : : broken\n---\n");
    expect(p.publish).toBe("invalid");
    expect(p.invalidReason).toBe("yaml");
  });

  it("broken YAML that never mentions the keys is no share note (no notice)", () => {
    expect(props("---\ntitle x without colon\n---\n").publish).toBe("absent");
  });

  it("unparseable frontmatter is flagged whether or not it mentions the keys (M2)", () => {
    const plain = props("---\ntitle: [x\n---\n");
    expect(plain.publish).toBe("absent");
    expect(plain.unparseable).toBe(true);
    const keyed = props("---\npublish: false\ntitle: [x\n---\n");
    expect(keyed.publish).toBe("invalid");
    expect(keyed.unparseable).toBe(true);
    // A document that is not a map is unparseable too.
    expect(props("---\n- a\n- b\n---\n").unparseable).toBe(true);
    // Readable notes, with or without frontmatter, are not flagged.
    expect(props("---\npublish: false\n---\n").unparseable).toBeUndefined();
    expect(props("---\npublish: \"enabled\"\n---\n").unparseable).toBeUndefined();
    expect(props("no frontmatter\n").unparseable).toBeUndefined();
  });

  it("key matching ignores case", () => {
    const p = props("---\nPublish: true\n---\n");
    expect(p.publish).toBe("T");
    expect(p.publishKey).toBe("Publish");
  });

  it("keys differing only in case cannot be judged", () => {
    const p = props("---\npublish: true\nPublish: false\n---\n");
    expect(p.publish).toBe("invalid");
    expect(p.invalidReason).toBe("duplicate-key");
  });

  it("a note without frontmatter has no property", () => {
    expect(props("just text").publish).toBe("absent");
  });

  it("an unclosed frontmatter block is no frontmatter (Obsidian's rule)", () => {
    expect(extractFrontmatter("---\npublish: true\nbody")).toBeNull();
  });

  it("honors the configured trigger key", () => {
    expect(props("---\nshare: true\npublish: false\n---\n", "share").publish).toBe("T");
  });
});

describe("SHARE-SPEC 4.2: sharelink interpretation", () => {
  it("same link id and rlkey with a different name segment is the same link", () => {
    expect(dropboxLinkKeyOf(URL_A)).toBe(dropboxLinkKeyOf(URL_A_RENAMED));
    expect(dropboxLinkKeyOf(URL_A)).not.toBe(dropboxLinkKeyOf(URL_B));
  });

  it("reads a valid sharelink as the receipt and keeps the string as written", () => {
    const p = props(`---\npublish: true\nsharelink: "${URL_A}"\n---\n`);
    expect(p.shareLink).toBe(URL_A);
    expect(p.shareKey).toBe("abc123:key1");
  });

  it.each([
    ["not a string", "sharelink: 42"],
    ["not a dropbox link", 'sharelink: "https://example.com/scl/fi/abc/x?rlkey=1"'],
    ["no rlkey", 'sharelink: "https://www.dropbox.com/scl/fi/abc/x.md"'],
    ["old-style link", 'sharelink: "https://www.dropbox.com/s/abc/x.md?dl=0"'],
    ["http", 'sharelink: "http://www.dropbox.com/scl/fi/abc/x.md?rlkey=k"'],
    ["empty", "sharelink:"],
  ])("an unparseable value counts as no sharelink (%s)", (_label, line) => {
    const p = props(`---\npublish: true\n${line}\n---\n`);
    expect(p.shareLink).toBeNull();
    expect(p.shareKey).toBeNull();
  });

  it("collects case variants for removal; the exact key wins", () => {
    const p = props(`---\nsharelink: "${URL_A}"\nShareLink: "${URL_B}"\n---\n`);
    expect(p.shareKey).toBe("abc123:key1");
    expect(p.shareLinkVariants).toEqual(["ShareLink"]);
  });

  it("a lone case variant is read as the property", () => {
    const p = props(`---\nSHARELINK: "${URL_B}"\n---\n`);
    expect(p.shareKey).toBe("zzz999:key2");
    expect(p.shareLinkVariants).toEqual(["SHARELINK"]);
  });

  // The property was renamed from share-url to sharelink on 2026-12-05.
  // 0.4.0 never shipped with the old name, so there is no migration:
  // a note carrying only share-url has no receipt.
  it("the old share-url name is dead: it is no receipt, no variant, and is never written", () => {
    const p = props(`---\npublish: true\nshare-url: "${URL_A}"\n---\n`);
    expect(p.shareLink).toBeNull();
    expect(p.shareKey).toBeNull();
    expect(p.shareLinkVariants).toEqual([]);

    const fm: Record<string, unknown> = { publish: true, "share-url": URL_A };
    applySharePropsChange(fm, { shareLink: URL_B, dropKeys: [] });
    expect(fm["sharelink"]).toBe(URL_B);
    // Untouched, not migrated and not removed; and no new share-url key appears.
    expect(fm["share-url"]).toBe(URL_A);
    const fresh: Record<string, unknown> = { publish: true };
    applySharePropsChange(fresh, { shareLink: URL_B, dropKeys: [] });
    expect(Object.keys(fresh)).not.toContain("share-url");
    applySharePropsChange(fresh, { shareLink: null, dropKeys: [] });
    expect(Object.keys(fresh)).toEqual(["publish"]);
  });

  it("the old share-url name survives a delete: untouched, and no sharelink key is created", () => {
    const fm: Record<string, unknown> = { publish: true, "share-url": URL_A };
    applySharePropsChange(fm, { shareLink: null, dropKeys: [] });
    expect(fm["share-url"]).toBe(URL_A);
    expect(Object.keys(fm)).not.toContain("sharelink");
    expect(fm).toEqual({ publish: true, "share-url": URL_A });
  });

  it("broken YAML that mentions only share-url is not reported through the mentions path", () => {
    const old = props("---\nshare-url: x\ntitle: [x\n---\n");
    expect(old.publish).toBe("absent");
    expect(old.invalidReason).toBeUndefined();
    expect(old.unparseable).toBe(true);
    // The current key, in the same broken shape, is reported.
    const current = props("---\nsharelink: x\ntitle: [x\n---\n");
    expect(current.publish).toBe("invalid");
    expect(current.invalidReason).toBe("yaml");
  });
});

describe("SHARE-SPEC 5: excluded files", () => {
  it("matches exactly the executor's conflict-copy names", () => {
    const copy = conflictCopyPath("notes/idea.md", new Date(2026, 11, 4), "MyPhone");
    expect(isConflictCopyPath(copy)).toBe(true);
    expect(isConflictCopyPath(numberedVariant(copy, 3))).toBe(true);
  });

  it("does not exclude a user's note that merely contains '(conflict '", () => {
    expect(isConflictCopyPath("notes/On (conflict resolution).md")).toBe(false);
    expect(isConflictCopyPath("notes/idea.md")).toBe(false);
  });
});

describe("SHARE-SPEC 12.1: trigger key validation", () => {
  // The accepted set equals that of the original pattern: \s, ':', '#',
  // U+0000..U+001F and U+007F are rejected.
  // In particular the C1 controls U+0080..U+009F are ACCEPTED (they are neither
  // \s nor in the original ranges); the pattern deliberately excludes them
  // from \p{Cc}.
  const at = (cp: number) => `a${String.fromCodePoint(cp)}b`;

  it.each(["publish", "share", "Publish2", "my-key_2", "a.b", "公開", "公開フラグ", "rocket🚀", "👍", "🚀"])(
    "accepts %j",
    (k) => {
      expect(isValidTriggerKey(k)).toBe(true);
    },
  );

  it.each([
    ["empty string", ""],
    ["space", "a b"],
    ["tab", "a\tb"],
    ["newline", "a\nb"],
    ["U+00A0 (no-break space)", "a\u00a0b"],
    ["U+3000 (ideographic space)", "a\u3000b"],
    ["colon", "a:b"],
    ["leading colon", ":ab"],
    ["colon alone", ":"],
    ["hash", "a#b"],
    ["trailing hash", "ab#"],
    ["hash alone", "#"],
  ])("rejects %s", (_name, k) => {
    expect(isValidTriggerKey(k)).toBe(false);
  });

  it("rejects every C0 control U+0000..U+001F, both edges included", () => {
    expect(isValidTriggerKey(at(0x00))).toBe(false);
    expect(isValidTriggerKey(at(0x1f))).toBe(false);
    for (let cp = 0x00; cp <= 0x1f; cp++) expect(isValidTriggerKey(at(cp))).toBe(false);
  });

  it("rejects space U+0020 and accepts U+0021 just above it", () => {
    expect(isValidTriggerKey(at(0x20))).toBe(false); // space
    expect(isValidTriggerKey(at(0x21))).toBe(true); // '!'
  });

  it("rejects DEL U+007F and accepts the points just below and above it", () => {
    expect(isValidTriggerKey(at(0x7f))).toBe(false);
    expect(isValidTriggerKey(at(0x7e))).toBe(true); // '~'
    expect(isValidTriggerKey(at(0x80))).toBe(true);
  });

  it("pins the C1 range U+0080..U+009F as ACCEPTED (same as the original pattern)", () => {
    expect(isValidTriggerKey(at(0x80))).toBe(true);
    expect(isValidTriggerKey(at(0x9f))).toBe(true);
    for (let cp = 0x80; cp <= 0x9f; cp++) {
      // U+0085 (NEL) is not \s in JavaScript either.
      expect(isValidTriggerKey(at(cp))).toBe(true);
    }
    expect(isValidTriggerKey(at(0xa0))).toBe(false); // first point above C1 is whitespace
    expect(isValidTriggerKey(at(0xa1))).toBe(true);
  });

  it("matches the original pattern for every code point U+0000..U+FFFF and astral samples", () => {
    // Oracle for the original pattern's set, written without a control-character
    // regex: \s (built-in) plus ':', '#', U+0000..U+001F and U+007F.
    const rejectedByOriginal = (cp: number, k: string) =>
      /\s/.test(k) || cp === 0x3a || cp === 0x23 || cp <= 0x1f || cp === 0x7f;
    for (let cp = 0; cp <= 0xffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue; // lone surrogates, covered below
      expect(isValidTriggerKey(at(cp))).toBe(!rejectedByOriginal(cp, at(cp)));
    }
    for (const k of ["a\ud83db", "a\ude80b", "a\u{1f680}b", "a\u{10ffff}b"]) {
      expect(isValidTriggerKey(k)).toBe(true);
    }
  });

  it("handles multi-character mixed positions like the original pattern", () => {
    const c = (...cps: number[]) => String.fromCharCode(...cps);
    expect(isValidTriggerKey(c(0x85, 0x01))).toBe(false); // C1 then C0: rejected by the C0
    expect(isValidTriggerKey(c(0x01, 0x85))).toBe(false); // C0 then C1
    expect(isValidTriggerKey(c(0x85, 0x9f))).toBe(true); // only C1: accepted
    expect(isValidTriggerKey(c(0x7f, 0x85))).toBe(false); // DEL next to C1
    expect(isValidTriggerKey(c(0x85, 0x7f))).toBe(false);
    for (const bad of [":", "#", " ", "\u007f", "\u0001"]) {
      expect(isValidTriggerKey(`${bad}publish`)).toBe(false); // forbidden at the very start
      expect(isValidTriggerKey(`publish${bad}`)).toBe(false); // and at the very end
      expect(isValidTriggerKey(`pub${bad}lish`)).toBe(false);
    }
    expect(isValidTriggerKey("publish")).toBe(true);
  });

  it("accepts every lone surrogate U+D800..U+DFFF and mixes them correctly", () => {
    for (let cp = 0xd800; cp <= 0xdfff; cp++) {
      expect(isValidTriggerKey(`a${String.fromCharCode(cp)}b`)).toBe(true);
    }
    const hi = String.fromCharCode(0xd83d);
    const lo = String.fromCharCode(0xde80);
    expect(isValidTriggerKey(hi + String.fromCharCode(0x85))).toBe(true); // surrogate + C1
    expect(isValidTriggerKey(String.fromCharCode(0x85) + lo)).toBe(true);
    expect(isValidTriggerKey(hi + String.fromCharCode(0x01))).toBe(false); // surrogate + C0
    expect(isValidTriggerKey(String.fromCharCode(0x01) + lo)).toBe(false);
  });

  it("rejects the other Unicode whitespace that \\s covers", () => {
    for (const cp of [0x0b, 0x0c, 0x1680, 0x2000, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0xfeff]) {
      expect(isValidTriggerKey(at(cp))).toBe(false);
    }
    expect(isValidTriggerKey(at(0x200b))).toBe(true); // zero-width space is not \s
  });

  it("accepts 100 characters and rejects 101", () => {
    expect(isValidTriggerKey("a".repeat(99))).toBe(true);
    expect(isValidTriggerKey("a".repeat(100))).toBe(true);
    expect(isValidTriggerKey("a".repeat(101))).toBe(false);
  });

  it("rejects a forbidden character even inside a key at the length limit", () => {
    expect(isValidTriggerKey("a".repeat(99) + ":")).toBe(false);
    expect(isValidTriggerKey("a".repeat(98) + "\u0000b")).toBe(false);
  });
});

describe("SHARE-SPEC 6.7: writing publish: true (R8)", () => {
  it("adds the key when it is absent, after the existing properties", () => {
    const fm: Record<string, unknown> = { title: "t", tags: ["a"] };
    applySharePropsChange(fm, { shareLink: URL_A, dropKeys: [], publishTrueKey: "publish" });
    expect(fm).toEqual({ title: "t", tags: ["a"], "sharelink": URL_A, publish: true });
    expect(Object.keys(fm)).toEqual(["title", "tags", "sharelink", "publish"]);
  });

  it.each([false, 0, "no", "off", "false", null, "", "0"])(
    "overwrites %j with a boolean true, in place",
    (old) => {
      const fm: Record<string, unknown> = { publish: old, title: "t" };
      applySharePropsChange(fm, { shareLink: URL_A, dropKeys: [], publishTrueKey: "publish" });
      expect(fm["publish"]).toBe(true);
      expect(Object.keys(fm)).toEqual(["publish", "title", "sharelink"]);
    },
  );

  it("keeps the note's own spelling of the key and does not add a second one", () => {
    const fm: Record<string, unknown> = { Publish: false };
    applySharePropsChange(fm, { shareLink: URL_A, dropKeys: [], publishTrueKey: "Publish" });
    expect(fm).toEqual({ Publish: true, "sharelink": URL_A });
  });

  it("writes sharelink in the same change and removes its case variants", () => {
    const fm: Record<string, unknown> = { "ShareLink": "x", publish: false };
    applySharePropsChange(fm, { shareLink: URL_A, dropKeys: ["ShareLink"], publishTrueKey: "publish" });
    expect(fm).toEqual({ publish: true, "sharelink": URL_A });
  });

  it("leaves publish alone without the instruction (R6/R7 adoption), and R7 still writes false", () => {
    const keep: Record<string, unknown> = { publish: true };
    applySharePropsChange(keep, { shareLink: URL_A, dropKeys: [] });
    expect(keep).toEqual({ publish: true, "sharelink": URL_A });
    const off: Record<string, unknown> = { publish: true, "sharelink": URL_A };
    applySharePropsChange(off, { shareLink: null, dropKeys: [], unpublishKey: "publish" });
    expect(off).toEqual({ publish: false });
  });
});
