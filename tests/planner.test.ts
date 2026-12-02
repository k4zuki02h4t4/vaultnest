import { describe, expect, it } from "vitest";
import { planSync } from "../src/engine/planner";
import type { FileSnapshot, FileTriplet } from "../src/engine/types";

const f = (hash: string, rev?: string): FileSnapshot => ({ hash, size: hash.length, rev });
const T = (partial: Partial<FileTriplet>): FileTriplet => ({
  path: "note.md",
  base: null,
  local: null,
  remote: null,
  baseContentAvailable: false,
  ...partial,
});
const types = (triplets: FileTriplet[], mode: "normal" | "initial-integration" = "normal") =>
  planSync(triplets, mode).map((o) => o.type);

describe("planner decision table", () => {
  it("does nothing when nothing exists or nothing changed", () => {
    expect(types([T({})])).toEqual([]);
    expect(types([T({ base: f("a"), local: f("a"), remote: f("a") })])).toEqual([]);
  });

  it("uploads a new local file", () => {
    expect(types([T({ local: f("a") })])).toEqual(["upload-new"]);
  });

  it("downloads a new remote file", () => {
    expect(types([T({ remote: f("a", "r1") })])).toEqual(["download"]);
  });

  it("propagates a remote deletion to an untouched local file", () => {
    expect(types([T({ base: f("a"), local: f("a") })])).toEqual(["delete-local"]);
  });

  it("propagates a local deletion to an untouched remote file", () => {
    expect(types([T({ base: f("a"), remote: f("a", "r1") })])).toEqual(["delete-remote"]);
  });

  it("delete x changed keeps the changed side (local)", () => {
    expect(types([T({ base: f("a"), local: f("b") })])).toEqual(["upload-new"]);
  });

  it("delete x changed keeps the changed side (remote)", () => {
    expect(types([T({ base: f("a"), remote: f("b", "r2") })])).toEqual(["download"]);
  });

  it("both deleted drops the base record", () => {
    expect(types([T({ base: f("a") })])).toEqual(["drop-base"]);
  });

  it("one-sided changes move in the right direction", () => {
    expect(types([T({ base: f("a"), local: f("b"), remote: f("a", "r1") })])).toEqual([
      "upload-update",
    ]);
    expect(types([T({ base: f("a"), local: f("a"), remote: f("b", "r2") })])).toEqual([
      "download",
    ]);
  });

  it("both changed to the same content converges", () => {
    expect(types([T({ base: f("a"), local: f("b"), remote: f("b", "r2") })])).toEqual([
      "converge",
    ]);
    expect(types([T({ local: f("b"), remote: f("b", "r2") })])).toEqual(["converge"]);
  });

  it("both changed differently with a base body merges markdown", () => {
    expect(
      types([
        T({ base: f("a"), local: f("b"), remote: f("c", "r2"), baseContentAvailable: true }),
      ]),
    ).toEqual(["merge"]);
  });

  it("both changed differently without a base body is a conflict", () => {
    expect(types([T({ base: f("a"), local: f("b"), remote: f("c", "r2") })])).toEqual([
      "conflict",
    ]);
  });

  it("non-markdown never merges", () => {
    expect(
      types([
        T({
          path: "img.png",
          base: f("a"),
          local: f("b"),
          remote: f("c", "r2"),
          baseContentAvailable: true,
        }),
      ]),
    ).toEqual(["conflict"]);
  });

  it("independent creation on both sides is a conflict, never a merge", () => {
    expect(types([T({ local: f("b"), remote: f("c", "r2"), baseContentAvailable: true })])).toEqual(
      ["conflict"],
    );
  });

  it("initial-integration mode never plans deletions", () => {
    const triplets = [
      T({ path: "a.md", base: f("a"), local: f("a") }),
      T({ path: "b.md", base: f("a"), remote: f("a", "r1") }),
      T({ path: "c.md", base: f("a") }),
    ];
    const ops = planSync(triplets, "initial-integration");
    expect(ops.map((o) => o.type)).not.toContain("delete-local");
    expect(ops.map((o) => o.type)).not.toContain("delete-remote");
    expect(ops.map((o) => o.type)).not.toContain("drop-base");
  });
});
