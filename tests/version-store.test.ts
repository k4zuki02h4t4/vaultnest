import { describe, expect, it } from "vitest";
import { FileVersionStore } from "../src/app/version-store";
import { utf8 } from "../src/engine/hash";
import { FakeDataAdapter, fakeApp } from "./fake-adapter";

const ROOT = ".obsidian/plugins/vaultnest/versions";

function setup(opts: { start?: Date; maxTotalBytes?: number } = {}) {
  const adapter = new FakeDataAdapter();
  let current = opts.start ?? new Date(2026, 5, 15, 10, 0, 0);
  const store = new FileVersionStore(
    fakeApp(adapter),
    () => current,
    opts.maxTotalBytes,
  );
  return {
    adapter,
    store,
    setNow: (d: Date) => {
      current = d;
    },
  };
}

const storeFiles = (adapter: FakeDataAdapter): string[] =>
  [...adapter.files.keys()].filter((k) => k.startsWith(`${ROOT}/`)).sort();

const seed = (
  adapter: FakeDataAdapter,
  day: string,
  time: string,
  side: string,
  rel: string,
  size = 1,
): string => {
  const path = `${ROOT}/${day}/${time}/${side}/${rel}`;
  adapter.files.set(path, { bytes: new Uint8Array(size).fill(97), mtime: 1 });
  // A file cannot exist without its folders: register them, as a real
  // adapter would report them (FileVersionStore checks exists(root)).
  const parts = path.split("/");
  for (let i = 1; i < parts.length; i++) adapter.folders.add(parts.slice(0, i).join("/"));
  return path;
};

describe("FileVersionStore retention (audit run-3 C-4)", () => {
  it("skips a save identical to the newest copy, stores a changed one", async () => {
    const { adapter, store, setNow } = setup();
    await store.save("a.md", "local", utf8("same"));
    setNow(new Date(2026, 5, 15, 10, 5, 0));
    await store.save("a.md", "local", utf8("same"));
    expect(storeFiles(adapter)).toHaveLength(1);
    setNow(new Date(2026, 5, 15, 10, 10, 0));
    await store.save("a.md", "local", utf8("different"));
    expect(storeFiles(adapter)).toHaveLength(2);
  });

  it("keeps only the newest 20 copies per path and side", async () => {
    const { adapter, store } = setup();
    const paths: string[] = [];
    for (let i = 0; i < 21; i++) {
      const day = `2026-06-${String(i + 1).padStart(2, "0")}`;
      paths.push(seed(adapter, day, "120000", "local", "notes/a.md"));
    }
    await store.prune();
    const left = storeFiles(adapter);
    expect(left).toHaveLength(20);
    expect(left).not.toContain(paths[0]);
    expect(left).toContain(paths[1]);
    expect(left).toContain(paths[20]);
  });

  it("evicts the oldest copies first once the total exceeds the byte cap", async () => {
    const { adapter, store } = setup({ maxTotalBytes: 100 });
    const oldest = seed(adapter, "2026-06-01", "090000", "local", "a.md", 60);
    const middle = seed(adapter, "2026-06-05", "090000", "remote", "b.md", 60);
    const newest = seed(adapter, "2026-06-10", "090000", "local", "c.md", 60);
    await store.prune();
    expect(adapter.files.has(oldest)).toBe(false);
    expect(adapter.files.has(middle)).toBe(false);
    expect(adapter.files.has(newest)).toBe(true);
  });

  it("still expires day folders older than 30 days", async () => {
    const { adapter, store } = setup();
    const old = seed(adapter, "2026-05-01", "090000", "local", "a.md");
    const fresh = seed(adapter, "2026-06-10", "090000", "local", "a.md");
    await store.prune();
    expect(adapter.files.has(old)).toBe(false);
    expect(adapter.files.has(fresh)).toBe(true);
  });

  it("back-to-back saves (a merge pair) both survive the second save's prune (review N1)", async () => {
    const { adapter, store, setNow } = setup({ maxTotalBytes: 10 });
    const t0 = new Date(2026, 5, 15, 10, 0, 0).getTime();
    // A merge saves the local copy, then the remote copy a moment
    // later. Enough filler saves in between make the second save's
    // prune due (the 100-save threshold); the pair is still fresh, so
    // neither half may be evicted even though together they exceed
    // the byte cap.
    await store.save("m.md", "local", new Uint8Array(60).fill(97));
    for (let i = 0; i < 98; i++) {
      setNow(new Date(t0 + (i + 1) * 1000));
      await store.save(`f${i}.md`, "local", utf8(` filler ${i}`));
    }
    setNow(new Date(t0 + 99 * 1000));
    await store.save("m.md", "remote", new Uint8Array(60).fill(98));
    const left = storeFiles(adapter).filter((p) => p.includes("m.md"));
    expect(left).toHaveLength(2);
    expect(left.some((p) => p.includes("/local/"))).toBe(true);
    expect(left.some((p) => p.includes("/remote/"))).toBe(true);
  });

  it("throttles the save-triggered prune to once per hour", async () => {
    const { adapter, store, setNow } = setup({ maxTotalBytes: 100 });
    const a = seed(adapter, "2026-06-01", "090000", "local", "a.md", 60);
    const b = seed(adapter, "2026-06-02", "090000", "local", "b.md", 60);
    const c = seed(adapter, "2026-06-03", "090000", "local", "c.md", 60);

    // (1) the first save on a fresh store prunes.
    await store.save("n1.md", "local", utf8("x"));
    expect(adapter.files.has(a)).toBe(false);
    expect(adapter.files.has(b)).toBe(false);
    expect(adapter.files.has(c)).toBe(true);

    // (2) a save within the hour does not.
    const d = seed(adapter, "2026-06-04", "090000", "local", "d.md", 60);
    const e = seed(adapter, "2026-06-05", "090000", "local", "e.md", 60);
    setNow(new Date(2026, 5, 15, 10, 10, 0));
    await store.save("n2.md", "local", utf8("y"));
    expect(adapter.files.has(c)).toBe(true);
    expect(adapter.files.has(d)).toBe(true);
    expect(adapter.files.has(e)).toBe(true);

    // (3) after more than an hour it prunes again.
    setNow(new Date(2026, 5, 15, 12, 0, 0));
    await store.save("n3.md", "local", utf8("z"));
    const total = storeFiles(adapter).reduce(
      (sum, k) => sum + (adapter.files.get(k)?.bytes.byteLength ?? 0),
      0,
    );
    expect(total).toBeLessThanOrEqual(100);
    expect(adapter.files.has(c)).toBe(false);
  });

  it("a copy larger than the byte cap survives the prune its own save triggers", async () => {
    const { adapter, store, setNow } = setup({ maxTotalBytes: 10 });
    const big = (n: number) => utf8("x".repeat(n));
    await store.save("big.md", "local", big(60));
    const first = storeFiles(adapter).filter((k) => k.endsWith("/big.md"));
    expect(first).toHaveLength(1);
    expect(adapter.files.has(first[0]!)).toBe(true);

    // Past the prune throttle, so the second save prunes again.
    setNow(new Date(2026, 5, 15, 12, 0, 0));
    await store.save("big2.md", "local", big(60));
    const second = storeFiles(adapter).filter((k) => k.endsWith("/big2.md"));
    expect(second).toHaveLength(1);
    expect(adapter.files.has(second[0]!)).toBe(true);
    expect(adapter.files.has(first[0]!)).toBe(false);
  });
});
