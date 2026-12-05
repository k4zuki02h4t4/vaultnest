import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { BUSY_CONTROL_CLASS } from "../src/app/settings-controls";

const css = readFileSync(resolve(__dirname, "..", "styles.css"), "utf8");

/** Bodies of ALL top-level rules whose selector list contains `selector`, in source order. */
function ruleBodies(selector: string): string[] {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");
  const re = new RegExp(`(?:^|\\})\\s*(?:[^{}]*,\\s*)?${escaped}\\s*(?:,[^{}]*)?\\{([^}]*)\\}`, "gm");
  return [...css.matchAll(re)].map((m) => m[1] ?? "");
}

/** Body of the first top-level rule whose selector list contains `selector`. */
function ruleBody(selector: string): string | undefined {
  return ruleBodies(selector)[0];
}

const BUTTON_RING = `.${BUSY_CONTROL_CLASS}:not(.checkbox-container)::after`;
const TOGGLE_RING = `.checkbox-container.${BUSY_CONTROL_CLASS}::before`;

describe("busy control stylesheet", () => {
  it("has a rule for the shared busy-control class", () => {
    expect(ruleBody(`.${BUSY_CONTROL_CLASS}`)).toBeDefined();
  });

  it("draws a spinner ring with the spin animation", () => {
    const body = ruleBody(BUTTON_RING) ?? "";
    expect(body).toMatch(/animation:\s*vaultnest-spin\b/);
    expect(body).toMatch(/border-radius:\s*50%/);
    expect(css).toMatch(/@keyframes\s+vaultnest-spin\s*\{[^}]*\{[^}]*rotate\(360deg\)/);
  });

  it("is positioned absolutely on the control so layout does not shift", () => {
    expect(ruleBody(`.${BUSY_CONTROL_CLASS}`) ?? "").toMatch(/position:\s*relative/);
    expect(ruleBody(BUTTON_RING) ?? "").toMatch(/position:\s*absolute/);
  });

  it("uses Obsidian theme variables, not fixed colors", () => {
    const body = ruleBody(BUTTON_RING) ?? "";
    expect(body).toMatch(/var\(--interactive-accent\)/);
    expect(body).not.toMatch(/#[0-9a-f]{3,8}\b|rgb\(/i);
  });

  it("draws no ring on the toggle (the knob covers the whole track)", () => {
    expect(ruleBodies(TOGGLE_RING)).toEqual([]);
    expect(css).not.toMatch(/\.checkbox-container\.vaultnest-busy-control::before/);
    expect(css).not.toContain("calc(-1 *");
  });

  it("swaps the sharing.enable row name to the busy label while it runs", () => {
    const main = readFileSync(resolve(__dirname, "..", "src", "main.ts"), "utf8");
    const start = main.indexOf('"sharing.enable": {');
    expect(start).toBeGreaterThan(-1);
    const end = main.indexOf("desc:", start);
    expect(end).toBeGreaterThan(start);
    const region = main.slice(start, end);
    expect(region).toContain("busyLabelKey(");
    expect(region).toContain('"settings.sharing.enable"');
  });

  it("never styles ::after of the toggle container (Obsidian draws the knob there)", () => {
    expect(css).not.toMatch(/\.checkbox-container\.vaultnest-busy-control[^{},]*::after/);
    expect(css).not.toMatch(/\.checkbox-container\.vaultnest-busy-control::after/);
    expect(ruleBody(BUTTON_RING)).toBeDefined();
    expect(BUTTON_RING).toContain(":not(.checkbox-container)");
  });

  it("keeps the button ring clear of the busy label", () => {
    expect(ruleBody(`.${BUSY_CONTROL_CLASS}`) ?? "").toMatch(/padding-inline-end:\s*calc\(/);
  });

  it("stops the spin under prefers-reduced-motion", () => {
    const media = /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?\})\s*\}/.exec(css)?.[1] ?? "";
    expect(media).toContain(BUTTON_RING);
    expect(media).toMatch(/animation:\s*none/);
  });

  it("no longer has the sticky busy-row rule", () => {
    expect(ruleBody(".vaultnest-busy-row")).toBeUndefined();
    expect(css).not.toContain("vaultnest-busy-row");
  });
});
