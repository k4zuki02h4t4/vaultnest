import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { BUSY_KINDS, type BusyKind } from "../src/app/busy-state";
import {
  CONTROL_LOADING_KINDS,
  loadingKindFor,
  type BusyControlId,
} from "../src/app/settings-controls";

// Owner-specified mapping: every kind lights exactly one control.
const OWNER: Record<BusyKind, BusyControlId> = {
  connect: "connection",
  "scope-upgrade": "connection",
  disconnect: "connection",
  "sharing-enable": "sharing.enable",
  "sharing-disable": "sharing.enable",
  "sharing-resume": "sharing.paused",
  "reset-link": "resetLink",
  "trust-local": "trustLocal",
  "repair-marker": "repairMarker",
  "restore-marker": "sharing.markerLost",
  "trigger-key": "sharing.triggerKey",
  "approve-batch": "sharing.pending",
  "list-shares": "sharing.list",
  "revoke-all": "sharing.revokeAll",
};

const CONTROLS = Object.keys(CONTROL_LOADING_KINDS) as BusyControlId[];

describe("kind to control mapping", () => {
  it.each(BUSY_KINDS)("%s loads exactly its owner-specified control", (kind) => {
    for (const control of CONTROLS) {
      expect(loadingKindFor(control, [kind])).toBe(control === OWNER[kind] ? kind : null);
    }
  });

  it("covers every kind exactly once", () => {
    const all = CONTROLS.flatMap((c) => [...CONTROL_LOADING_KINDS[c]]);
    expect([...all].sort()).toEqual([...BUSY_KINDS].sort());
  });

  it("button shape: the connection control shows loading for its kinds, normal otherwise", () => {
    expect(loadingKindFor("connection", [])).toBeNull();
    expect(loadingKindFor("connection", ["connect"])).toBe("connect");
    expect(loadingKindFor("connection", ["disconnect"])).toBe("disconnect");
    expect(loadingKindFor("connection", ["scope-upgrade"])).toBe("scope-upgrade");
  });

  it("toggle shape: sharing.enable shows loading for enable and disable only", () => {
    expect(loadingKindFor("sharing.enable", [])).toBeNull();
    expect(loadingKindFor("sharing.enable", ["sharing-enable"])).toBe("sharing-enable");
    expect(loadingKindFor("sharing.enable", ["sharing-disable"])).toBe("sharing-disable");
    expect(loadingKindFor("sharing.enable", ["sharing-resume"])).toBeNull();
  });

  it("another control's kind does not light this control", () => {
    expect(loadingKindFor("connection", ["reset-link", "list-shares"])).toBeNull();
    expect(loadingKindFor("resetLink", ["connect"])).toBeNull();
  });

  it("picks this control's kind among several running", () => {
    expect(loadingKindFor("sharing.list", ["sharing-resume", "list-shares"])).toBe("list-shares");
  });

  it("sharing.enable keeps the plain name, sets the live nameEl and replaces the toggle with a spinner when busy", () => {
    const src = readFileSync(resolve(__dirname, "..", "src", "main.ts"), "utf8");
    const start = src.indexOf('"sharing.enable": {');
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf('"sharing.scopeMissing": {', start);
    expect(end).toBeGreaterThan(start);
    const region = src.slice(start, end);
    expect(region).toContain('name: t(locale, "settings.sharing.enable")');
    expect(region).toMatch(/nameEl\.textContent = t\(locale, busyLabelKey\(/);
    expect(region).toContain("queueMicrotask(");
    expect(region).toContain("animateTransform");
    expect(region).toContain("insertBefore(");
    expect(region).toContain("toggleEl.hide()");
    expect(region).not.toContain("nameEl.appendChild");
  });

  it("the reauth button has no loading kinds of its own", () => {
    expect(CONTROL_LOADING_KINDS["sharing.scopeMissing"]).toEqual([]);
    expect(loadingKindFor("sharing.scopeMissing", [...BUSY_KINDS])).toBeNull();
  });
});
