import { describe, expect, it } from "vitest";
import {
  ROW_PLAN,
  planPageDefinitions,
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

function page(c: RowContext, busy = false): PlannedItem<Def>[] {
  const rows = Object.fromEntries(
    ROW_IDS.map((id) => [id, { name: id, visible: () => true }]),
  ) as Record<DefinitionRowId, Def>;
  return planPageDefinitions<Def>({
    busyRow: { name: "busy" },
    busy: () => busy,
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
      "autoSync",
      "paused",
      "resetLink",
      "trustLocal",
      "repairMarker",
      "heading:support",
      "debugLog",
    ]);
  });

  it("connected with sharing on: the sharing group follows the plan", () => {
    const c = ctx({ hasSharing: true, sharingOn: true, hasPendingBatches: true });
    expect(effective(page(c))).toEqual([
      "connection",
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

  it("the busy row shows while an operation runs, in both connection states", () => {
    expect(effective(page(ctx({ connected: false }), true))[0]).toBe("busy");
    expect(effective(page(ctx(), true))[0]).toBe("busy");
    expect(effective(page(ctx({ connected: false }))).includes("busy")).toBe(false);
    expect(effective(page(ctx())).includes("busy")).toBe(false);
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
