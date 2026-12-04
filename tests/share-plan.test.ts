import { describe, expect, it } from "vitest";
import type { ShareLink } from "../src/providers/provider";
import {
  decideOne,
  guardTrips,
  pickLink,
  planShares,
  sameAction,
  type ShareAction,
  type ShareNoteInput,
} from "../src/share/plan";
import type { PublishState } from "../src/share/props";

const NOW = new Date("2026-12-04T12:00:00Z");

function link(key: string, opts: Partial<ShareLink> = {}): ShareLink {
  const [id, rk] = key.split(":");
  return {
    url: `https://www.dropbox.com/scl/fi/${id}/n.md?rlkey=${rk}&dl=0`,
    key,
    path: "n.md",
    audience: "public",
    ...opts,
  };
}
const X = link("X1:kx");
const Y = link("Y1:ky");

function input(
  publish: PublishState,
  shareKey: string | null,
  fileExists: boolean,
  links: ShareLink[],
): ShareNoteInput {
  return { path: "n.md", publish, shareKey, excluded: false, fileExists, links };
}

/** Expected outcome in the table's terms. */
type Outcome =
  | "nothing"
  | "create"
  | `adopt:${string}`
  | `adopt-publish:${string}`
  | `revoke:${string}`
  | "remove-url"
  | "unpublish"
  | "invalid";

function outcome(a: ShareAction): Outcome {
  switch (a.kind) {
    case "none":
      return "nothing";
    case "adopt":
      return `adopt:${a.link.key}`;
    case "adopt-publish":
      return `adopt-publish:${a.link.key}`;
    case "revoke":
      return `revoke:${a.link.key}`;
    default:
      return a.kind;
  }
}

/**
 * SHARE-SPEC 6.4, every row: [scene, publish, share-url key, file,
 * links, paused, expected, rule].
 */
