import { describe, expect, it } from "vitest";
import { OpenFileTracker } from "../src/app/open-file-tracker";

// The tracker backs the open-file handling (PLAN.md 8.3, field fix
// F-3): a path is dirty exactly while an editor change is newer than
// the last flush. These tests pin the event-ordering semantics the
// rest of the system relies on, including the sequences the main.ts
// wiring produces (rename transfer, pruning on snapshot).
describe("OpenFileTracker", () => {
  it("an unknown path is clean", () => {
    const t = new OpenFileTracker();
    expect(t.isDirty("a.md")).toBe(false);
  });

  it("an editor change makes the path dirty until a flush", () => {
    const t = new OpenFileTracker();
    t.noteEditorChange("a.md");
    expect(t.isDirty("a.md")).toBe(true);
    t.noteFlushed("a.md");
    expect(t.isDirty("a.md")).toBe(false);
  });

  it("a flush before the change does not clear it", () => {
    const t = new OpenFileTracker();
    t.noteFlushed("a.md");
    t.noteEditorChange("a.md");
    expect(t.isDirty("a.md")).toBe(true);
  });

  it("repeated changes and flushes follow the latest event", () => {
    const t = new OpenFileTracker();
    t.noteEditorChange("a.md");
    t.noteFlushed("a.md");
    t.noteEditorChange("a.md");
    expect(t.isDirty("a.md")).toBe(true);
    t.noteFlushed("a.md");
    expect(t.isDirty("a.md")).toBe(false);
  });

  it("paths are tracked independently", () => {
    const t = new OpenFileTracker();
    t.noteEditorChange("a.md");
    expect(t.isDirty("a.md")).toBe(true);
    expect(t.isDirty("b.md")).toBe(false);
  });

  it("forget drops the path's state entirely", () => {
    const t = new OpenFileTracker();
    t.noteEditorChange("a.md");
    t.noteFlushed("a.md");
    t.noteEditorChange("a.md");
    t.forget("a.md");
    expect(t.isDirty("a.md")).toBe(false);
    // Nothing recorded before the forget may resurrect the state:
    // a fresh change after the forget is dirty on its own.
    t.noteEditorChange("a.md");
    expect(t.isDirty("a.md")).toBe(true);
  });

  it("rename moves a dirty state to the new path", () => {
    const t = new OpenFileTracker();
    t.noteEditorChange("old.md");
    t.rename("old.md", "new.md");
    expect(t.isDirty("old.md")).toBe(false);
    expect(t.isDirty("new.md")).toBe(true);
    // And the moved state still clears at the next flush.
    t.noteFlushed("new.md");
    expect(t.isDirty("new.md")).toBe(false);
  });

  it("rename of a clean file keeps it clean", () => {
    const t = new OpenFileTracker();
    t.noteEditorChange("old.md");
    t.noteFlushed("old.md");
    t.rename("old.md", "new.md");
    expect(t.isDirty("new.md")).toBe(false);
  });

  it("rename onto a path with newer state keeps the newer verdict", () => {
    const t = new OpenFileTracker();
    t.noteEditorChange("old.md"); // seq 1
    t.noteFlushed("new.md"); // seq 2: the target was flushed later
    t.rename("old.md", "new.md");
    expect(t.isDirty("new.md")).toBe(false);
  });

  it("pruneExcept drops state only after two absences (SEN-23 grace)", () => {
    const t = new OpenFileTracker();
    t.noteEditorChange("a.md");
    t.noteEditorChange("b.md");
    // First absence: grace — the state survives, so a leaf-less
    // editor's dirty mark recorded before the run is still visible
    // to the flush guard during the run.
    t.pruneExcept(new Set(["a.md"]));
    expect(t.isDirty("a.md")).toBe(true);
    expect(t.isDirty("b.md")).toBe(true);
    // Second successive absence: dropped.
    t.pruneExcept(new Set(["a.md"]));
    expect(t.isDirty("a.md")).toBe(true);
    expect(t.isDirty("b.md")).toBe(false);
  });

  it("activity resets the prune grace", () => {
    const t = new OpenFileTracker();
    t.noteEditorChange("b.md");
    t.pruneExcept(new Set());
    t.noteEditorChange("b.md"); // typed again between snapshots
    t.pruneExcept(new Set());
    expect(t.isDirty("b.md")).toBe(true);
    t.pruneExcept(new Set());
    expect(t.isDirty("b.md")).toBe(false);
  });

  it("keys are case-folded, like the planner's (SEN-25)", () => {
    const t = new OpenFileTracker();
    t.noteEditorChange("Notes/A.md");
    expect(t.isDirty("notes/a.md")).toBe(true);
    t.noteFlushed("NOTES/A.MD");
    expect(t.isDirty("Notes/A.md")).toBe(false);
  });

  it("an echo ordering — change, flush, then a late change — stays dirty until the next flush", () => {
    // If a view reload triggered by our own write surfaces as an
    // editor-change AFTER the write's modify event, the path reads
    // dirty. Under save-then-merge that only costs one extra save
    // (a no-op on a clean view) at the next pull; this test pins
    // the ordering semantics so the behavior is a known quantity,
    // not a surprise (discussion round 1).
    const t = new OpenFileTracker();
    t.noteEditorChange("a.md");
    t.noteFlushed("a.md");
    t.noteEditorChange("a.md"); // the echo
    expect(t.isDirty("a.md")).toBe(true);
    t.noteFlushed("a.md");
    expect(t.isDirty("a.md")).toBe(false);
  });
});
