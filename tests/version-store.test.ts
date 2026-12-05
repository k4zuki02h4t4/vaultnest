import { describe, expect, it } from "vitest";
import { FileVersionStore } from "../src/app/version-store";
import { utf8 } from "../src/engine/hash";
import { Logger } from "../src/log/log";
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

  it("a merge pair under cap pressure: the first half survives and the second fails full, never evicting the fresh half (review N1)", async () => {
    // Only FRESH copies create the pressure: 700 + 700 > 1200 and there is
    // nothing old to evict. With the fresh exemption removed, the second
    // save would evict the first half instead of failing, so this test
    // fails without it.
    const { adapter, store, setNow } = setup({ maxTotalBytes: 1200 });
    await store.save("m.md", "local", new Uint8Array(700).fill(97));
    setNow(new Date(2026, 5, 15, 10, 0, 1));
    await expect(store.save("m.md", "remote", new Uint8Array(700).fill(98))).rejects.toThrow(
      /version store is full/,
    );
    const left = storeFiles(adapter);
    expect(left).toHaveLength(1);
    expect(left[0]).toContain("/local/m.md");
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

describe("FileVersionStore protection copies (delete-local safety copy)", () => {
  it("a save costs no directory listing once the store is inventoried, however big the store is", async () => {
    const { adapter, store } = setup();
    // A store with many day and time folders: the old newest-copy lookup
    // walked all of it on every save.
    for (let d = 1; d <= 14; d++) {
      for (let h = 0; h < 20; h++) {
        seed(
          adapter,
          `2026-06-${String(d).padStart(2, "0")}`,
          `${String(h).padStart(2, "0")}0000`,
          "local",
          `n${d}-${h}.md`,
        );
      }
    }
    let lists = 0;
    const realList = adapter.list.bind(adapter);
    adapter.list = async (dir: string) => {
      lists++;
      return realList(dir);
    };
    await store.save("first.md", "local", utf8("1")); // pays the one inventory walk
    const afterFirst = lists;
    expect(afterFirst).toBeGreaterThan(0);
    for (let i = 0; i < 25; i++) await store.save(`batch${i}.md`, "local", utf8(`body ${i}`));
    // Per-save cost no longer depends on the store: only the parent-dir
    // creation for the new copy may list (none here), never the tree.
    expect(lists - afterFirst).toBeLessThanOrEqual(0);
  });

  it("does not skip onto an identical copy that is no longer fresh: a new copy is written", async () => {
    const { adapter, store, setNow } = setup();
    await store.save("a.md", "local", utf8("same"));
    // Within the hour: skipped, the existing copy is fresh enough.
    setNow(new Date(2026, 5, 15, 10, 30, 0));
    await store.save("a.md", "local", utf8("same"));
    expect(storeFiles(adapter)).toHaveLength(1);
    // Two hours after the first copy: it is not fresh, so a delete's
    // protection copy must be a new one with its own retention horizon.
    setNow(new Date(2026, 5, 15, 12, 5, 0));
    await store.save("a.md", "local", utf8("same"));
    expect(storeFiles(adapter)).toHaveLength(2);
    expect(storeFiles(adapter)[1]).toContain("/120500/");
  });

  it("a nearly expired identical copy (day 29) is replaced by a fresh one", async () => {
    const { adapter, store, setNow } = setup();
    seed(adapter, "2026-05-17", "100000", "local", "a.md", 4); // 29 days old; "aaaa"
    setNow(new Date(2026, 5, 15, 10, 0, 0));
    await store.save("a.md", "local", utf8("aaaa"));
    const files = storeFiles(adapter);
    expect(files).toHaveLength(2);
    expect(files.some((f) => f.includes("/2026-06-15/"))).toBe(true);
  });

  it("prune never evicts fresh copies, even over the byte cap", async () => {
    const { adapter, store, setNow } = setup({ maxTotalBytes: 100 });
    const recent = seed(adapter, "2026-06-15", "093000", "local", "r.md", 80);
    const old = seed(adapter, "2026-06-10", "093000", "local", "o.md", 80);
    setNow(new Date(2026, 5, 15, 10, 0, 0));
    await store.prune();
    expect(adapter.files.has(recent)).toBe(true);
    expect(adapter.files.has(old)).toBe(false);
  });

  it("fails the save, and writes nothing, when the cap cannot be met without evicting a fresh copy", async () => {
    const { adapter, store } = setup({ maxTotalBytes: 100 });
    const fresh = seed(adapter, "2026-06-15", "095500", "local", "r.md", 80);
    await expect(store.save("new.md", "local", new Uint8Array(40).fill(1))).rejects.toThrow(
      /version store is full/,
    );
    expect(adapter.files.has(fresh)).toBe(true);
    expect(storeFiles(adapter)).toEqual([fresh]);
  });

  it("makes room by evicting old copies before it would fail", async () => {
    const { adapter, store } = setup({ maxTotalBytes: 100 });
    const old = seed(adapter, "2026-06-10", "095500", "local", "o.md", 80);
    await store.save("new.md", "local", new Uint8Array(40).fill(1));
    expect(adapter.files.has(old)).toBe(false);
    expect(storeFiles(adapter).filter((f) => f.endsWith("/new.md"))).toHaveLength(1);
  });

  it("a save that cannot fit fails without evicting older copies first (SEN-N2)", async () => {
    const { adapter, store } = setup({ maxTotalBytes: 100 });
    const old = seed(adapter, "2026-06-10", "095500", "local", "o.md", 30);
    const fresh = seed(adapter, "2026-06-15", "095500", "local", "r.md", 80);
    await expect(store.save("new.md", "local", new Uint8Array(40).fill(1))).rejects.toThrow(
      /version store is full/,
    );
    // Evicting the old copy would not have made the save fit, so it stays.
    expect(storeFiles(adapter).sort()).toEqual([old, fresh].sort());
  });
});

describe("FileVersionStore inventory upkeep", () => {
  /** A real adapter's remove() rejects for a missing file. */
  const strictRemove = (adapter: FakeDataAdapter) => {
    const real = adapter.remove.bind(adapter);
    adapter.remove = async (path: string) => {
      if (!adapter.files.has(path)) throw new Error(`ENOENT: ${path}`);
      return real(path);
    };
  };

  it("a copy deleted behind the store's back stops counting against the cap (PER-12)", async () => {
    const { adapter, store, setNow } = setup({ maxTotalBytes: 100 });
    strictRemove(adapter);
    const old = seed(adapter, "2026-06-10", "095500", "local", "o.md", 80);
    await store.save("a.md", "local", utf8("a")); // inventories the store
    adapter.files.delete(old); // the user deleted it by hand
    setNow(new Date(2026, 5, 15, 10, 1, 0));
    // Needs the 80 bytes back: the stale entry must be dropped, not wedge the save.
    await store.save("b.md", "local", new Uint8Array(90).fill(1));
    expect(storeFiles(adapter).filter((f) => f.endsWith("/b.md"))).toHaveLength(1);
  });

  it("a dedup candidate deleted by hand is dropped and the save writes a fresh copy (PER-11/12)", async () => {
    const { adapter, store, setNow } = setup();
    await store.save("a.md", "local", utf8("v1"));
    setNow(new Date(2026, 5, 15, 10, 10, 0));
    await store.save("a.md", "local", utf8("v2"));
    const v2 = storeFiles(adapter).find((f) => f.includes("/101000/"))!;
    adapter.files.delete(v2);
    setNow(new Date(2026, 5, 15, 10, 20, 0));
    await store.save("a.md", "local", utf8("v2")); // newest was gone: written anew
    setNow(new Date(2026, 5, 15, 10, 25, 0));
    await store.save("a.md", "local", utf8("v2")); // and now it dedups against the new newest
    expect(storeFiles(adapter)).toHaveLength(2);
  });

  it("a failed inventory build is retried by the next save and saves fail meanwhile (SEC-8)", async () => {
    const { adapter, store } = setup({ maxTotalBytes: 100 });
    const old = seed(adapter, "2026-06-10", "095500", "local", "o.md", 90);
    const realList = adapter.list.bind(adapter);
    let broken = true;
    adapter.list = async (dir: string) => {
      if (broken) throw new Error("listing failed");
      return realList(dir);
    };
    await expect(store.save("a.md", "local", new Uint8Array(50).fill(1))).rejects.toThrow(
      /listing failed/,
    );
    expect(storeFiles(adapter)).toEqual([old]); // nothing written uncapped
    broken = false;
    await store.save("a.md", "local", new Uint8Array(50).fill(1));
    expect(adapter.files.has(old)).toBe(false); // the cap is in force again
    expect(storeFiles(adapter).filter((f) => f.endsWith("/a.md"))).toHaveLength(1);
  });

  it("the first save reuses its inventory walk for the first prune (PER-13)", async () => {
    const build = () => {
      const t = setup();
      for (let d = 1; d <= 6; d++) {
        for (let h = 0; h < 5; h++) {
          seed(t.adapter, `2026-06-0${d}`, `${String(h).padStart(2, "0")}0000`, "local", `n${d}-${h}.md`);
        }
      }
      let lists = 0;
      const realList = t.adapter.list.bind(t.adapter);
      t.adapter.list = async (dir: string) => {
        lists++;
        return realList(dir);
      };
      return { ...t, lists: () => lists };
    };
    const pruneOnly = build();
    await pruneOnly.store.prune(); // one walk
    const oneWalk = pruneOnly.lists();
    const firstSave = build();
    await firstSave.store.save("x.md", "local", utf8("x"));
    // One walk plus the cheap root listing of the prune; two walks would be ~2x.
    expect(firstSave.lists()).toBeLessThanOrEqual(oneWalk + 2);
  });
});

describe("FileVersionStore round-3 fixes", () => {
  /** A remove() that fails for `stuck` the way a locked or read-only file does. */
  const stickRemove = (adapter: FakeDataAdapter, stuck: Set<string>) => {
    const real = adapter.remove.bind(adapter);
    adapter.remove = async (path: string) => {
      if (stuck.has(path)) throw new Error(`EPERM: ${path}`);
      return real(path);
    };
  };

  it("one undeletable copy does not abort the prune, which is retried by the next save (item 1)", async () => {
    const { adapter, store, setNow } = setup();
    const paths: string[] = [];
    for (let i = 0; i < 22; i++) {
      const day = `2026-06-${String(i + 1).padStart(2, "0")}`;
      paths.push(seed(adapter, day, "120000", "local", "notes/a.md"));
    }
    // The two over-count copies are the oldest; the oldest one is stuck.
    const stuck = new Set([paths[0]!]);
    stickRemove(adapter, stuck);
    setNow(new Date(2026, 5, 25, 10, 0, 0));
    await store.prune();
    expect(adapter.files.has(paths[0]!)).toBe(true); // stuck, still on disk
    expect(adapter.files.has(paths[1]!)).toBe(false); // the rest went on
    // Unstick; a save well within the hour retries the prune.
    stuck.clear();
    setNow(new Date(2026, 5, 25, 10, 5, 0));
    await store.save("other.md", "local", utf8("x"));
    expect(adapter.files.has(paths[0]!)).toBe(false);
    expect(storeFiles(adapter).filter((f) => f.endsWith("/notes/a.md"))).toHaveLength(20);
  });

  it("a stuck copy in the byte-cap pass is skipped and the later ones still evicted (item 1)", async () => {
    const { adapter, store, setNow } = setup({ maxTotalBytes: 100 });
    const a = seed(adapter, "2026-06-01", "090000", "local", "a.md", 60);
    const b = seed(adapter, "2026-06-02", "090000", "local", "b.md", 60);
    const c = seed(adapter, "2026-06-03", "090000", "local", "c.md", 60);
    stickRemove(adapter, new Set([a]));
    setNow(new Date(2026, 5, 15, 10, 0, 0));
    await store.prune();
    expect(adapter.files.has(a)).toBe(true);
    expect(adapter.files.has(b)).toBe(false);
    // 180 bytes: still over the cap after b, so c goes too; only the stuck copy stays.
    expect(adapter.files.has(c)).toBe(false);
    expect(storeFiles(adapter)).toEqual([a]);
  });

  it("two different saves of one path in one second keep both copies (item 2)", async () => {
    const { adapter, store } = setup();
    await store.save("a.md", "local", utf8("first"));
    await store.save("a.md", "local", utf8("second"));
    await store.save("a.md", "local", utf8("third"));
    const files = storeFiles(adapter);
    expect(files).toHaveLength(3);
    const contents = files.map((f) => new TextDecoder().decode(adapter.files.get(f)!.bytes)).sort();
    expect(contents).toEqual(["first", "second", "third"]);
    // The inventory agrees with the disk: a restarted store sees all three,
    // and the newest (last saved) is the dedup candidate.
    const again = new FileVersionStore(fakeApp(adapter), () => new Date(2026, 5, 15, 10, 0, 1));
    await again.save("a.md", "local", utf8("third"));
    expect(storeFiles(adapter)).toHaveLength(3);
    await again.save("a.md", "local", utf8("fourth"));
    expect(storeFiles(adapter)).toHaveLength(4);
  });

  it("a stat that fails fails the inventory build instead of counting 0 bytes (item 5)", async () => {
    const { adapter, store } = setup({ maxTotalBytes: 100 });
    const big = seed(adapter, "2026-06-10", "095500", "local", "o.md", 90);
    const realStat = adapter.stat.bind(adapter);
    let broken = true;
    adapter.stat = async (path: string) => {
      if (broken && path === big) throw new Error("EIO");
      return realStat(path);
    };
    await expect(store.save("a.md", "local", new Uint8Array(50).fill(1))).rejects.toThrow(/EIO/);
    expect(storeFiles(adapter)).toEqual([big]); // nothing written uncapped
    broken = false;
    await store.save("a.md", "local", new Uint8Array(50).fill(1));
    expect(adapter.files.has(big)).toBe(false); // the 90 bytes counted: cap enforced
  });

  it("eviction frees a margin, so a store at the cap does not evict on every save (item 6)", async () => {
    const { adapter, store } = setup({ maxTotalBytes: 100 });
    const old: string[] = [];
    for (let i = 1; i <= 10; i++) {
      old.push(seed(adapter, `2026-06-0${i === 10 ? "9" : i}`, `0${i - 1}0000`, "local", `o${i}.md`, 10));
    }
    let removes = 0;
    const real = adapter.remove.bind(adapter);
    adapter.remove = async (p: string) => {
      removes++;
      return real(p);
    };
    await store.save("n1.md", "local", new Uint8Array(10).fill(1));
    const first = removes;
    expect(first).toBeGreaterThanOrEqual(2); // need 10, margin 10 more
    expect(adapter.files.has(old[0]!)).toBe(false); // oldest first
    await store.save("n2.md", "local", new Uint8Array(10).fill(2));
    expect(removes).toBe(first); // fits in the freed margin: no eviction
  });

  it("a background prune yields to a queued save instead of walking in front of it (item 7)", async () => {
    const build = () => {
      const t = setup();
      for (let d = 1; d <= 6; d++) {
        for (let h = 0; h < 5; h++) {
          seed(t.adapter, `2026-06-0${d}`, `${String(h).padStart(2, "0")}0000`, "local", `n${d}-${h}.md`);
        }
      }
      let stats = 0;
      const realStat = t.adapter.stat.bind(t.adapter);
      t.adapter.stat = async (p: string) => {
        stats++;
        return realStat(p);
      };
      let lists = 0;
      const realList = t.adapter.list.bind(t.adapter);
      t.adapter.list = async (dir: string) => {
        lists++;
        return realList(dir);
      };
      return { ...t, stats: () => stats, lists: () => lists };
    };
    const alone = build();
    await alone.store.prune();
    const oneWalkLists = alone.lists();
    const both = build();
    const p = both.store.prune();
    const s = both.store.save("x.md", "local", utf8("x"));
    await Promise.all([p, s]);
    // Without the yield the prune walks (30 stats) and the save reuses that
    // inventory. With it the prune steps aside before its first stat, so no
    // stat is spent in front of the save, and the save builds the inventory
    // itself: the directory listings of the aborted partial walk are extra.
    expect(both.stats()).toBe(30);
    expect(both.lists()).toBeGreaterThan(oneWalkLists);
    expect(storeFiles(both.adapter).some((f) => f.endsWith("/x.md"))).toBe(true);
  });

  it("the yielded prune is not lost: the save's own prune pass applies retention (item 7)", async () => {
    const { adapter, store, setNow } = setup({ maxTotalBytes: 100 });
    const a = seed(adapter, "2026-06-01", "090000", "local", "a.md", 60);
    const b = seed(adapter, "2026-06-02", "090000", "local", "b.md", 60);
    const c = seed(adapter, "2026-06-03", "090000", "local", "c.md", 60);
    setNow(new Date(2026, 5, 15, 10, 0, 0));
    const p = store.prune();
    const s = store.save("x.md", "local", utf8("x"));
    await Promise.all([p, s]);
    expect(adapter.files.has(a)).toBe(false);
    expect(adapter.files.has(b)).toBe(false);
    expect(adapter.files.has(c)).toBe(true);
  });
});

describe("FileVersionStore round-4 fixes", () => {
  const seedStuck = (adapter: FakeDataAdapter) => {
    const paths: string[] = [];
    for (let i = 0; i < 22; i++) {
      const day = `2026-06-${String(i + 1).padStart(2, "0")}`;
      paths.push(seed(adapter, day, "120000", "local", "notes/a.md"));
    }
    return paths;
  };

  it("a day-folder rmdir failure is skipped: the count pass still runs and the prune is retried (item 1)", async () => {
    const { adapter, store, setNow } = setup();
    const paths = seedStuck(adapter);
    const oldFolder = `${ROOT}/2026-04-01`;
    seed(adapter, "2026-04-01", "120000", "local", "old.md");
    let stuck = true;
    const realRmdir = adapter.rmdir.bind(adapter);
    adapter.rmdir = async (path: string, recursive?: boolean) => {
      if (stuck && path === oldFolder) throw new Error(`EPERM: ${path}`);
      return realRmdir(path, recursive);
    };
    setNow(new Date(2026, 5, 25, 10, 0, 0));
    await expect(store.prune()).resolves.toBeUndefined();
    expect(adapter.folders.has(oldFolder)).toBe(true); // stuck, still there
    expect(adapter.files.has(paths[0]!)).toBe(false); // the count pass ran anyway
    stuck = false;
    setNow(new Date(2026, 5, 25, 10, 6, 0));
    await store.save("other.md", "local", utf8("x")); // retried promptly
    expect(adapter.folders.has(oldFolder)).toBe(false);
  });

  it("evicting for a copy bigger than 0.9 x cap removes only what fitting needs (NEW-1)", async () => {
    const { adapter, store, setNow } = setup({ maxTotalBytes: 100 });
    const a = seed(adapter, "2026-06-01", "090000", "local", "a.md", 30);
    const b = seed(adapter, "2026-06-02", "090000", "local", "b.md", 30);
    const c = seed(adapter, "2026-06-03", "090000", "local", "c.md", 5);
    setNow(new Date(2026, 5, 15, 10, 0, 0));
    await store.save("big.md", "local", new Uint8Array(91).fill(1));
    // Needs total <= 9: a and b must go, the 5-byte c still fits and stays.
    expect(adapter.files.has(a)).toBe(false);
    expect(adapter.files.has(b)).toBe(false);
    expect(adapter.files.has(c)).toBe(true);
  });

  it("after a failed prune the retry waits out a short backoff, then runs (NEW-3)", async () => {
    const { adapter, store, setNow } = setup();
    const paths = seedStuck(adapter);
    const stuck = new Set([paths[0]!]);
    const real = adapter.remove.bind(adapter);
    adapter.remove = async (path: string) => {
      if (stuck.has(path)) throw new Error(`EPERM: ${path}`);
      return real(path);
    };
    setNow(new Date(2026, 5, 25, 10, 0, 0));
    await store.prune(); // fails: paths[0] stuck
    let lists = 0;
    const realList = adapter.list.bind(adapter);
    adapter.list = async (dir: string) => {
      lists++;
      return realList(dir);
    };
    setNow(new Date(2026, 5, 25, 10, 1, 0));
    await store.save("s1.md", "local", utf8("1"));
    setNow(new Date(2026, 5, 25, 10, 3, 0));
    await store.save("s2.md", "local", utf8("2"));
    expect(lists).toBe(0); // inside the backoff window: no re-run
    stuck.clear();
    setNow(new Date(2026, 5, 25, 10, 6, 0));
    await store.save("s3.md", "local", utf8("3"));
    expect(lists).toBeGreaterThan(0); // after it: retried
    expect(adapter.files.has(paths[0]!)).toBe(false);
  });

  it("a permanently failing stat is logged at error level naming the copy (NEW-2)", async () => {
    const adapter = new FakeDataAdapter();
    const logger = new Logger(() => false);
    const store = new FileVersionStore(
      fakeApp(adapter),
      () => new Date(2026, 5, 15, 10, 0, 0),
      undefined,
      logger,
    );
    const bad = seed(adapter, "2026-06-10", "095500", "local", "o.md", 9);
    adapter.stat = async () => {
      throw new Error("EIO");
    };
    await expect(store.save("a.md", "local", utf8("x"))).rejects.toThrow(/EIO/);
    const errors = logger.all().filter((e) => e.level === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain(bad);
    expect(errors[0]!.message).toContain("EIO");
  });

  it("a yielding background prune calls no rmdir before the walk's first stat (ordering)", async () => {
    const { adapter, store, setNow } = setup();
    seed(adapter, "2026-04-01", "120000", "local", "old.md");
    for (let h = 0; h < 3; h++) seed(adapter, "2026-06-10", `0${h}0000`, "local", `n${h}.md`);
    const calls: string[] = [];
    const realStat = adapter.stat.bind(adapter);
    adapter.stat = async (p: string) => {
      calls.push("stat");
      return realStat(p);
    };
    const realRmdir = adapter.rmdir.bind(adapter);
    adapter.rmdir = async (p: string, recursive?: boolean) => {
      calls.push("rmdir");
      return realRmdir(p, recursive);
    };
    setNow(new Date(2026, 5, 25, 10, 0, 0));
    const p = store.prune();
    const s = store.save("x.md", "local", utf8("x"));
    await Promise.all([p, s]);
    expect(calls).toContain("rmdir");
    expect(calls).toContain("stat");
    expect(calls.indexOf("rmdir")).toBeGreaterThan(calls.indexOf("stat"));
  });

  it("a prune that throws after a save is logged, and the save still succeeds (SEN-2)", async () => {
    const adapter = new FakeDataAdapter();
    const logger = new Logger(() => false);
    const store = new FileVersionStore(
      fakeApp(adapter),
      () => new Date(2026, 5, 15, 10, 0, 0),
      undefined,
      logger,
    );
    seed(adapter, "2026-06-10", "095500", "local", "o.md", 9);
    let written = false;
    const realWrite = adapter.writeBinary.bind(adapter);
    adapter.writeBinary = async (p: string, d: ArrayBuffer) => {
      await realWrite(p, d);
      written = true;
    };
    const realList = adapter.list.bind(adapter);
    adapter.list = async (dir: string) => {
      if (written && dir === ROOT) throw new Error("EIO-prune");
      return realList(dir);
    };
    await expect(store.save("a.md", "local", utf8("x"))).resolves.toBeUndefined();
    const errors = logger.all().filter((e) => e.level === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain("prune");
    expect(errors[0]!.message).toContain("EIO-prune");
  });

  it("a yielded background prune leaves expired day folders and their entries alone (NEW-4)", async () => {
    const { adapter, store, setNow } = setup();
    const old = seed(adapter, "2026-04-01", "120000", "local", "old.md");
    for (let h = 0; h < 3; h++) seed(adapter, "2026-06-10", `0${h}0000`, "local", `n${h}.md`);
    setNow(new Date(2026, 5, 25, 10, 0, 0));
    const p = store.prune();
    const s = store.save("x.md", "local", utf8("x"));
    await Promise.all([p, s]);
    // The save's own prune (not the yielded one) applied retention.
    expect(adapter.files.has(old)).toBe(false);
    expect(adapter.folders.has(`${ROOT}/2026-04-01`)).toBe(false);
  });
});
