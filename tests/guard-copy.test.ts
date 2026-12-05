import { describe, expect, it } from "vitest";
import { massDeletionBody } from "../src/app/guard-copy";
import type { PlanSafety } from "../src/engine/pipeline";
import { dicts } from "../src/i18n";

const safety = (o: Partial<PlanSafety>): PlanSafety => ({
  requiresConfirmation: true,
  reasons: [],
  emptiedCount: 0,
  emptiedLocalCount: 0,
  emptiedRemoteCount: 0,
  deleteLocalCount: 0,
  deleteRemoteCount: 0,
  witnessedDeleteRemoteCount: 0,
  deleteLocalFlagged: false,
  deleteRemoteFlagged: false,
  ...o,
});

describe("massDeletionBody", () => {
  it.each(["en", "ja"] as const)("%s: says the changes were not seen, with the unwitnessed counts", (locale) => {
    const body = massDeletionBody(locale, safety({ deleteRemoteFlagged: true, deleteRemoteCount: 12, deleteLocalFlagged: true, deleteLocalCount: 3 }));
    expect(body).toContain(dicts[locale]["modal.massDeletion.intro"]);
    expect(body).toContain("12");
    expect(body).toContain("3");
    expect(body).not.toContain("{count}");
  });

  it("describes every side the plan will delete on, since Continue runs the whole plan", () => {
    // Only the local side tripped, but the plan also deletes 2 unwitnessed
    // remote files and 5 the user deleted here: all three are described.
    const body = massDeletionBody(
      "en",
      safety({ deleteLocalFlagged: true, deleteLocalCount: 4, deleteRemoteCount: 2, witnessedDeleteRemoteCount: 5 }),
    );
    expect(body).toContain("4 files in this vault");
    expect(body).toContain("2 files in Dropbox would be deleted because they look missing");
    expect(body).toContain("5 more files in Dropbox would be deleted because you deleted them");
    const none = massDeletionBody("en", safety({ emptiedCount: 7, emptiedRemoteCount: 7 }));
    expect(none).not.toContain("files in this vault would be deleted");
    expect(none).not.toContain("files in Dropbox would be deleted");
    expect(none).toContain("7 files that had content are now empty in Dropbox");
  });

  it("the local-deletion line states the copy-then-trash order and the kept-on-failure rule", () => {
    expect(dicts.en["modal.massDeletion.local"]).toMatch(/moved to the trash after a copy is saved/);
    expect(dicts.en["modal.massDeletion.local"]).toMatch(/left in place/);
    expect(dicts.ja["modal.massDeletion.local"]).toContain("ゴミ箱に移します");
    expect(dicts.ja["modal.massDeletion.local"]).toContain("そのまま残ります");
  });

  it("every line has an en and a ja text with the same {count} placeholder", () => {
    for (const key of [
      "modal.massDeletion.local",
      "modal.massDeletion.remote",
      "modal.massDeletion.witnessed",
      "modal.massDeletion.emptiedLocal",
      "modal.massDeletion.emptiedRemote",
    ] as const) {
      expect(dicts.en[key]).toContain("{count}");
      expect(dicts.ja[key]).toContain("{count}");
    }
    expect(dicts.en["modal.massDeletion.intro"]).toContain("go ahead too");
  });

  it.each([
    ["en", { emptiedLocalCount: 2 }, "2 files that had content are now empty in this vault", "empty in Dropbox"],
    ["en", { emptiedRemoteCount: 3 }, "3 files that had content are now empty in Dropbox", "empty in this vault"],
    ["ja", { emptiedLocalCount: 2 }, "2 個のファイルが、この vault で空になっています", "Dropbox で空になっています"],
    ["ja", { emptiedRemoteCount: 3 }, "3 個のファイルが、Dropbox で空になっています", "この vault で空になっています"],
  ] as const)("%s: the emptied line names only the side that was emptied (%j)", (locale, counts, has, hasNot) => {
    const body = massDeletionBody(locale, safety({ emptiedCount: 5, ...counts }));
    expect(body).toContain(has);
    expect(body).not.toContain(hasNot);
  });

  it("names both sides when both have emptied files", () => {
    const body = massDeletionBody("en", safety({ emptiedCount: 5, emptiedLocalCount: 2, emptiedRemoteCount: 3 }));
    expect(body).toContain("2 files that had content are now empty in this vault");
    expect(body).toContain("3 files that had content are now empty in Dropbox");
  });

  it("the witnessed line is absent when no remote deletion was witnessed", () => {
    const body = massDeletionBody("ja", safety({ deleteRemoteCount: 3, deleteRemoteFlagged: true }));
    expect(body).not.toContain(dicts.ja["modal.massDeletion.witnessed"].split("{count}")[1]!);
  });
});
