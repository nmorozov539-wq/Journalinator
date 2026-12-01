/**
 * Static note-skin audit for R6 (smooth paper) and board-background preservation.
 *
 * No Foundry boot, no document model and no rendering: these assertions read the shipped CSS and
 * confirm that built-in note paper no longer paints the procedural grain tile, while the cork
 * board layer, paper colour/corners/shadows, explicit user background images and the separate
 * single-layer rubber-stamp glyph mask remain in place.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { JSDOM } from "jsdom";

import { manifestCss, styleFiles } from "./style-files.mjs";

const root = new URL("../", import.meta.url);

function flattenRules(rules) {
  return [...rules].flatMap(rule => rule.cssRules ? flattenRules(rule.cssRules) : [rule]);
}

function stylesheetRules(css) {
  const dom = new JSDOM("<!doctype html><style></style>");
  const style = dom.window.document.querySelector("style");
  style.textContent = css;
  return flattenRules(dom.window.document.styleSheets[0].cssRules);
}

const rules = stylesheetRules(manifestCss);
const ruleFor = selectorPart => rules.find(rule => rule.selectorText?.includes(selectorPart));
const rulesFor = selectorPart => rules.filter(rule => rule.selectorText?.includes(selectorPart));

/** Everything that paints paper/card material, including layered and pseudo-element rules. */
const noteRules = rules.filter(rule => /\.jn-card(?:\b|[-:])/.test(rule.selectorText ?? ""));

test("built-in note skins contain no procedural grain or noise background layer", () => {
  assert.ok(noteRules.length > 0, "note-skin rules were parsed");
  for (const rule of noteRules) {
    const declarations = rule.style.cssText.toLowerCase();
    assert.doesNotMatch(declarations, /--jn-sc-grain/, `${rule.selectorText} still consumes grain`);
    assert.doesNotMatch(declarations, /grain\.svg/, `${rule.selectorText} still paints grain.svg`);
  }
  // The token may stay in the theme schema for compatibility, but no shipped CSS consumes it.
  assert.doesNotMatch(manifestCss, /--jn-sc-grain/);
  assert.doesNotMatch(manifestCss, /grain\.svg/);
});

test("paper colour, corners, shadows and non-grain ruling/margin layers are preserved", () => {
  const paper = ruleFor(".jn-card > .jn-card-paper");
  assert.ok(paper, "shared v2 paper rule exists");
  const paperCss = paper.style.cssText;
  assert.match(paperCss, /background-color:\s*var\(--jn-skin-paper-token/,
    "the skin paper colour is still the base");
  assert.match(paperCss, /border-radius:\s*[^;]+/, "paper corners remain");
  assert.match(paperCss, /box-shadow:\s*[^;]+/, "paper shadow remains");
  assert.match(paperCss, /background-image:\s*linear-gradient/,
    "the soft top gloss remains");

  const compact = ruleFor(".jn-card.jn-compact > .jn-card-main");
  assert.match(compact.style.cssText, /repeating-linear-gradient/,
    "compact paper ruling is not grain and stays");
  const document = ruleFor(".jn-card.jn-card-document > .jn-card-main");
  assert.match(document.style.cssText, /--jn-sc-doc-margin/,
    "document margin band is not grain and stays");
});

test("explicit user decorative images remain supported alongside smooth paper", () => {
  const wash = ruleFor(".jn-card-paper::before");
  assert.ok(wash, "the decorative wash pseudo-element still exists");
  assert.match(wash.style.cssText, /background-image:\s*var\(--jn-skin-bg/,
    "user-selected backgroundImage still paints through --jn-skin-bg");
  assert.equal(ruleFor(".jn-card > .jn-card-background"), undefined,
    "the dead explicit image layer is not shipped");
});

test("rubber-stamp uses a single glyph mask, never a textured square fallback", () => {
  const stamp = rules.find(rule => rule.selectorText?.trim() === ".jn-canvas .jn-stamp");
  assert.ok(stamp, "the stamp rule is active");
  const declarations = stamp.style.cssText;
  assert.match(declarations, /mask-image:\s*var\(--jn-stamp-url\)/,
    "the stamp is shaped only by its glyph alpha");
  assert.doesNotMatch(declarations, /jn-ink-noise/,
    "no second mask layer is left to paint a square noise texture");
  assert.doesNotMatch(declarations, /mask-composite/,
    "no mask compositing is required");
  assert.doesNotMatch(manifestCss, /--jn-ink-noise/);
});

test("cork board background and vignette are unchanged", () => {
  const board = rulesFor(".jn-canvas").find(rule => /--jn-sc-cork/.test(rule.style.cssText));
  assert.ok(board, "the stylized board rule is active");
  assert.match(board.style.cssText, /background-color:\s*var\(--jn-sc-cork/,
    "board cork colour remains");
  const cork = rulesFor(".jn-canvas::before")
    .find(rule => /--jn-sc-cork-tile/.test(rule.style.cssText));
  assert.ok(cork, "the stylized cork layer is active");
  assert.match(cork.style.cssText, /cork\.svg/, "the bundled cork fallback remains");
  assert.match(cork.style.cssText, /--jn-sc-cork-size/,
    "world-anchored cork tile sizing remains");
  const vignette = rulesFor(".jn-canvas::after")
    .find(rule => /--jn-sc-board-light|--jn-sc-board-vignette/.test(rule.style.cssText));
  assert.ok(vignette, "the stylized board light/vignette layer remains");
  assert.match(vignette.style.cssText, /radial-gradient/);
  assert.ok(existsSync(new URL("assets/stylized/cork.svg", root)),
    "the shared cork asset was not deleted");
});

test("style files are syntactically balanced after the paper edits", () => {
  for (const { path, css } of styleFiles) {
    const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
    assert.equal(
      (withoutComments.match(/\{/g) ?? []).length,
      (withoutComments.match(/\}/g) ?? []).length,
      `${path} has balanced braces`
    );
  }
});
