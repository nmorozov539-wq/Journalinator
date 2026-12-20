/**
 * Focused lifecycle coverage for the desk Appearance panel and the reusable
 * CanvasAppearancePanel class that remains available to other features.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { JSDOM } from "jsdom";

const surfacesReady = existsSync(new URL("../scripts/appearance/desk-surfaces.mjs", import.meta.url))
  && existsSync(new URL("../scripts/app/canvas/desk-surface.mjs", import.meta.url));
const { AppearancePanel } = surfacesReady
  ? await import("../scripts/app/appearance-panel.mjs") : {};
const { CanvasAppearancePanel } = await import("../scripts/app/canvas-appearance-panel.mjs");
const { selectDeskSurface, setDeskVignette } = await import(
  "../scripts/app/journal-app/desk-preference.mjs");

const dom = new JSDOM("<!doctype html><body></body>", { url: "http://localhost/" });
const { document, Event, KeyboardEvent } = dom.window;
const skip = surfacesReady ? false : "18a desk surface modules are not present yet";

function installEnvironment() {
  const store = new Map();
  globalThis.localStorage = {
    getItem: key => store.has(key) ? store.get(key) : null,
    setItem: (key, value) => { store.set(key, String(value)); },
    removeItem: key => { store.delete(key); }
  };
  globalThis.game = {
    world: { id: "world-shared" },
    user: { id: "user-shared", isGM: true },
    settings: {
      get: () => "fantasy",
      set: async () => true
    }
  };
}

test("the reusable CanvasAppearancePanel class remains exported", () => {
  assert.equal(typeof CanvasAppearancePanel, "function");
});

test("local desk changes update a mounted panel and destroyed panels unsubscribe", { skip }, async () => {
  installEnvironment();
  const host = document.createElement("div");
  document.body.append(host);
  const panel = new AppearancePanel({ t: key => key });
  panel.mount(host);
  try {
    assert.equal(host.querySelector('[data-ap-desk-surface="night"]').getAttribute("aria-pressed"), "true");
    selectDeskSurface("azure");
    assert.equal(host.querySelector('[data-ap-desk-surface="azure"]').getAttribute("aria-pressed"), "true");
    assert.equal(host.querySelector("[data-ap-vignette-output]").textContent, "50%");
    setDeskVignette("azure", 35);
    assert.equal(host.querySelector("[data-ap-vignette]").value, "35");
    panel.destroy();
    assert.equal(host.querySelector(".jn-ap-menu"), null);
    selectDeskSurface("chalk");
    assert.equal(host.querySelector(".jn-ap-menu"), null, "destroyed panel stops updating");
  } finally {
    panel.destroy();
    host.remove();
  }
});

test("refresh restores preference subscription for a reused panel instance", { skip }, () => {
  installEnvironment();
  const host = document.createElement("div");
  document.body.append(host);
  const panel = new AppearancePanel({ t: key => key });
  panel.mount(host);
  try {
    panel.unsubscribeDesk?.();
    panel.unsubscribeDesk = null;
    panel.refresh();
    selectDeskSurface("linen");
    assert.equal(host.querySelector('[data-ap-desk-surface="linen"]').getAttribute("aria-pressed"), "true");
    assert.equal(host.querySelector("[data-ap-vignette-output]").textContent, "50%");
    setDeskVignette("linen", 30);
    assert.equal(host.querySelector("[data-ap-vignette]").value, "30");
  } finally {
    panel.destroy();
    host.remove();
  }
});

test("Escape requests close and legacy options are ignored without callbacks", { skip }, () => {
  installEnvironment();
  const host = document.createElement("div");
  document.body.append(host);
  let closes = 0;
  let previews = 0;
  const panel = new AppearancePanel({
    t: key => key,
    onRequestClose: () => { closes += 1; },
    onPreview: () => { previews += 1; },
    onPreviewBackground: () => { previews += 1; },
    onAfterSave: () => { previews += 1; },
    onCanvasAfterSave: () => { previews += 1; }
  });
  panel.mount(host);
  try {
    host.querySelector(".jn-ap-menu").dispatchEvent(new KeyboardEvent("keydown", {
      key: "Escape", bubbles: true, cancelable: true
    }));
    assert.equal(closes, 1);
    assert.equal(previews, 0, "the desk panel never fires legacy shared/background preview writes");
    const initial = host.querySelector('[data-ap-desk-surface="night"]');
    initial.focus();
    setDeskVignette("night", 25);
    const range = host.querySelector("[data-ap-vignette]");
    range.value = "40";
    range.dispatchEvent(new Event("input", { bubbles: true }));
    assert.equal(host.querySelector("[data-ap-vignette-output]").textContent, "40%");
  } finally {
    panel.destroy();
    host.remove();
  }
});
