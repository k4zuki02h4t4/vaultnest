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

describe("SHARE-SPEC 4.2: share-url interpretation", () => {
  it("same link id and rlkey with a different name segment is the same link", () => {
    expect(dropboxLinkKeyOf(URL_A)).toBe(dropboxLinkKeyOf(URL_A_RENAMED));
    expect(dropboxLinkKeyOf(URL_A)).not.toBe(dropboxLinkKeyOf(URL_B));
  });

  it("reads a valid share-url as the receipt and keeps the string as written", () => {
    const p = props(`---\npublish: true\nshare-url: "${URL_A}"\n---\n`);
    expect(p.shareUrl).toBe(URL_A);
    expect(p.shareKey).toBe("abc123:key1");
  });

  it.each([
    ["not a string", "share-url: 42"],
    ["not a dropbox link", 'share-url: "https://example.com/scl/fi/abc/x?rlkey=1"'],
    ["no rlkey", 'share-url: "https://www.dropbox.com/scl/fi/abc/x.md"'],
    ["old-style link", 'share-url: "https://www.dropbox.com/s/abc/x.md?dl=0"'],
    ["http", 'share-url: "http://www.dropbox.com/scl/fi/abc/x.md?rlkey=k"'],
    ["empty", "share-url:"],
  ])("an unparseable value counts as no share-url (%s)", (_label, line) => {
    const p = props(`---\npublish: true\n${line}\n---\n`);
    expect(p.shareUrl).toBeNull();
    expect(p.shareKey).toBeNull();
  });

  it("collects case variants for removal; the exact key wins", () => {
    const p = props(`---\nshare-url: "${URL_A}"\nShare-URL: "${URL_B}"\n---\n`);
    expect(p.shareKey).toBe("abc123:key1");
    expect(p.shareUrlVariants).toEqual(["Share-URL"]);
  });

  it("a lone case variant is read as the property", () => {
    const p = props(`---\nShare-Url: "${URL_B}"\n---\n`);
    expect(p.shareKey).toBe("zzz999:key2");
    expect(p.shareUrlVariants).toEqual(["Share-Url"]);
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
  it.each(["publish", "share", "公開", "my-key_2"])("accepts %s", (k) => {
    expect(isValidTriggerKey(k)).toBe(true);
  });
  it.each(["", "a b", "a:b", "a#b", "a\nb", "a\tb", "a\u0001b"])("rejects %j", (k) => {
    expect(isValidTriggerKey(k)).toBe(false);
  });
});

describe("SHARE-SPEC 6.7: writing publish: true (R8)", () => {
  it("adds the key when it is absent, after the existing properties", () => {
    const fm: Record<string, unknown> = { title: "t", tags: ["a"] };
    applySharePropsChange(fm, { shareUrl: URL_A, dropKeys: [], publishTrueKey: "publish" });
    expect(fm).toEqual({ title: "t", tags: ["a"], "share-url": URL_A, publish: true });
    expect(Object.keys(fm)).toEqual(["title", "tags", "share-url", "publish"]);
  });

  it.each([false, 0, "no", "off", "false", null, "", "0"])(
    "overwrites %j with a boolean true, in place",
    (old) => {
      const fm: Record<string, unknown> = { publish: old, title: "t" };
      applySharePropsChange(fm, { shareUrl: URL_A, dropKeys: [], publishTrueKey: "publish" });
      expect(fm["publish"]).toBe(true);
      expect(Object.keys(fm)).toEqual(["publish", "title", "share-url"]);
    },
  );

  it("keeps the note's own spelling of the key and does not add a second one", () => {
    const fm: Record<string, unknown> = { Publish: false };
    applySharePropsChange(fm, { shareUrl: URL_A, dropKeys: [], publishTrueKey: "Publish" });
    expect(fm).toEqual({ Publish: true, "share-url": URL_A });
  });

  it("writes share-url in the same change and removes its case variants", () => {
    const fm: Record<string, unknown> = { "Share-URL": "x", publish: false };
    applySharePropsChange(fm, { shareUrl: URL_A, dropKeys: ["Share-URL"], publishTrueKey: "publish" });
    expect(fm).toEqual({ publish: true, "share-url": URL_A });
  });

  it("leaves publish alone without the instruction (R6/R7 adoption), and R7 still writes false", () => {
    const keep: Record<string, unknown> = { publish: true };
    applySharePropsChange(keep, { shareUrl: URL_A, dropKeys: [] });
    expect(keep).toEqual({ publish: true, "share-url": URL_A });
    const off: Record<string, unknown> = { publish: true, "share-url": URL_A };
    applySharePropsChange(off, { shareUrl: null, dropKeys: [], unpublishKey: "publish" });
    expect(off).toEqual({ publish: false });
  });
});
