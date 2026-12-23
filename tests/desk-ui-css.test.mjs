import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { manifestCss } from "./style-files.mjs";

const appearanceCss = readFileSync(new URL("../styles/appearance-panel.css", import.meta.url), "utf8");
const noteLayersCss = readFileSync(new URL("../styles/note-layers.css", import.meta.url), "utf8");
const coreCss = readFileSync(new URL("../styles/journal/core.css", import.meta.url), "utf8");
const toolrailCss = readFileSync(new URL("../styles/toolrail.css", import.meta.url), "utf8");

test("the desk switch clips extra-long desk names instead of breaking its rail or menu", () => {
  const option = /\.jn-view-option\s*\{([^}]*)\}/.exec(coreCss);
  assert.ok(option);
  assert.match(option[1], /min-width:\s*0/);
  assert.match(option[1], /overflow:\s*hidden/);
  assert.match(option[1], /text-overflow:\s*ellipsis/);
  assert.match(option[1], /white-space:\s*nowrap/);
  const label = /\.journalinator-toolrail \.jn-view-switch \.jn-view-label\s*\{([^}]*)\}/.exec(toolrailCss);
  assert.ok(label);
  assert.match(label[1], /max-width:/);
  assert.match(label[1], /overflow:\s*hidden/);
  assert.match(label[1], /text-overflow:\s*ellipsis/);
  assert.match(label[1], /white-space:\s*nowrap/);
});

test("the Private Desks dialog root owns themed text and surface colours", () => {
  const css = manifestCss;
  const blocks = [...css.matchAll(/\.jn-pa-root\s*\{([^}]*)\}/g)].map(match => match[1]);
  assert.ok(blocks.length > 0, "the private admin root rule exists");
  assert.ok(blocks.some(block => /color:\s*var\(--jn-text/.test(block)
    && /background:\s*var\(--jn-panel/.test(block)),
  "the dialog root must paint its own themed text and background instead of inheriting native window colours");
});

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
