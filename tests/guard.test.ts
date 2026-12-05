import { describe, expect, it } from "vitest";
import {
  assessSituation,
  checkMassDeletion,
  DEFAULT_MASS_DELETION_THRESHOLDS,
} from "../src/engine/guard";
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
    Array.from({ length: n }, (_, i) => ({ type, path: `f${i}.md` }));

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

describe("checkMassDeletion: witnessed vs unwitnessed", () => {
  const del = (type: "delete-local" | "delete-remote", n: number, from = 0): Operation[] =>
    Array.from({ length: n }, (_, i) => ({ type, path: `f${from + i}.md` }));
  const paths = (n: number, from = 0): Set<string> =>
    new Set(Array.from({ length: n }, (_, i) => `f${from + i}.md`));

  it("a witnessed single deletion in a 9-file vault needs no confirmation", () => {
    const r = checkMassDeletion(del("delete-remote", 1), { localTotal: 8, remoteTotal: 9 }, undefined, paths(1));
    expect(r.requiresConfirmation).toBe(false);
    expect(r.witnessedDeleteRemoteCount).toBe(1);
    expect(r.deleteRemoteCount).toBe(0);
  });

  it("the same single deletion UNWITNESSED still trips the ratio rule", () => {
    const r = checkMassDeletion(del("delete-remote", 1), { localTotal: 8, remoteTotal: 9 });
    expect(r.requiresConfirmation).toBe(true);
    expect(r.deleteRemoteFlagged).toBe(true);
    expect(r.deleteRemoteCount).toBe(1);
  });

  it("unwitnessed remote deletions trip count (>20) and ratio (>10%), per side", () => {
    expect(
      checkMassDeletion(del("delete-remote", 21), { localTotal: 500, remoteTotal: 500 }).deleteRemoteFlagged,
    ).toBe(true);
    expect(
      checkMassDeletion(del("delete-remote", 20), { localTotal: 500, remoteTotal: 500 }).requiresConfirmation,
    ).toBe(false);
    expect(
      checkMassDeletion(del("delete-remote", 11), { localTotal: 100, remoteTotal: 100 }).requiresConfirmation,
    ).toBe(true);
    expect(
      checkMassDeletion(del("delete-remote", 10), { localTotal: 100, remoteTotal: 100 }).requiresConfirmation,
    ).toBe(false);
  });

  it("only the unwitnessed subset is measured: 30 witnessed + 5 unwitnessed of 500 passes", () => {
    const ops = del("delete-remote", 35);
    const r = checkMassDeletion(ops, { localTotal: 465, remoteTotal: 500 }, undefined, paths(30));
    expect(r.requiresConfirmation).toBe(false);
    expect(r.deleteRemoteCount).toBe(5);
    expect(r.witnessedDeleteRemoteCount).toBe(30);
  });

  it("21 unwitnessed among many witnessed still trips", () => {
    const ops = del("delete-remote", 60);
    const r = checkMassDeletion(ops, { localTotal: 440, remoteTotal: 500 }, undefined, paths(39));
    expect(r.deleteRemoteCount).toBe(21);
    expect(r.requiresConfirmation).toBe(true);
  });

  it("delete-local ops are unwitnessed by definition, even if their path is in the witness set", () => {
    const r = checkMassDeletion(del("delete-local", 1), { localTotal: 9, remoteTotal: 8 }, undefined, paths(1));
    expect(r.requiresConfirmation).toBe(true);
    expect(r.deleteLocalCount).toBe(1);
    expect(r.deleteLocalFlagged).toBe(true);
  });

  it("an unwitnessed single delete-local in a small vault trips the ratio rule", () => {
    const r = checkMassDeletion(del("delete-local", 1), { localTotal: 9, remoteTotal: 8 });
    expect(r.requiresConfirmation).toBe(true);
  });

  it("thresholds keep their values (count 20, ratio 0.1)", () => {
    expect(DEFAULT_MASS_DELETION_THRESHOLDS).toEqual({ count: 20, ratio: 0.1 });
  });
});
