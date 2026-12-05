import { describe, expect, it, vi } from "vitest";
import {
  BOOL_CONTROL_KEYS,
  ROW_PLAN,
  isBoolControlKey,
  readBoolControl,
  visibleRows,
  writeBoolControl,
  type BoolControlKey,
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

describe("boolean controls", () => {
  const settings = (): Record<BoolControlKey, boolean> => ({
    autoSync: false,
    pausedOnThisDevice: false,
    debugLog: false,
  });

  it("covers exactly autoSync, pausedOnThisDevice and debugLog", () => {
    expect([...BOOL_CONTROL_KEYS]).toEqual(["autoSync", "pausedOnThisDevice", "debugLog"]);
    expect(isBoolControlKey("autoSync")).toBe(true);
    expect(isBoolControlKey("sharingEnabled")).toBe(false);
  });

  for (const key of BOOL_CONTROL_KEYS) {
    it(`${key} round-trips and saves once per change`, async () => {
      const s = settings();
      const save = vi.fn(async () => {});
      await writeBoolControl(s, key, true, save);
      expect(readBoolControl(s, key)).toBe(true);
      expect(save).toHaveBeenCalledTimes(1);
      await writeBoolControl(s, key, false, save);
      expect(readBoolControl(s, key)).toBe(false);
      expect(save).toHaveBeenCalledTimes(2);
    });
  }

  it("sets the field before saving, and touches no other key", async () => {
    const s = settings();
    let seenAtSave: boolean | null = null;
    await writeBoolControl(s, "debugLog", true, async () => {
      seenAtSave = s.debugLog;
    });
    expect(seenAtSave).toBe(true);
    expect(s.autoSync).toBe(false);
    expect(s.pausedOnThisDevice).toBe(false);
  });
});

describe("row plan", () => {
  it("without sharing: connection, toggles, buttons, then the Support section", () => {
    expect(visibleRows(ctx())).toEqual([
      "connection",
      "autoSync",
      "paused",
      "resetLink",
      "trustLocal",
      "repairMarker",
      "support.heading",
      "debugLog",
    ]);
  });

  it("sharing supported but off: heading and enable toggle only", () => {
    expect(visibleRows(ctx({ hasSharing: true }))).toEqual([
      "connection",
      "autoSync",
      "paused",
      "resetLink",
      "trustLocal",
      "repairMarker",
      "sharing.heading",
      "sharing.enable",
      "support.heading",
      "debugLog",
    ]);
  });

  it("sharing on: every sharing row, in order, before Support", () => {
    const rows = visibleRows(
      ctx({
        hasSharing: true,
        sharingOn: true,
        shareBlockedByEncryption: true,
        sharingScopeBlocked: true,
        sharingMarkerLost: true,
        sharingPaused: true,
        hasPendingBatches: true,
      }),
    );
    expect(rows.slice(6)).toEqual([
      "sharing.heading",
      "sharing.encryption",
      "sharing.enable",
      "sharing.scopeMissing",
      "sharing.markerLost",
      "sharing.paused",
      "sharing.triggerKey",
      "sharing.pending",
      "sharing.list",
      "sharing.revokeAll",
      "support.heading",
      "debugLog",
    ]);
  });

  it("conditional rows follow their own condition", () => {
    const base = { hasSharing: true };
    expect(visibleRows(ctx({ ...base, sharingScopeBlocked: true }))).toContain("sharing.scopeMissing");
    // Marker-lost, paused, property field, pending, list and revoke need sharing on.
    for (const id of [
      "sharing.markerLost",
      "sharing.paused",
      "sharing.triggerKey",
      "sharing.pending",
      "sharing.list",
      "sharing.revokeAll",
    ]) {
      const flags = {
        "sharing.markerLost": { sharingMarkerLost: true },
        "sharing.paused": { sharingPaused: true },
        "sharing.triggerKey": {},
        "sharing.pending": { hasPendingBatches: true },
        "sharing.list": {},
        "sharing.revokeAll": {},
      }[id] as Partial<RowContext>;
      expect(visibleRows(ctx({ ...base, ...flags }))).not.toContain(id);
      expect(visibleRows(ctx({ ...base, ...flags, sharingOn: true }))).toContain(id);
    }
  });

  it("plan has no duplicate ids", () => {
    const ids = ROW_PLAN.map(([id]) => id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("visibility when not connected", () => {
  const busy = {
    hasSharing: true,
    sharingOn: true,
    shareBlockedByEncryption: true,
    sharingScopeBlocked: true,
    sharingMarkerLost: true,
    sharingPaused: true,
    hasPendingBatches: true,
  };

  it("shows only connection and support, whatever else is true", () => {
    const only = ["connection", "support.heading", "debugLog"];
    expect(visibleRows(ctx({ connected: false }))).toEqual(only);
    expect(visibleRows(ctx({ connected: false, ...busy }))).toEqual(only);
  });

  it("connected shows the full set", () => {
    expect(visibleRows(ctx(busy))).toEqual(ROW_PLAN.map(([id]) => id));
    expect(visibleRows(ctx())).toEqual([
      "connection", "autoSync", "paused", "resetLink", "trustLocal", "repairMarker",
      "support.heading", "debugLog",
    ]);
  });

  it("flipping connected flips the set both ways", () => {
    const off = visibleRows(ctx({ ...busy, connected: false }));
    const on = visibleRows(ctx({ ...busy, connected: true }));
    expect(off).toHaveLength(3);
    expect(on.length).toBeGreaterThan(off.length);
    expect(visibleRows(ctx({ ...busy, connected: false }))).toEqual(off);
  });
});
