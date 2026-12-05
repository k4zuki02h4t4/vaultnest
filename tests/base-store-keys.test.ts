import "fake-indexeddb/auto";
import { describe, expect, it, vi } from "vitest";
import { IndexedDbBaseStore } from "../src/app/indexeddb-store";
import { emptyBase } from "../src/state/store";

const entry = (n: number) => ({ hash: `h${n}`, size: n, rev: `r${n}` });

async function seeded(name: string) {
  const store = new IndexedDbBaseStore(name);
  const base = emptyBase();
  base.vaultId = "v";
  for (let i = 0; i < 3; i++) base.entries[`f${i}.md`] = entry(i);
  await store.save(base);
  return { store, base };
}

describe("IndexedDbBaseStore.loadKeys (PER-5)", () => {
  it("returns the entry paths", async () => {
    const { store } = await seeded("vaultnest-test-keys-1");
    expect([...(await store.loadKeys())!].sort()).toEqual(["f0.md", "f1.md", "f2.md"]);
  });

  it("returns null when there is no base", async () => {
    const store = new IndexedDbBaseStore("vaultnest-test-keys-empty");
    expect(await store.loadKeys()).toBeNull();
  });

  it("does not disturb the diff snapshot: the next save of the working copy writes nothing extra", async () => {
    const { store, base } = await seeded("vaultnest-test-keys-2");
    const put = vi.spyOn(IDBObjectStore.prototype, "put");
    try {
      await store.loadKeys();
      put.mockClear();
      await store.save(base); // the working copy, unchanged
      expect(put).toHaveBeenCalledTimes(1); // the meta record only, no entry rewritten
    } finally {
      put.mockRestore();
    }
  });

  it("whereas load() replaces the snapshot, so the same save rewrites every entry", async () => {
    const { store, base } = await seeded("vaultnest-test-keys-3");
    const put = vi.spyOn(IDBObjectStore.prototype, "put");
    try {
      await store.load();
      put.mockClear();
      await store.save(base);
      expect(put).toHaveBeenCalledTimes(1 + 3);
    } finally {
      put.mockRestore();
    }
  });
});
