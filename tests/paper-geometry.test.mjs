/**
 * Isolated static geometry fixture for the note paper contract.
 *
 * This file does not boot Foundry, create documents or run the application. It parses the real
 * stylesheets and applies them to the fixed DOM shape used by the canvas:
 *
 *   .jn-card (inline width/min-height) > .jn-card-paper (painted paper)
 *   .jn-card > b.jn-card-resize
 *
 * jsdom has no layout engine, so these assertions prove the DOM/CSS contract (the paper is the
 * stretched flex child of the root, selection is drawn on the paper, and the handle is positioned
 * from the same root box). Physical pixel alignment remains UNVERIFIED.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

const root = new URL("../", import.meta.url);
const journal = readFileSync(new URL("styles/journal.css", root), "utf8");
const stylized = readFileSync(new URL("styles/stylized.css", root), "utf8");

function flattenRules(rules) {
  return [...rules].flatMap(rule => rule.cssRules ? flattenRules(rule.cssRules) : [rule]);
}

function stylesheetRules(css) {
  const dom = new JSDOM("<!doctype html><style></style>");
  const style = dom.window.document.querySelector("style");
  style.textContent = css;
  return flattenRules(dom.window.document.styleSheets[0].cssRules);
}

const rules = stylesheetRules(`${journal}\n${stylized}`);

function ruleFor(selectorPart) {
  return rules.find(rule => rule.selectorText?.includes(selectorPart));
}

function fixture() {
  const dom = new JSDOM(`<!doctype html><html><head><style>${journal}\n${stylized}</style></head>
    <body><div class="jn-canvas"><div class="jn-world">
      <div class="jn-card jn-card-plain selected" id="card"
           style="width:220px;min-height:190px">
        <div class="jn-lock-badge" hidden></div>
        <div class="jn-card-paper"><div class="jn-note-body">short</div></div>
        <div class="jn-card-stamps"></div>
        <b class="jn-card-resize"></b>
      </div>
    </div></div></body></html>`);
  const document = dom.window.document;
  const card = document.getElementById("card");
  return {
    dom,
    card,
    paper: card.querySelector(":scope > .jn-card-paper"),
    handle: card.querySelector(":scope > .jn-card-resize"),
    view: dom.window
  };
}

test("paper is the stretched direct child of the inline-sized card root", () => {
  const { card, paper, handle, view } = fixture();

  assert.ok(card && paper && handle, "the contract DOM exists");
  assert.equal(paper.parentElement, card, "paper is a direct child; no wrapper was added");
  assert.equal(handle.parentElement, card, "handle stays a direct child of the root");

  assert.equal(card.style.width, "220px", "root keeps the inline board width");
  assert.equal(card.style.minHeight, "190px", "root keeps the inline 190px paper floor");
  assert.equal(card.style.height, "", "root height stays automatic so content can grow");

  const cardStyle = view.getComputedStyle(card);
  assert.equal(cardStyle.display, "flex");
  assert.equal(cardStyle.flexDirection, "column");
  assert.equal(cardStyle.padding, "0px", "the root adds no layout padding around the paper");
  assert.equal(cardStyle.borderWidth, "0px", "the root has no layout border");

  const paperStyle = view.getComputedStyle(paper);
  assert.equal(paperStyle.flexGrow, "1", "paper fills the root's remaining main-axis space");
  assert.equal(paperStyle.flexShrink, "1");
  assert.equal(paperStyle.flexBasis, "auto");
  assert.equal(paperStyle.width, "100%", "paper fills the root's content width");
  assert.equal(paperStyle.boxSizing, "border-box");
  assert.equal(paperStyle.padding, "20px");
  assert.equal(paperStyle.maxHeight, "", "paper is not capped, so content grows vertically");
  assert.notEqual(paperStyle.overflow, "hidden", "short paper never clips the selection/editor");
});

test("selection is drawn on the paper with the normal small stroke offset", () => {
  const { paper, view } = fixture();
  const selected = ruleFor(".jn-card.selected .jn-card-paper");
  const focused = ruleFor(".jn-card:focus-visible .jn-card-paper");
  assert.ok(selected, "selected paper outline rule exists");
  assert.ok(focused, "focus-visible paper outline rule exists");
  for (const rule of [selected, focused]) {
    assert.match(rule.style.outline, /^2px solid /, "the paper carries a 2px selection stroke");
    assert.match(rule.style.cssText, /outline-offset:\s*3px/,
      "the normal small stroke offset is retained");
  }
  const paperStyle = view.getComputedStyle(paper);
  assert.match(paperStyle.outline, /^2px solid /);
  assert.equal(paperStyle.outlineOffset, "3px");
});

test("resize handle is anchored to the visible paper corner, not a larger root rect", () => {
  const { card, paper, handle, view } = fixture();
  const paperStyle = view.getComputedStyle(paper);
  const rootStyle = view.getComputedStyle(card);
  const handleStyle = view.getComputedStyle(handle);

  // The root's content box is the paper's containing box: no root padding/border, paper 100%.
  assert.equal(rootStyle.padding, "0px");
  assert.equal(rootStyle.borderWidth, "0px");
  assert.equal(paperStyle.width, "100%");
  assert.equal(paperStyle.flexGrow, "1");

  assert.equal(handleStyle.position, "absolute");
  assert.equal(handleStyle.right, "9px", "the existing small handle inset is preserved");
  assert.equal(handleStyle.bottom, "9px");
  assert.equal(handleStyle.width, "14px");
  assert.equal(handleStyle.height, "14px");
  assert.equal(handleStyle.display, "block", "selected cards show the handle");

  // The handle is a sibling of the paper under the same positioned root, so those 9px insets
  // are measured from the paper corner once the paper fills the root.
  assert.equal(handle.parentElement, card);
  assert.equal(paper.parentElement, card);
});
