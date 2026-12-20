/**
 * Focused coverage for the curated desk Appearance panel and the compatibility
 * interface helpers still exported from appearance-panel.mjs.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { JSDOM } from "jsdom";

const surfacesReady = existsSync(new URL("../scripts/appearance/desk-surfaces.mjs", import.meta.url))
  && existsSync(new URL("../scripts/app/canvas/desk-surface.mjs", import.meta.url));
const { AppearancePanel } = surfacesReady
  ? await import("../scripts/app/appearance-panel.mjs") : {};

const dom = new JSDOM("<!doctype html><body></body>", { url: "http://localhost/" });
const { document, MouseEvent, Event, KeyboardEvent } = dom.window;
const skip = surfacesReady ? false : "18a desk surface modules are not present yet";

const STRINGS = {
  "JN.Appearance.Title": "Appearance",
  "JN.Appearance.Theme": "Theme",
  "JN.VisualStyle.Fantasy": "Fantasy",
  "JN.VisualStyle.Standard": "Standard",
  "JN.Appearance.DeskIntro": "Choose the surface under your boards.",
  "JN.Appearance.DarkSurfaces": "Dark surfaces",
  "JN.Appearance.LightSurfaces": "Light surfaces",
  "JN.Appearance.Lighting": "Lighting",
  "JN.Appearance.Vignette": "Vignette",
  "JN.Appearance.VignetteHint": "Darkens the outer edge of the desk.",
  "JN.Appearance.Desk.Night": "Night",
  "JN.Appearance.Desk.Graphite": "Graphite",
  "JN.Appearance.Desk.Ink": "Ink",
  "JN.Appearance.Desk.Ember": "Ember",
  "JN.Appearance.Desk.Wood": "Wood",
  "JN.Appearance.Desk.Chalk": "Chalk",
  "JN.Appearance.Desk.Museum": "Museum",
  "JN.Appearance.Desk.Linen": "Linen",
  "JN.Appearance.Desk.Kraft": "Kraft",
  "JN.Appearance.Desk.Azure": "Azure"
};

function translate(key) {
  return STRINGS[key] ?? key;
}

function installEnvironment({ worldId = "world-a", userId = "user-a" } = {}) {
  const store = new Map();
  globalThis.localStorage = {
    getItem: key => store.has(key) ? store.get(key) : null,
    setItem: (key, value) => { store.set(key, String(value)); },
    removeItem: key => { store.delete(key); },
    dump: () => Object.fromEntries(store)
  };
  const settings = new Map([["fvtt-journalinator.visualStyle", "fantasy"]]);
  const writes = [];
  globalThis.game = {
    world: { id: worldId },
    user: { id: userId, isGM: true },
    settings: {
      get: (moduleId, key) => settings.get(`${moduleId}.${key}`) ?? null,
      set: async (moduleId, key, value) => {
        writes.push([key, value]);
        settings.set(`${moduleId}.${key}`, value);
        return value;
      }
    }
  };
  return { store, settings, writes };
}

function mountPanel() {
  const host = document.createElement("div");
  document.body.append(host);
  const closes = [];
  const panel = new AppearancePanel({
    user: game.user,
    t: translate,
    escape: value => String(value).replace(/[&<>"']/g, ch => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;"
    })[ch]),
    onRequestClose: () => closes.push(true)
  });
  panel.mount(host);
  return { panel, host, closes };
}

test("panel shows two curated rows of five named swatches, Night active, and the Vignette slider", { skip }, () => {
  installEnvironment();
  const { panel, host } = mountPanel();
  try {
    const menu = host.querySelector(".jn-ap-menu.jn-ap-panel");
    assert.ok(menu);
    const rows = [...menu.querySelectorAll(".jn-ap-swatch-grid")];
    assert.equal(rows.length, 2);
    assert.equal(rows[0].querySelectorAll("[data-ap-desk-surface]").length, 5);
    assert.equal(rows[1].querySelectorAll("[data-ap-desk-surface]").length, 5);
    assert.deepEqual([...menu.querySelectorAll("[data-ap-desk-surface]")]
      .map(button => button.dataset.apDeskSurface), [
      "night", "graphite", "ink", "ember", "wood",
      "chalk", "museum", "linen", "kraft", "azure"
    ]);
    assert.deepEqual([...menu.querySelectorAll(".jn-ap-swatch-name")].map(node => node.textContent), [
      "Night", "Graphite", "Ink", "Ember", "Wood", "Chalk", "Museum", "Linen", "Kraft", "Azure"
    ]);
    assert.equal(menu.querySelector('[data-ap-desk-surface="night"]').getAttribute("aria-pressed"), "true");
    assert.equal(menu.querySelectorAll("canvas[data-ap-desk-swatch]").length, 10);
    const range = menu.querySelector("[data-ap-vignette]");
    assert.equal(range.min, "0");
    assert.equal(range.max, "100");
    assert.equal(range.value, "0");
    assert.equal(menu.querySelector("[data-ap-vignette-output]").textContent, "0%");
    for (const retired of [
      "[data-ap-preset]", "[data-ap-tab]", ".jn-ap-follow", ".jn-ap-utilities",
      ".jn-ap-tabs", "[data-ap-canvas-preset]", '[data-ap-action="scene"]',
      "[data-ap-swatch-role]", ".jn-ap-footer", "[data-ap-theme]", ".jn-ap-theme",
      "select", ".jn-ap-error"
    ]) {
      assert.equal(menu.querySelector(retired), null, `${retired} is retired`);
    }
    assert.ok(menu.querySelector("button:focus-visible, button"));
  } finally {
    panel.destroy();
    host.remove();
  }
});

test("selecting swatches persists locally, keeps the active ring and preserves focus", { skip }, () => {
  const env = installEnvironment();
  const { panel, host } = mountPanel();
  try {
    const kraft = host.querySelector('[data-ap-desk-surface="kraft"]');
    kraft.focus();
    kraft.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    const next = host.querySelector('[data-ap-desk-surface="kraft"]');
    assert.equal(next.getAttribute("aria-pressed"), "true");
    assert.equal(host.querySelector('[data-ap-desk-surface="night"]').getAttribute("aria-pressed"), "false");
    assert.equal(document.activeElement, next);
    assert.equal(env.writes.length, 0, "desk selection writes no Foundry settings");
    const [record] = [...env.store.values()].map(value => JSON.parse(value));
    assert.equal(record.surface, "kraft");
  } finally {
    panel.destroy();
    host.remove();
  }
});

test("Vignette shows live percentage and stores per-preset values", { skip }, () => {
  const { panel, host } = mountPanel();
  try {
    const click = id => host.querySelector(`[data-ap-desk-surface="${id}"]`)
      .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    click("kraft");
    assert.equal(host.querySelector("[data-ap-vignette]").value, "50");
    assert.equal(host.querySelector("[data-ap-vignette-output]").textContent, "50%");
    const range = host.querySelector("[data-ap-vignette]");
    range.focus();
    range.value = "73";
    range.dispatchEvent(new Event("input", { bubbles: true }));
    assert.equal(host.querySelector("[data-ap-vignette]"), range, "slider input updates in place");
    assert.equal(host.querySelector("[data-ap-vignette-output]").textContent, "73%");
    assert.equal(range.style.getPropertyValue("--jn-ap-pct"), "73%");
    click("night");
    assert.equal(host.querySelector("[data-ap-vignette-output]").textContent, "0%");
    click("kraft");
    assert.equal(host.querySelector("[data-ap-vignette]").value, "73");
    for (const id of ["linen", "azure"]) {
      click(id);
      assert.equal(host.querySelector("[data-ap-vignette-output]").textContent, "50%");
    }
  } finally {
    panel.destroy();
    host.remove();
  }
});

test("Escape requests close and the panel never writes Foundry settings", { skip }, async () => {
  const env = installEnvironment();
  const { panel, host, closes } = mountPanel();
  try {
    host.querySelector('[data-ap-desk-surface="azure"]').click();
    assert.deepEqual(env.writes, []);
    assert.equal(game.settings.get("fvtt-journalinator", "visualStyle"), "fantasy");
    host.querySelector(".jn-ap-menu").dispatchEvent(new KeyboardEvent("keydown", {
      key: "Escape", bubbles: true, cancelable: true
    }));
    assert.equal(closes.length, 1);
  } finally {
    panel.destroy();
    host.remove();
  }
});
