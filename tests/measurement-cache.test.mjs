import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
globalThis.document = dom.window.document;
globalThis.window = dom.window;

const { createDomMeasure } = await import("../scripts/sizing/measure.mjs");

const SKIN = { paper: "cream", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
const STYLE = { size: 16, weight: 400, lineHeight: 1.5 };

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
