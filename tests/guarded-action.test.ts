import { describe, expect, it, vi } from "vitest";
import { makeGuardedAction } from "../src/app/guarded-action";

function setup(service: { isResolving(): boolean } | null) {
  const calls: string[] = [];
  const notify = vi.fn((key: string) => void calls.push(`notify:${key}`));
  const force = vi.fn(() => void calls.push("force"));
  const guarded = makeGuardedAction({ getService: () => service, notify, force });
  return { guarded, notify, force, calls };
}

describe("makeGuardedAction", () => {
  it("not connected: notifies, skips fn, still redraws", async () => {
    const { guarded, notify, force } = setup(null);
    const fn = vi.fn(async () => {});
    await guarded(fn);
    expect(fn).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith("notice.notConnected");
    expect(force).toHaveBeenCalledTimes(1);
  });

  it("busy resolving: notifies, skips fn, still redraws", async () => {
    const { guarded, notify, force } = setup({ isResolving: () => true });
    const fn = vi.fn(async () => {});
    await guarded(fn);
    expect(fn).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith("notice.busy");
    expect(force).toHaveBeenCalledTimes(1);
  });

  it("success: runs fn once, no notice, redraws after fn", async () => {
    const { guarded, notify, force, calls } = setup({ isResolving: () => false });
    await guarded(async () => void calls.push("fn"));
    expect(notify).not.toHaveBeenCalled();
    expect(force).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(["fn", "force"]);
  });

  it("fn throws: notifies with 8000 ms, does not reject, redraws", async () => {
    const { guarded, notify, force } = setup({ isResolving: () => false });
    await expect(
      guarded(async () => {
        throw new Error("boom");
      }),
    ).resolves.toBeUndefined();
    expect(notify).toHaveBeenCalledWith("notice.resolutionFailed", 8000);
    expect(force).toHaveBeenCalledTimes(1);
  });

  it("redraws even when getService itself throws", async () => {
    const force = vi.fn();
    const guarded = makeGuardedAction({
      getService: () => {
        throw new Error("x");
      },
      notify: vi.fn(),
      force,
    });
    await expect(guarded(async () => {})).rejects.toThrow("x");
    expect(force).toHaveBeenCalledTimes(1);
  });
});
