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

test("selected-note controls are the right-edge column, not a card-anchored toolbar", () => {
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
    ["edit", "image", "stamp", "appearance", "more"]
  );

  const css = readFileSync(new URL("../styles/journal.css", import.meta.url), "utf8");
  const column = /\.jn-note-controls\s*\{([^}]*)\}/.exec(css);
  assert.ok(column, "the right-edge column rule exists");
  assert.match(column[1], /position:\s*absolute/);
  assert.match(column[1], /right:\s*13px/);
  assert.match(column[1], /flex-direction:\s*column/);
  assert.match(column[1], /width:\s*32px/);
  assert.doesNotMatch(column[1], /left:/, "the column is not anchored over the paper");
});

test("the informational selection notice is click-through above a lock badge", () => {
  const css = readFileSync(new URL("../styles/journal.css", import.meta.url), "utf8");
  const rule = /\.jn-selection-notice\s*\{([^}]*)\}/.exec(css);
  assert.ok(rule, "the selection notice rule exists");
  assert.match(rule[1], /pointer-events:\s*none/,
    "a badge beneath the notice still receives the Unlock click");
});
