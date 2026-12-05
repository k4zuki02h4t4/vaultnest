import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { IndexedDbWitnessPersistence } from "../src/app/witness-store";
import { DeleteWitnessLog } from "../src/engine/witness";

describe("IndexedDbWitnessPersistence", () => {
  it("round-trips the log across a restart", async () => {
    const log = new DeleteWitnessLog(new IndexedDbWitnessPersistence("vaultnest-test-witness"));
    await log.record("a.md", true);
    await log.flush();
    const restarted = new DeleteWitnessLog(new IndexedDbWitnessPersistence("vaultnest-test-witness"));
    const got = await restarted.snapshot({ existsLocally: () => false, inBase: () => true });
    expect([...got]).toEqual(["a.md"]);
  });

  it("an empty database loads as nothing witnessed", async () => {
    const store = new IndexedDbWitnessPersistence("vaultnest-test-witness-empty");
    expect(await store.load()).toBeUndefined();
  });
});
