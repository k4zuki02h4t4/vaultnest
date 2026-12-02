import { describe, expect, it } from "vitest";
import { vaultFolderName } from "../src/app/vault-folder";

describe("vaultFolderName", () => {
  it("accepts ordinary vault names, including spaces and Japanese", () => {
    expect(vaultFolderName("Personal")).toBe("Personal");
    expect(vaultFolderName("My Vault 2")).toBe("My Vault 2");
    expect(vaultFolderName("日記")).toBe("日記");
  });

  it("refuses surrounding whitespace instead of trimming it (L1)", () => {
    // " Personal" and "Personal" are different vaults; silently
    // trimming would map both onto one folder.
    expect(vaultFolderName("  Personal  ")).toBeNull();
    expect(vaultFolderName("Personal ")).toBeNull();
    expect(vaultFolderName(" Personal")).toBeNull();
  });

  it("normalizes to NFC so one vault gets one folder on every platform (M6)", () => {
    // "Café" in NFD (e + combining acute), as macOS may report it.
    expect(vaultFolderName("Café")).toBe("Café");
    expect(vaultFolderName("Café")).toHaveLength(4);
  });

  it("refuses Windows reserved device names (L1)", () => {
    expect(vaultFolderName("CON")).toBeNull();
    expect(vaultFolderName("nul.txt")).toBeNull();
    expect(vaultFolderName("COM1")).toBeNull();
    expect(vaultFolderName("lpt9")).toBeNull();
    expect(vaultFolderName("Console")).toBe("Console");
    expect(vaultFolderName("contact")).toBe("contact");
  });

  it("refuses names that cannot be one folder", () => {
    expect(vaultFolderName("")).toBeNull();
    expect(vaultFolderName("   ")).toBeNull();
    expect(vaultFolderName(".")).toBeNull();
    expect(vaultFolderName("..")).toBeNull();
    expect(vaultFolderName("a/b")).toBeNull();
    expect(vaultFolderName("a\\b")).toBeNull();
    expect(vaultFolderName("a:b")).toBeNull();
    expect(vaultFolderName("name.")).toBeNull();
    expect(vaultFolderName("a\tb")).toBeNull();
  });

  it("refuses Vault nest's own internal names (L-f)", () => {
    expect(vaultFolderName(".vaultnest.json")).toBeNull();
    expect(vaultFolderName(".vaultnest-migrating-v1")).toBeNull();
    expect(vaultFolderName(".VaultNest-Migrating-x")).toBeNull();
  });

  it("refuses names over the byte limit", () => {
    expect(vaultFolderName("a".repeat(201))).toBeNull();
    expect(vaultFolderName("あ".repeat(67))).toBeNull();
    expect(vaultFolderName("あ".repeat(66))).not.toBeNull();
  });
});
