/**
 * Stage 2b: the toolbar Link style picker is selection-only and paints each row
 * through the canonical renderLink adapter. The right-panel preset list keeps its
 * existing markup/binder.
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
const { getLinkPen, onLinkPenChange, resetPenCache, setLinkPen } = await import("../scripts/pen-store.mjs");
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

function openPenMenu(host, selector = ".journalinator-pen-menu") {
  const details = host.querySelector(selector);
  details.open = true;
  return details;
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

test.afterEach(async () => {
  disposeAppearanceRuntime();
  resetPenCache();
  await game.settings.set("fvtt-journalinator", "linkPen", null);
  document.body.replaceChildren();
});

test("the Link pen flyout renders one canonical preview, built-ins and Mine chips", async () => {
  const api = await startAppearanceRuntime();
  setLinkPen(savePenPreset(getLinkPen(), "Blue voyage", personalStyle()));
  const { app, host } = await mountApp();
  try {
    const details = openPenMenu(host);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(details.querySelector(".jn-link-pen-preview svg g[data-jn-appearance-link]"),
      "the large preview paints through the real thread renderer");
    const builtins = [...details.querySelectorAll(".jn-pen-builtin")];
    assert.deepEqual(builtins.map(row => row.textContent.trim()),
      ["Fine", "Standard", "Double", "Heavy"]);
    assert.equal(builtins.find(row => row.dataset.penBuiltin === "standard")?.getAttribute("aria-pressed"), "true");
    assert.equal(builtins.find(row => row.dataset.penBuiltin === "fine")?.getAttribute("aria-pressed"), "false");

    const personal = details.querySelector('[data-pen-personal="' + getLinkPen().presets[0].id + '"]');
    assert.ok(personal, "personal presets are slim Mine chips");
    assert.match(personal.textContent, /Blue voyage/);
    assert.ok(details.querySelector(".jn-link-pen-preview-label"));
    assert.equal(details.querySelector(".jn-link-style-list"), null);
    assert.equal(details.querySelector(".jn-pen-colors"), null,
      "thread colour swatches are retired from the Link pen");
    assert.equal(details.querySelector("[data-pen-color], [data-pen-accent]"), null);
    assert.equal(details.querySelector("[data-pen-action]"), null,
      "the chevron flyout is presets-only with no save, rename, delete or fine-tune controls");
    assert.equal(details.querySelector(".jn-pen-fine, .jn-pen-range, .jn-pen-segment"), null);
    const linkMain = host.querySelector(".journalinator-link");
    assert.ok(linkMain, "the Link button has a split main button");
    linkMain.click();
    assert.ok(app._sharedCanvas().linkPlacement, "the Link main button arms the tool");
    assert.equal(linkMain.classList.contains("on"), true, "the armed Link button shows selected");
    assert.equal(linkMain.getAttribute("aria-pressed"), "true");
    const canvas = app._sharedCanvas();
    for (const type of ["pointerdown", "pointerup"]) {
      canvas.root.dispatchEvent(new MouseEvent(type, {
        bubbles: true, cancelable: true, button: 2, clientX: 600, clientY: 400
      }));
    }
    assert.equal(canvas.linkPlacement, null, "right click disarms the Link tool");
    assert.equal(linkMain.classList.contains("on"), false, "right click clears the rail selected state");
    assert.equal(linkMain.getAttribute("aria-pressed"), "false");
    linkMain.click();
    assert.ok(canvas.linkPlacement, "the Link main button arms the tool again");
    linkMain.click();
    assert.equal(canvas.linkPlacement, null, "clicking it again exits the tool");

    personal.focus();
    assert.match(details.querySelector(".jn-link-pen-preview-label").textContent, /Blue voyage/);
    const activePreview = details.querySelector(".jn-link-pen-preview svg").innerHTML;
    assert.match(activePreview, /journalinator:link-double|--jn-ap-link-primary/);
    personal.blur();
    assert.match(details.querySelector(".jn-link-pen-preview-label").textContent, /Standard/,
      "focus preview is temporary and restores the active style");

    assert.equal(details.querySelector(".jn-ft-preset-name, .jn-ft-note"), null);
    app._onClose();
  } finally {
    disposeAppearanceRuntime();
  }
});

test("selecting a built-in resets structure, keeps colour slots and persists once", async () => {
  const api = await startAppearanceRuntime();
  setLinkPen({ ...getLinkPen(), current: {
    ...getLinkPen().current, color: "link3", secondaryColor: "link2", pattern: "alternating", ends: "loose"
  } });
  const changes = [];
  const off = onLinkPenChange(pen => changes.push(pen));
  const { app, host } = await mountApp();
  try {
    const details = openPenMenu(host);
    await new Promise(resolve => setTimeout(resolve, 20));
    const heavy = details.querySelector('[data-pen-builtin="heavy"]');
    heavy.click();

    assert.equal(await waitFor(() => getLinkPen().current.thickness === 4), true);
    assert.equal(getLinkPen().current.material, "double");
    assert.equal(getLinkPen().current.pattern, "continuous");
    assert.equal(getLinkPen().current.ends, "standard");
    assert.equal(getLinkPen().current.color, "link3", "built-ins preserve the primary colour slot");
    assert.equal(getLinkPen().current.secondaryColor, "link2", "built-ins preserve the accent slot");
    assert.equal(changes.length, 1, "one setLinkPen call drives the existing default persistence");
    assert.equal(await waitFor(() => {
      const stored = api.settings.read({ kind: "viewer", userId: gm.id })?.stored?.placement?.link;
      return stored?.thickness === 4 && stored?.materialId === "journalinator:link-double";
    }), true, "the existing onLinkPenChange path persists the canonical placement once");

    const current = openPenMenu(host);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(current.querySelector('[data-pen-builtin="heavy"]').getAttribute("aria-pressed"), "true");
    assert.equal(current.querySelector('[data-pen-builtin="standard"]').getAttribute("aria-pressed"), "false");

    const summary = current.querySelector("summary");
    summary.tabIndex = -1;
    current.querySelector('[data-pen-builtin="heavy"]').focus();
    current.querySelector('[data-pen-builtin="heavy"]').dispatchEvent(new KeyboardEvent("keydown", {
      key: "Escape", bubbles: true, cancelable: true
    }));
    assert.equal(current.open, false, "Escape closes the picker");
    assert.equal(document.activeElement, summary, "Escape restores focus to the toolbar trigger");
  } finally {
    off();
    app._onClose();
    disposeAppearanceRuntime();
  }
});

test("the private picker uses the same Link pen component and applies to the shared pen", async () => {
  await startAppearanceRuntime();
  await privateStore.createFor(gm);
  const { app, host } = await mountApp();
  try {
    host.querySelector('.jn-view-option[data-view="private"]').click();
    assert.equal(await waitFor(() => host.querySelector(".journalinator-private-pen-menu")), true);
    const details = openPenMenu(host, ".journalinator-private-pen-menu");
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(details.querySelector(".jn-link-pen-preview svg g[data-jn-appearance-link]"));
    assert.equal(details.querySelectorAll(".jn-pen-builtin").length, 4);
    const privateMain = host.querySelector(".journalinator-private-link");
    assert.ok(privateMain, "the private Link button has a split main button");
    privateMain.click();
    const privateCanvas = app._privateWorkspace().canvas;
    assert.ok(privateCanvas.linkPlacement, "private Link main button arms the tool");
    assert.equal(privateMain.classList.contains("on"), true);
    for (const type of ["pointerdown", "pointerup"]) {
      privateCanvas.root.dispatchEvent(new MouseEvent(type, {
        bubbles: true, cancelable: true, button: 2, clientX: 600, clientY: 400
      }));
    }
    assert.equal(privateCanvas.linkPlacement, null, "right click disarms the private Link tool");
    assert.equal(privateMain.classList.contains("on"), false, "private rail selection clears on right click");
    privateMain.click();
    assert.ok(privateCanvas.linkPlacement);
    privateMain.click();
    assert.equal(privateCanvas.linkPlacement, null);

    details.querySelector('[data-pen-builtin="fine"]').click();
    assert.equal(await waitFor(() => getLinkPen().current.thickness === 1.3), true);
  } finally {
    app._onClose();
    disposeAppearanceRuntime();
  }
});

test("the Link pen flyout stays bounded and scrolls its own content", () => {
  const css = manifestCss;
  assert.match(css, /\.jn-pen-panel\s*\{[^}]*max-height:\s*min\(70vh,\s*560px\)/s);
  assert.match(css, /\.jn-pen-panel\s*\{[^}]*overflow:\s*hidden/s);
  assert.match(css, /\.jn-pen-body\s*\{[^}]*overflow:\s*hidden/s);
  assert.match(css, /\.jn-link-pen-preview\s*\{[^}]*min-height:\s*64px/s);
});

test("the right-panel preset list has no in-list form and keeps a disabled Save as preset", () => {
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

test("built-in identity ignores colours but requires continuous pattern and standard ends", async () => {
  await startAppearanceRuntime();
  setLinkPen({
    ...getLinkPen(),
    current: normalizePenStyle({
      material: "linen", thickness: 7, slack: 0.09,
      pattern: "interrupted", ends: "standard", color: "link2", secondaryColor: "link3"
    })
  });
  const { app, host } = await mountApp();
  try {
    const details = openPenMenu(host);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(details.querySelector(".jn-pen-style-state").textContent, "Custom");
    assert.equal([...details.querySelectorAll(".jn-pen-builtin")]
      .some(button => button.getAttribute("aria-pressed") === "true"), false,
      "a changed pattern is not the Standard built-in");

    setLinkPen({
      ...getLinkPen(),
      current: normalizePenStyle({
        material: "linen", thickness: 7, slack: 0.09,
        pattern: "continuous", ends: "standard", color: "link2", secondaryColor: "link3"
      })
    });
    details.dispatchEvent(new Event("toggle"));
    assert.equal(details.querySelector('[data-pen-builtin="standard"]').getAttribute("aria-pressed"), "true",
      "colours are theme slots and do not affect built-in identity");
  } finally {
    app._onClose();
    disposeAppearanceRuntime();
  }
});

test("a personal preset wins over an identical built-in structure", async () => {
  await startAppearanceRuntime();
  const style = normalizePenStyle({
    material: "linen", thickness: 3, slack: 0.09,
    pattern: "continuous", ends: "standard", color: "link1", secondaryColor: "link2"
  });
  setLinkPen(savePenPreset({ ...getLinkPen(), current: style }, "Exact standard", style));
  const { app, host } = await mountApp();
  try {
    const details = openPenMenu(host);
    await new Promise(resolve => setTimeout(resolve, 20));
    const personal = details.querySelector("[data-pen-personal]");
    assert.equal(personal.getAttribute("aria-pressed"), "true",
      "the personal preset is preferred over a matching built-in");
    assert.equal(details.querySelector('[data-pen-builtin="standard"]').getAttribute("aria-pressed"), "false");
  } finally {
    app._onClose();
    disposeAppearanceRuntime();
  }
});
