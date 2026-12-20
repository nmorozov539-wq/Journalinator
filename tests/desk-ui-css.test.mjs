import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

const appearanceCss = readFileSync(new URL("../styles/appearance-panel.css", import.meta.url), "utf8");
const noteLayersCss = readFileSync(new URL("../styles/note-layers.css", import.meta.url), "utf8");

test("Standard grid is suppressed only for curated desk surfaces", async () => {
  const { applyVisualStyle } = await import("../scripts/app/visual-style.mjs");
  const dom = new JSDOM(`<!doctype html><body></body>`, { url: "http://localhost/" });
  const previous = globalThis.game;
  globalThis.game = {
    settings: { get: (_module, key) => key === "visualStyle" ? "standard" : true }
  };
  try {
    const { document } = dom.window;
    const root = document.createElement("main");
    root.className = "journalinator-root";
    root.innerHTML = `
      <div id="desk" class="jn-canvas" data-jn-visual-style="standard">
        <div class="jn-background"><canvas class="jn-desk-surface"></canvas></div>
      </div>
      <div id="legacy" class="jn-canvas" data-jn-visual-style="standard">
        <div class="jn-background"><div data-jn-bg-layer></div></div>
      </div>`;
    document.body.append(root);
    applyVisualStyle(root);
    assert.equal(document.querySelector("#desk").dataset.jnCanvasGrid, "false",
      "the curated desk never receives the legacy Standard grid overlay");
    assert.equal(document.querySelector("#legacy").dataset.jnCanvasGrid, "true",
      "the legacy background path keeps its grid preference");
    assert.match(appearanceCss,
      /\.jn-canvas\[data-jn-visual-style="standard"\]\[data-jn-canvas-grid="true"\]\s+\.jn-background:has\(> \.jn-desk-surface\)::after\s*\{[^}]*display:\s*none\s*!important/);
    assert.match(noteLayersCss,
      /\.jn-canvas\[data-jn-visual-style="standard"\]\[data-jn-canvas-grid="true"\] \.jn-background::after/);
  } finally {
    if (previous === undefined) delete globalThis.game;
    else globalThis.game = previous;
    dom.window.close();
  }
});
