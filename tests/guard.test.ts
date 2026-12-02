import { describe, expect, it } from "vitest";
import { assessSituation, checkMassDeletion } from "../src/engine/guard";
import type { Operation } from "../src/engine/types";

describe("assessSituation", () => {
  const base = {
    hasState: false,
    stateFileCount: 0,
    localCount: 0,
    remoteCount: 0,
    markerVaultId: null,
    expectedVaultId: null,
  };

  it("fresh empty start is ok", () => {
    expect(assessSituation(base).kind).toBe("ok");
  });

  it("first run with only local files is an initial upload", () => {
    expect(assessSituation({ ...base, localCount: 5 }).kind).toBe("initial-upload");
  });

  it("new device with only remote files downloads", () => {
    expect(assessSituation({ ...base, remoteCount: 5 }).kind).toBe("initial-download");
  });

  it("first run with both sides populated integrates without deletions", () => {
    expect(assessSituation({ ...base, localCount: 3, remoteCount: 4 }).kind).toBe(
      "initial-integration",
    );
  });

  it("vault id mismatch halts", () => {
    expect(
      assessSituation({ ...base, hasState: true, stateFileCount: 3, localCount: 3, remoteCount: 3, markerVaultId: "A", expectedVaultId: "B" }).kind,
    ).toBe("halt-vault-mismatch");
  });

  it("missing marker after having state halts instead of wiping local", () => {
    expect(
      assessSituation({ ...base, hasState: true, stateFileCount: 3, localCount: 3, remoteCount: 0 }).kind,
    ).toBe("halt-remote-missing");
  });

  it("local vault emptied after having state halts", () => {
    expect(
      assessSituation({ ...base, hasState: true, stateFileCount: 3, localCount: 0, remoteCount: 3, markerVaultId: "A", expectedVaultId: "A" }).kind,
    ).toBe("halt-local-emptied");
  });

  it("steady state is ok", () => {
    expect(
      assessSituation({ ...base, hasState: true, stateFileCount: 3, localCount: 3, remoteCount: 3, markerVaultId: "A", expectedVaultId: "A" }).kind,
    ).toBe("ok");
  });
});

describe("checkMassDeletion", () => {
  const del = (type: "delete-local" | "delete-remote", n: number): Operation[] =>
    Array.from({ length: n }, (_, i) => ({ type, path: `f${i}.md` }) as Operation);

  it("small deletions pass", () => {
    const r = checkMassDeletion(del("delete-remote", 2), { localTotal: 100, remoteTotal: 100 });
    expect(r.requiresConfirmation).toBe(false);
  });

  it("count threshold triggers (default 20)", () => {
    const r = checkMassDeletion(del("delete-remote", 21), { localTotal: 500, remoteTotal: 500 });
    expect(r.requiresConfirmation).toBe(true);
    expect(r.deleteRemoteCount).toBe(21);
  });

  it("ratio threshold triggers (default 10%)", () => {
    const r = checkMassDeletion(del("delete-local", 3), { localTotal: 20, remoteTotal: 20 });
    expect(r.requiresConfirmation).toBe(true);
    expect(r.deleteLocalCount).toBe(3);
  });

  it("directions are judged independently", () => {
    const r = checkMassDeletion(del("delete-local", 1), { localTotal: 5, remoteTotal: 100 });
    expect(r.requiresConfirmation).toBe(true);
  });
});
