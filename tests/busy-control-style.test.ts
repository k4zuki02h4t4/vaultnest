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
    expect(ruleBody(TOGGLE_RING) ?? "").toMatch(/position:\s*absolute/);
  });

  it("uses Obsidian theme variables, not fixed colors", () => {
    const body = ruleBody(BUTTON_RING) ?? "";
    expect(body).toMatch(/var\(--interactive-accent\)/);
    expect(body).not.toMatch(/#[0-9a-f]{3,8}\b|rgb\(/i);
  });

  it("places the toggle ring beside the container, on ::before", () => {
    // A shared base rule supplies the common declarations; a later override rule moves the ring left.
    const bodies = ruleBodies(TOGGLE_RING);
    expect(bodies.length).toBeGreaterThan(0);
    expect(bodies.some((b) => /position:\s*absolute/.test(b))).toBe(true);
    expect(bodies.some((b) => /right:\s*auto/.test(b))).toBe(true);
    expect(bodies.some((b) => /left:\s*calc\(/.test(b))).toBe(true);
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
    expect(media).toContain(TOGGLE_RING);
    expect(media).toMatch(/animation:\s*none/);
  });

  it("no longer has the sticky busy-row rule", () => {
    expect(ruleBody(".vaultnest-busy-row")).toBeUndefined();
    expect(css).not.toContain("vaultnest-busy-row");
  });
});
