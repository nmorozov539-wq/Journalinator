/**
 * Stage 2b / Dec 2026: the Link tool chevron and default-link-style flyout are hibernated.
 * The rail exposes one direct placement button; pen presets and legacy right-panel preset
 * helpers remain under the hood.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { manifestCss } from "./style-files.mjs";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter", "getSelection"
]) {
  if (dom.window[key]) globalThis[key] = dom.window[key];
}
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.sessionStorage = dom.window.sessionStorage;

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const gm = makeUser("PenMenuGM000000001", { isGM: true, name: "GM" });
const env = installFoundry({ user: gm, users: [gm] });
await makeContainers(env);
await game.settings.set("fvtt-journalinator", "allowPlayersEditMainDesk", true);
foundry.utils.cleanHTML = html => html;
foundry.applications = {
  api: {
    ApplicationV2: class {
      constructor() { this.element = null; }
      render() { return this; }
      close() { this.closed = true; return this; }
    },
    DialogV2: { confirm: async () => true, prompt: async () => null, wait: async () => null }
  },
  apps: { FilePicker: class { render() {} } }
};

const socket = await import("../scripts/socket.mjs");
const { startAppearanceRuntime, disposeAppearanceRuntime } = await import("../scripts/appearance/runtime.mjs");
socket.registerSocket();
const { default: JournalApp } = await import("../scripts/app/journal-app.mjs");
const { privateStore } = await import("../scripts/store/private-store.mjs");
const { getLinkPen, resetPenCache, setLinkPen } = await import("../scripts/pen-store.mjs");
const { normalizePenStyle, savePenPreset } = await import("../scripts/link-pen.mjs");
const { renderPresetList, bindPresetList } = await import("../scripts/app/pen-presets-ui.mjs");

async function mountApp() {
  const app = new JournalApp();
  const host = document.createElement("div");
  document.body.append(host);
  app.element = host;
  app._onFirstRender();
  const redraw = async () => {
    app._replaceHTML(await app._renderHTML(await app._prepareContext()), host);
    app._onRender();
  };
  app.render = redraw;
  await redraw();
  return { app, host, redraw };
}

async function waitFor(check, timeout = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (check()) return true;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return false;
}

const personalStyle = () => normalizePenStyle({
  material: "double",
  thickness: 3.4,
  slack: 0.16,
  pattern: "interrupted",
  ends: "loose",
  color: "",
  secondaryColor: ""
});

const pressRight = (canvas) => {
  for (const type of ["pointerdown", "pointerup"]) {
    canvas.root.dispatchEvent(new MouseEvent(type, {
      bubbles: true, cancelable: true, button: 2, clientX: 600, clientY: 400
    }));
  }
};

test.afterEach(async () => {
  disposeAppearanceRuntime();
  resetPenCache();
  await game.settings.set("fvtt-journalinator", "linkPen", null);
  document.body.replaceChildren();
});

test("the Link button is one direct placement control with no chevron or style flyout", async () => {
  await startAppearanceRuntime();
  setLinkPen(savePenPreset(getLinkPen(), "Blue voyage", personalStyle()));
  const { app, host } = await mountApp();
  try {
    assert.equal(host.querySelector(".jn-link-split"), null,
      "the Link tool is no longer a split control");
    assert.equal(host.querySelector(".journalinator-pen-menu"), null,
      "the Link tool chevron menu is retired");
    assert.equal(host.querySelector(".journalinator-private-pen-menu"), null);
    assert.equal(host.querySelector(".jn-pen-panel"), null);
    assert.equal(host.querySelector(".jn-pen-body"), null);
    assert.equal(host.querySelector("[data-pen-personal]"), null,
      "stored pen presets have no visible picker");

    const linkMain = host.querySelector(".journalinator-link");
    assert.ok(linkMain, "the Link tool is one direct button");
    assert.equal(linkMain.getAttribute("data-tool"), "link");
    assert.equal(linkMain.classList.contains("jn-toolbar-icon"), true);
    assert.equal(linkMain.getAttribute("aria-pressed"), "false");

    linkMain.click();
    const canvas = app._sharedCanvas();
    assert.ok(canvas.linkPlacement, "the Link button arms the tool");
    assert.equal(linkMain.classList.contains("on"), true, "the armed Link button shows selected");
    assert.equal(linkMain.getAttribute("aria-pressed"), "true");

    pressRight(canvas);
    assert.equal(canvas.linkPlacement, null, "right click disarms the Link tool");
    assert.equal(linkMain.classList.contains("on"), false, "right click clears the rail selected state");
    assert.equal(linkMain.getAttribute("aria-pressed"), "false");

    linkMain.click();
    assert.ok(canvas.linkPlacement, "the Link button arms the tool again");
    linkMain.click();
    assert.equal(canvas.linkPlacement, null, "clicking it again exits the tool");
    assert.equal(host.querySelector(".jn-pen-panel"), null);
  } finally {
    app._onClose();
  }
});

test("the private Link tool is one direct button with no flyout", async () => {
  await startAppearanceRuntime();
  await privateStore.createFor(gm);
  const { app, host } = await mountApp();
  try {
    host.querySelector('.jn-view-option[data-view="private"]').click();
    assert.equal(await waitFor(() => host.querySelector(".journalinator-private-link")), true);
    assert.equal(host.querySelector(".jn-link-split"), null);
    assert.equal(host.querySelector(".journalinator-private-pen-menu"), null);
    assert.equal(host.querySelector(".jn-pen-panel"), null);

    const privateMain = host.querySelector(".journalinator-private-link");
    assert.equal(privateMain.getAttribute("data-tool"), "link");
    privateMain.click();
    const privateCanvas = app._privateWorkspace().canvas;
    assert.ok(privateCanvas.linkPlacement, "private Link button arms the tool");
    assert.equal(privateMain.classList.contains("on"), true);

    pressRight(privateCanvas);
    assert.equal(privateCanvas.linkPlacement, null, "right click disarms the private Link tool");
    assert.equal(privateMain.classList.contains("on"), false, "private rail selection clears on right click");

    privateMain.click();
    assert.ok(privateCanvas.linkPlacement);
    privateMain.click();
    assert.equal(privateCanvas.linkPlacement, null);
  } finally {
    app._onClose();
  }
});

test("the dormant Link pen flyout styles stay bounded and scrollable", () => {
  const css = manifestCss;
  assert.match(css, /\.jn-pen-panel\s*\{[^}]*max-height:\s*min\(70vh,\s*560px\)/s);
  assert.match(css, /\.jn-pen-panel\s*\{[^}]*overflow:\s*hidden/s);
  assert.match(css, /\.jn-pen-body\s*\{[^}]*overflow:\s*hidden/s);
  assert.match(css, /\.jn-link-pen-preview\s*\{[^}]*min-height:\s*64px/s);
});

test("the legacy right-panel preset list has no in-list form and keeps a disabled Save as preset", () => {
  const host = document.createElement("div");
  const pen = { current: normalizePenStyle({}), presets: [{ id: "mine", name: "Mine", style: personalStyle() }] };
  host.innerHTML = renderPresetList({
    pen,
    current: pen.current,
    builtInLabel: id => id,
    t: key => key,
    esc: value => value,
    saveReason: "Select one link"
  });
  bindPresetList(host, { apply() {}, rename() {}, remove() {} });
  assert.equal(host.querySelector(".jn-ft-preset-name"), null, "no in-list name form");
  assert.equal(host.querySelector(".jn-ft-preset-delete"), null, "no bare delete cross");
  assert.equal(host.querySelector(".jn-ft-preset-new"), null, "no New button inside the list");
  const save = host.querySelector(".jn-ft-preset-save");
  assert.ok(save);
  assert.equal(save.disabled, true, "legacy pen panel cannot save a link preset");
  assert.match(host.textContent, /JN\.Link\.SaveAsPreset/);
  assert.match(host.textContent, /Select one link/);
  const row = host.querySelector(".jn-link-preset-row");
  assert.ok(row.querySelector(".jn-link-preset-more"));
  assert.ok(row.querySelector(".jn-link-preset-actions").hidden);
  assert.ok(row.querySelector(".jn-link-preset-rename"));
  assert.ok(row.querySelector(".jn-link-preset-delete"));
});

test("built-in preset identity still requires continuous pattern and standard ends", () => {
  const custom = normalizePenStyle({
    material: "linen", thickness: 7, slack: 0.09,
    pattern: "interrupted", ends: "standard", color: "link2", secondaryColor: "link3"
  });
  const standard = normalizePenStyle({
    material: "linen", thickness: 7, slack: 0.09,
    pattern: "continuous", ends: "standard", color: "link2", secondaryColor: "link3"
  });
  assert.notEqual(custom.pattern, "continuous");
  assert.equal(standard.pattern, "continuous");
  assert.equal(standard.ends, "standard");
  const saved = savePenPreset({ current: standard, presets: [] }, "Exact standard", standard);
  assert.equal(saved.presets.length, 1, "link pen preset APIs remain available under the hood");
  const stored = setLinkPen(saved);
  assert.equal(stored.presets[0].name, "Exact standard");
});
