import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
globalThis.document = dom.window.document;
globalThis.window = dom.window;

const { createDomMeasure } = await import("../scripts/sizing/measure.mjs");

const SKIN = { paper: "cream", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
const STYLE = { size: 16, weight: 400, lineHeight: 1.5 };

test("owner media invalidation drops only that note's cached height", () => {
  let height = 100;
  const original = dom.window.Element.prototype.getBoundingClientRect;
  dom.window.Element.prototype.getBoundingClientRect = function patched() {
    return { width: 300, height, top: 0, left: 0, right: 300, bottom: height, x: 0, y: 0 };
  };
  const measure = createDomMeasure({ document: dom.window.document });
  try {
    const html = "<p>Image note</p>";
    assert.equal(measure.heightAtWidth({ html, width: 300, layout: "plain", skin: SKIN,
      ownerId: "NoteA" }), 100);
    assert.equal(measure.heightAtWidth({ html, width: 300, layout: "plain", skin: SKIN,
      ownerId: "NoteB" }), 100);
    height = 240;
    assert.equal(measure.heightAtWidth({ html, width: 300, layout: "plain", skin: SKIN,
      ownerId: "NoteA" }), 100, "the cached owner height is still used before invalidation");
    assert.equal(measure.invalidateOwner("NoteA"), true);
    assert.equal(measure.heightAtWidth({ html, width: 300, layout: "plain", skin: SKIN,
      ownerId: "NoteA" }), 240, "owner media invalidation forces a fresh height");
    assert.equal(measure.heightAtWidth({ html, width: 300, layout: "plain", skin: SKIN,
      ownerId: "NoteB" }), 100, "an unrelated note keeps its cached height");
  } finally {
    measure.dispose();
    dom.window.Element.prototype.getBoundingClientRect = original;
  }
});

test("DOM text measurement caches identical metrics and invalidates on typography/width changes", () => {
  let rectCalls = 0;
  const original = dom.window.Element.prototype.getBoundingClientRect;
  dom.window.Element.prototype.getBoundingClientRect = function patched() {
    rectCalls += 1;
    return original.call(this);
  };
  const measure = createDomMeasure({ document: dom.window.document });
  try {
    const first = measure.textWidth("A clearly cacheable run", STYLE, { skin: SKIN, layout: "plain" });
    const afterFirst = rectCalls;
    const second = measure.textWidth("A clearly cacheable run", STYLE, { skin: SKIN, layout: "plain" });
    assert.equal(second, first);
    assert.equal(rectCalls, afterFirst, "an identical run reuses its measured width");
    const larger = measure.textWidth("A clearly cacheable run", { ...STYLE, size: 26 },
      { skin: SKIN, layout: "plain" });
    assert.notEqual(larger, first);
    assert.equal(rectCalls > afterFirst, true, "changed typography measures again");

    const html = "<p>Stable <strong>content</strong></p>";
    const heightOne = measure.heightAtWidth({ html, width: 300, layout: "plain", skin: SKIN });
    const afterHeight = rectCalls;
    const heightTwo = measure.heightAtWidth({ html, width: 300, layout: "plain", skin: SKIN });
    assert.equal(heightTwo, heightOne);
    assert.equal(rectCalls, afterHeight, "identical content at the same width reuses its height");
    measure.heightAtWidth({ html, width: 380, layout: "plain", skin: SKIN });
    assert.equal(rectCalls > afterHeight, true, "a changed width measures again");
  } finally {
    measure.dispose();
    dom.window.Element.prototype.getBoundingClientRect = original;
  }
});

test("evicting a measurement removes its owner index entry", () => {
  const measure = createDomMeasure({ document: dom.window.document });
  try {
    for (let i = 0; i < 205; i++) {
      measure.heightAtWidth({ html: "<p>Body</p>", width: 300, layout: "plain",
        skin: SKIN, ownerId: `note-${i}` });
    }
    assert.equal(measure.invalidateOwner("note-0"), false);
    assert.equal(measure.invalidateOwner("note-204"), true);
  } finally {
    measure.dispose();
  }
});
