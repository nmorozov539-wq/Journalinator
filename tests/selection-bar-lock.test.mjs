import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
for (const key of ["document", "window", "Node", "HTMLElement", "Event"]) {
  globalThis[key] = dom.window[key];
}

const { createSelectionBar } = await import("../scripts/app/selection-bar.mjs");
const t = key => key;

test("selected-note controls are the right-edge direct column, not a card-anchored toolbar", () => {
  const root = document.createElement("div");
  const card = document.createElement("div");
  card.className = "jn-card";
  card.dataset.id = "note-1";
  root.appendChild(card);
  document.body.appendChild(root);

  const bar = createSelectionBar({ t });
  root.appendChild(bar.element);
  bar.update({
    notes: [{ _id: "note-1", system: { layout: "plain" } }],
    lockedIds: ["note-1"],
    cards: {}
  });
  bar.position(card, root);

  assert.equal(bar.element.className, "jn-note-controls");
  assert.equal(bar.element.getAttribute("aria-orientation"), "vertical");
  assert.equal(bar.element.style.top, "", "CSS anchors the column to the canvas edge");
  assert.equal(bar.element.style.left, "", "the column is never positioned over a card");
  assert.deepEqual(
    [...bar.element.querySelectorAll(
      ":scope > .jn-note-control, :scope > .jn-note-control-wrap > .jn-note-control"
    )].map(button => button.dataset.action),
    ["auto", "material", "text", "effects", "image", "stamp", "history", "delete", "preset"]
  );
  assert.equal(bar.element.querySelector('[data-action="edit"]'), null);
  assert.equal(bar.element.querySelector('[data-action="appearance"]'), null);
  assert.equal(bar.element.querySelector('[data-action="more"]'), null);

  const css = readFileSync(new URL("../styles/journal.css", import.meta.url), "utf8");
  const column = /\.jn-note-controls\s*\{([^}]*)\}/.exec(css);
  assert.ok(column, "the right-edge column rule exists");
  assert.match(column[1], /position:\s*absolute/);
  assert.match(column[1], /right:\s*13px/);
  assert.match(column[1], /flex-direction:\s*column/);
  assert.match(column[1], /width:\s*32px/);
  assert.doesNotMatch(column[1], /left:/, "the column is not anchored over the paper");

  const control = /\.jn-note-control\s*\{([^}]*)\}/.exec(css);
  assert.ok(control);
  assert.match(control[1], /height:\s*32px/, "toolbar controls meet the 32px pointer target");
  assert.match(control[1], /min-width:\s*32px/);
  assert.match(css, /\.jn-note-control:focus-visible\s*\{[^}]*outline:/s,
    "toolbar focus has its own visible ring");
  assert.match(css, /\.jn-note-control\.is-selected\s*\{[^}]*border-color:/s,
    "active Auto state uses a border/fill, not colour alone");
  const popover = /\.jn-note-popover\s*\{([^}]*)\}/.exec(css);
  assert.ok(popover);
  assert.match(popover[1], /max-height:/);
  assert.match(popover[1], /overflow:\s*hidden/, "only the content list scrolls");
  assert.match(css, /\.jn-note-popover\[data-side="right"\]/,
    "popovers flip to the right of the column when viewport space requires it");
});

test("the informational selection notice is click-through above a lock badge", () => {
  const css = readFileSync(new URL("../styles/journal.css", import.meta.url), "utf8");
  const rule = /\.jn-selection-notice\s*\{([^}]*)\}/.exec(css);
  assert.ok(rule, "the selection notice rule exists");
  assert.match(rule[1], /pointer-events:\s*none/,
    "a badge beneath the notice still receives the Unlock click");
});