const TABLE: [string, PublishState, string | null, boolean, ShareLink[], boolean, Outcome, string][] = [
  ["case 0: empty publish added", "E", null, true, [], false, "nothing", "R5"],
  ["case 0: empty publish, no link", "E", null, true, [], false, "nothing", "R5"],
  ["case 1: true", "T", null, true, [], false, "create", "R6"],
  ["case 1': true, link already there", "T", null, true, [X], false, "adopt:X1:kx", "R6"],
  ["case 2: false", "F", "X1:kx", true, [X], false, "revoke:X1:kx", "R5"],
  ["case 2: emptied", "E", "X1:kx", true, [X], false, "revoke:X1:kx", "R5"],
  ["case 3: link deleted in Dropbox", "T", "X1:kx", true, [], false, "unpublish", "R7"],
  ["case 4: in the trash (local note still there)", "T", "X1:kx", false, [], false, "nothing", "R3"],
  ["case 4: restored (no sync while trashed)", "T", "X1:kx", true, [X], false, "nothing", "R7"],
  ["case 4: restored (local note came back by download)", "T", "X1:kx", true, [X], false, "nothing", "R7"],
  ["case 5: renamed in Obsidian (engine move)", "T", "X1:kx", true, [{ ...X, url: X.url.replace("n.md", "new.md") }], false, "nothing", "R7"],
  ["renamed in Dropbox", "T", "X1:kx", true, [X], false, "nothing", "R7"],
  ["move missed (D1)", "T", "X1:kx", true, [], false, "unpublish", "R7"],
  ["restored by re-upload", "T", "X1:kx", true, [], false, "unpublish", "R7"],
  ["duplicated with share-url (D4)", "T", "X1:kx", true, [], false, "unpublish", "R7"],
  ["duplicated, publish false", "F", "X1:kx", true, [], false, "remove-url", "R5"],
  ["X gone, other link Y (D5)", "T", "X1:kx", true, [Y], false, "adopt:Y1:ky", "R7"],
  ["X expired", "T", "X1:kx", true, [{ ...X, expires: "2026-01-01T00:00:00Z" }], false, "unpublish", "R7"],
  ["new note not uploaded yet", "T", null, false, [], false, "nothing", "R3"],
  ["new note not uploaded yet (F with url)", "F", "X1:kx", false, [], false, "nothing", "R3"],
  ["creation failed / carried over", "T", null, true, [], false, "create", "R6"],
  ["created, write-back deferred", "T", null, true, [X], false, "adopt:X1:kx", "R6"],
  ["revoked, share-url removal deferred", "F", "X1:kx", true, [], false, "remove-url", "R5"],
  ["multi-device: other device handled case 3 first", "T", "X1:kx", true, [], false, "unpublish", "R7"],
  ["multi-device: link deleted before share-url arrived", "T", null, true, [], false, "create", "R6"],
  // Case 6 (R8, SHARE-SPEC 6.4): a link added in Dropbox to a note with no receipt.
  ["case 6: no publish property, link added in Dropbox", "absent", null, true, [Y], false, "adopt-publish:Y1:ky", "R8"],
  ["case 6: publish false, link added in Dropbox", "F", null, true, [Y], false, "adopt-publish:Y1:ky", "R8"],
  ["case 6: publish empty, link added in Dropbox", "E", null, true, [Y], false, "adopt-publish:Y1:ky", "R8"],
  ["case 6: wrong-typed publish stays R2", "invalid", null, true, [Y], false, "invalid", "R2"],
  ["case 6: paused -> not adopted", "F", null, true, [Y], true, "nothing", "R4"],
  ["case 6: paused, no publish property -> not adopted", "absent", null, true, [Y], true, "nothing", "R4"],
  ["case 6: file missing in Dropbox -> nothing", "F", null, false, [Y], false, "nothing", "R3"],
  ["case 6: expired link is not adopted", "F", null, true, [{ ...Y, expires: "2026-01-01T00:00:00Z" }], false, "nothing", "R5"],
  ["case 6: only an expired link among two -> the live one", "F", null, true, [{ ...Y, expires: "2026-01-01T00:00:00Z" }, X], false, "adopt-publish:X1:kx", "R8"],
  ["case 6: edit-only file (provider returns no link) -> nothing", "F", null, true, [], false, "nothing", "R5"],
  ["case 6: unusable share-url counts as none", "F", null, true, [Y], false, "adopt-publish:Y1:ky", "R8"],
  ["case 2 vs 6: F with a receipt is still a revoke", "F", "Y1:ky", true, [Y], false, "revoke:Y1:ky", "R5"],
  ["case 2 then another link Y added", "F", null, true, [Y], false, "adopt-publish:Y1:ky", "R8"],
  ["paused", "T", "X1:kx", true, [X], true, "revoke:X1:kx", "R4"],
  ["paused, link gone", "T", "X1:kx", true, [], true, "remove-url", "R4"],
  ["paused, other link only", "T", "X1:kx", true, [Y], true, "remove-url", "R4"],
  ["paused, no receipt", "T", null, true, [], true, "nothing", "R4"],
  ["resumed after pause", "T", null, true, [], false, "create", "R6"],
  ["wrong type", "invalid", "X1:kx", true, [X], false, "invalid", "R2"],
  // N1 (owner's decision 2026-12-04): while paused, R4 goes before R2.
  ["paused, wrong type", "invalid", "X1:kx", true, [X], true, "revoke:X1:kx", "R4"],
  ["paused, wrong type, link gone", "invalid", "X1:kx", true, [], true, "remove-url", "R4"],
  ["paused, wrong type, no receipt", "invalid", null, true, [X], true, "invalid", "R2"],
  ["paused, wrong type, file not uploaded", "invalid", "X1:kx", false, [], true, "nothing", "R3"],
  ["F with other link: only the receipt goes", "F", "X1:kx", true, [Y], false, "remove-url", "R5"],
];

describe("SHARE-SPEC 6.4 transition table (planShares)", () => {
  for (const [scene, publish, key, exists, links, paused, expected, rule] of TABLE) {
    it(`${scene} -> ${expected} (${rule})`, () => {
      const [d] = planShares({ linksComplete: true, paused, notes: [input(publish, key, exists, links)], now: NOW });
      expect(outcome(d!.action)).toBe(expected);
      expect(d!.action.rule).toBe(rule);
    });
  }

  it("listing incomplete: the whole phase does nothing (R0)", () => {
    const ds = planShares({
      linksComplete: false,
      paused: false,
      notes: [input("T", null, true, []), input("F", "X1:kx", true, [X])],
      now: NOW,
    });
    expect(ds.map((d) => d.action)).toEqual([
      { kind: "none", rule: "R0" },
      { kind: "none", rule: "R0" },
    ]);
  });

  it("excluded files are never acted on (R1)", () => {
    const n = { ...input("T", null, true, []), excluded: true };
    expect(decideOne(n, false, NOW)).toEqual({ kind: "none", rule: "R1" });
  });
});

