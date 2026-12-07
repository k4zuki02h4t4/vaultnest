import { describe, expect, it } from "vitest";
import {
  ROW_PLAN,
  planPageDefinitions,
  visibleRows,
  type DefinitionRowId,
  type PlannedGroup,
  type PlannedItem,
  type RowContext,
} from "../src/app/settings-controls";

const ctx = (over: Partial<RowContext> = {}): RowContext => ({
  connected: true,
  hasSharing: false,
  sharingOn: false,
  shareBlockedByEncryption: false,
  sharingScopeBlocked: false,
  sharingMarkerLost: false,
  sharingPaused: false,
  hasPendingBatches: false,
  restoreMarkerRunning: false,
  sharingResumeRunning: false,
  approveBatchRunning: false,
  ...over,
});

interface Def {
  name: string;
  // Present on purpose: the plan must override a predicate set on the input.
  visible?: () => boolean;
}

// Derived from the plan, so a row added there is covered without editing the test.
const ROW_IDS = ROW_PLAN.map(([id]) => id).filter(
  (id): id is DefinitionRowId => id !== "sharing.heading" && id !== "support.heading",
);

const isGroup = (item: PlannedItem<Def>): item is PlannedGroup<Def> =>
  "type" in item && item.type === "group";

function page(c: RowContext): PlannedItem<Def>[] {
  const rows = Object.fromEntries(
    ROW_IDS.map((id) => [id, { name: id, visible: () => true }]),
  ) as Record<DefinitionRowId, Def>;
  return planPageDefinitions<Def>({
    context: () => c,
    headings: { sharing: "heading:sharing", support: "heading:support" },
    rows,
  });
}

/** What Obsidian would draw: a group hides its items together with its heading. */
function effective(items: PlannedItem<Def>[]): string[] {
  const out: string[] = [];
  for (const item of items) {
    if (!item.visible()) continue;
    if (isGroup(item)) {
      out.push(item.heading);
      for (const sub of item.items) {
        if (sub.visible()) out.push(sub.name);
      }
    } else {
      out.push(item.name);
    }
  }
  return out;
}

function everyDefinition(items: PlannedItem<Def>[]): { label: string; visible: () => boolean }[] {
  return items.flatMap((item) =>
    isGroup(item)
      ? [
          { label: item.heading, visible: item.visible },
          ...item.items.map((sub) => ({ label: sub.name, visible: sub.visible })),
        ]
      : [{ label: item.name, visible: item.visible }],
  );
}

describe("settings page definitions", () => {
  it("not connected: only the connection item and the Support section show", () => {
    expect(effective(page(ctx({ connected: false })))).toEqual([
      "connection",
      "heading:support",
      "debugLog",
    ]);
  });

  it("not connected: sharing state cannot bring rows back", () => {
    const c = ctx({
      connected: false,
      hasSharing: true,
      sharingOn: true,
      shareBlockedByEncryption: true,
      sharingScopeBlocked: true,
      sharingMarkerLost: true,
      sharingPaused: true,
      hasPendingBatches: true,
    });
    expect(effective(page(c))).toEqual(["connection", "heading:support", "debugLog"]);
  });

  it("connected without sharing: connection rows and Support show", () => {
    expect(effective(page(ctx()))).toEqual([
      "connection",
      "syncStatus",
      "autoSync",
      "paused",
      "resetLink",
      "trustLocal",
      "repairMarker",
      "heading:support",
      "debugLog",
    ]);
  });

  it("a row hosting a running operation stays drawn until it ends", () => {
    const base = { hasSharing: true, sharingOn: true };
    const cases: [string, Partial<RowContext>][] = [
      ["sharing.markerLost", { restoreMarkerRunning: true }],
      ["sharing.paused", { sharingResumeRunning: true }],
      ["sharing.pending", { approveBatchRunning: true }],
    ];
    for (const [id, running] of cases) {
      // Base condition false, kind running: drawn.
      expect(effective(page(ctx({ ...base, ...running })))).toContain(id);
      // Neither: hidden.
      expect(effective(page(ctx(base)))).not.toContain(id);
    }
    // The running flag alone does not bring the row back without sharing on.
    expect(effective(page(ctx({ hasSharing: true, restoreMarkerRunning: true })))).not.toContain(
      "sharing.markerLost",
    );
  });

  it("connected with sharing on: the sharing group follows the plan", () => {
    const c = ctx({ hasSharing: true, sharingOn: true, hasPendingBatches: true });
    expect(effective(page(c))).toEqual([
      "connection",
      "syncStatus",
      "autoSync",
      "paused",
      "resetLink",
      "trustLocal",
      "repairMarker",
      "heading:sharing",
      "sharing.enable",
      "sharing.triggerKey",
      "sharing.pending",
      "sharing.list",
      "sharing.revokeAll",
      "heading:support",
      "debugLog",
    ]);
  });

  it("the page has no busy row: in every state the drawn definitions are exactly the plan rows", () => {
    for (const connected of [false, true]) {
      const c = ctx({ connected });
      const items = page(c);
      expect(everyDefinition(items).some((d) => d.label === "busy")).toBe(false);
      // The first drawn item is the connection row, busy or idle.
      expect(items[0]).toMatchObject({ name: "connection" });
      expect(effective(items).includes("busy")).toBe(false);
      const expected = visibleRows(c).map((id) =>
        id === "sharing.heading" ? "heading:sharing" : id === "support.heading" ? "heading:support" : id,
      );
      expect(effective(items)).toEqual(expected);
    }
    // Top level: the definitions of the plan plus the two groups, nothing else.
    expect(page(ctx()).length).toBe(
      ROW_PLAN.filter(([id]) => !id.startsWith("sharing.") && id !== "support.heading" && id !== "debugLog").length + 2,
    );
  });

  it("with every plan condition true, the layout lists every plan row in plan order", () => {
    const all = ctx({
      hasSharing: true,
      sharingOn: true,
      shareBlockedByEncryption: true,
      sharingScopeBlocked: true,
      sharingMarkerLost: true,
      sharingPaused: true,
      hasPendingBatches: true,
    });
    const headingLabel: Record<string, string> = {
      "sharing.heading": "heading:sharing",
      "support.heading": "heading:support",
    };
    const expected = ROW_PLAN.map(([id]) => headingLabel[id] ?? id);
    expect(effective(page(all))).toEqual(expected);
  });

  it("every definition carries its own visibility predicate", () => {
    for (const def of everyDefinition(page(ctx({ connected: false })))) {
      expect(typeof def.visible, def.label).toBe("function");
    }
  });
});