describe("the owner's cases 0-5 (named)", () => {
  const run = (n: ShareNoteInput, paused = false) => decideOne(n, paused, NOW);

  it("case 0: publish added with an empty value -> nothing", () => {
    expect(run(input("E", null, true, [])).kind).toBe("none");
  });
  it("case 1: publish set to true -> create a link", () => {
    expect(run(input("T", null, true, [])).kind).toBe("create");
  });
  it("case 2: false or emptied -> revoke X, delete share-url, publish untouched", () => {
    for (const p of ["F", "E"] as const) {
      const a = run(input(p, "X1:kx", true, [X]));
      expect(a.kind).toBe("revoke");
      expect(a.kind === "revoke" && a.link.key).toBe("X1:kx");
    }
  });
  it("case 3: link deleted in Dropbox -> publish false, share-url deleted, nothing recreated", () => {
    expect(run(input("T", "X1:kx", true, [])).kind).toBe("unpublish");
  });
  it("case 4: restored from the trash -> nothing changes; while trashed -> nothing", () => {
    expect(run(input("T", "X1:kx", false, []))).toEqual({ kind: "none", rule: "R3" });
    expect(run(input("T", "X1:kx", true, [X]))).toEqual({ kind: "none", rule: "R7" });
  });
  it("case 5: renamed 012 -> 345 -> nothing (URL name segment differs, link is the same)", () => {
    const renamed = { ...X, url: X.url.replace("n.md", "345.md"), path: "345.md" };
    expect(run(input("T", "X1:kx", true, [renamed]))).toEqual({ kind: "none", rule: "R7" });
  });
  it("case 6: a link added in Dropbox to a note with no receipt is adopted (R8)", () => {
    for (const p of ["F", "E", "absent"] as const) {
      expect(run(input(p, null, true, [Y]))).toEqual({ kind: "adopt-publish", rule: "R8", link: Y });
    }
  });
  it("case 6 is told from case 2 by the receipt alone", () => {
    expect(run(input("F", "Y1:ky", true, [Y])).kind).toBe("revoke");
    expect(run(input("F", null, true, [Y])).kind).toBe("adopt-publish");
  });
  it("case 6 picks like R6/R7: public first, then the smallest URL", () => {
    const team = link("T1:kt", { audience: "team-only" });
    const a = run(input("F", null, true, [team, Y]));
    expect(a.kind === "adopt-publish" && a.link.key).toBe("Y1:ky");
  });
  it("R7 and R8 are exclusive, so adopted notes never flip back", () => {
    // After R8: publish T with the link as receipt -> R7 does nothing.
    expect(run(input("T", "Y1:ky", true, [Y]))).toEqual({ kind: "none", rule: "R7" });
  });
});

describe("sameAction for R8", () => {
  it("tells R8 from the R6/R7 adoption of the same link, and compares link keys", () => {
    const r8 = { kind: "adopt-publish", rule: "R8", link: Y } as const;
    const r6 = { kind: "adopt", rule: "R6", link: Y } as const;
    expect(sameAction(r8, r6)).toBe(false);
    expect(sameAction(r8, { ...r8 })).toBe(true);
    expect(sameAction(r8, { ...r8, link: X })).toBe(false);
    expect(sameAction(r8, { kind: "none", rule: "R5" })).toBe(false);
  });
});

describe("unparseable frontmatter is never an R8 candidate (M2)", () => {
  it("stays on the R2 side whatever the links are", () => {
    for (const publish of ["absent", "F", "E"] as const) {
      const n = { ...input(publish, null, true, [Y]), unparseable: true };
      expect(decideOne(n, false, NOW)).toEqual({ kind: "none", rule: "R2" });
    }
    // A reported broken block (publish invalid) is still R2 "invalid".
    const reported = { ...input("invalid", null, true, [Y]), unparseable: true };
    expect(decideOne(reported, false, NOW)).toEqual({ kind: "invalid", rule: "R2" });
    // The same note, readable, is an R8 candidate.
    expect(decideOne(input("absent", null, true, [Y]), false, NOW).kind).toBe("adopt-publish");
  });
});

describe("link choice (SHARE-SPEC 6.3 notes)", () => {
  it("prefers the receipt's link, then public, then the smallest URL", () => {
    const a = link("A:1", { audience: "team-only" });
    const b = link("B:2");
    const c = link("C:3");
    expect(pickLink([a, b, c], "C:3")?.key).toBe("C:3");
    expect(pickLink([a, c, b], null)?.key).toBe("B:2");
    expect(pickLink([a], null)?.key).toBe("A:1");
    expect(pickLink([], null)).toBeNull();
  });
});

describe("guard boundaries (SHARE-SPEC 6.5)", () => {
  it("more than 20 always trips; exactly 20 does not on its own", () => {
    expect(guardTrips(21, 0)).toBe(true);
    expect(guardTrips(20, 0)).toBe(false);
  });
  it("the 10% ratio applies only from a population of 20", () => {
    expect(guardTrips(3, 20)).toBe(true); // 3 > 2
    expect(guardTrips(2, 20)).toBe(false); // 2 is not > 2
    expect(guardTrips(5, 19)).toBe(false); // population below 20: no ratio
    expect(guardTrips(11, 100)).toBe(true);
    expect(guardTrips(10, 100)).toBe(false);
  });
});
