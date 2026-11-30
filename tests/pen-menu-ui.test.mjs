/**
 * Stage 2b: the toolbar Link style picker is selection-only and paints each row
 * through the canonical renderLink adapter. The right-panel preset list keeps its
 * existing markup/binder.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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

test("toolbar Link style rows render canonical SVG previews and contain no editor controls", async () => {
  const api = await startAppearanceRuntime();
  setLinkPen(savePenPreset(getLinkPen(), "Blue voyage", personalStyle()));
  const { app, host } = await mountApp();
  try {
    const details = openPenMenu(host);
    await new Promise(resolve => setTimeout(resolve, 20));
    const list = details.querySelector(".jn-link-style-list");
    assert.ok(list, "the picker renders a bounded row list");
    const rows = [...list.querySelectorAll(".jn-link-style-row")];
    assert.deepEqual(rows.map(row => row.textContent.replace("✓", "").trim()),
      ["Fine", "Standard", "Double", "Heavy", "Blue voyage"]);
    assert.equal(list.querySelectorAll(".jn-link-style-preview svg").length, rows.length);
    for (const row of rows) {
      assert.ok(row.querySelector("svg g[data-jn-appearance-link]"),
        `${row.textContent} paints through renderLink`);
    }

    assert.equal(details.querySelector("input, .jn-ft-preset-name, .jn-ft-preset-save, .jn-ft-preset-delete, .jn-ft-note"), null,
      "the toolbar picker has no save form, delete cross or usage tip");
    assert.equal(rows.find(row => row.dataset.preset === "standard")?.getAttribute("aria-pressed"), "true");
    assert.equal(rows.find(row => row.dataset.preset === "fine")?.getAttribute("aria-pressed"), "false");

    const mine = rows.find(row => row.dataset.preset !== "fine"
      && row.dataset.preset !== "standard"
      && row.dataset.preset !== "double"
      && row.dataset.preset !== "heavy");
    const group = mine.querySelector("g[data-jn-appearance-link]");
    assert.equal(group.getAttribute("data-jn-appearance-link"), "journalinator:link-double");
    assert.match(group.style.getPropertyValue("--jn-ap-link-primary"), /^#[0-9a-f]{6}$/i);
    assert.ok([...mine.querySelectorAll(".jn-ap-link-layer")]
      .some(path => path.getAttribute("stroke-dasharray")),
      "the preview carries the preset's pattern");
    assert.ok(mine.querySelector(".jn-ap-link-tail"),
      "the preview carries the preset's end treatment");
    assert.ok(Number(group.style.getPropertyValue("--jn-ap-link-width")) > 3);

    app._onClose();
  } finally {
    disposeAppearanceRuntime();
  }
});

test("selecting a row applies the style once, persists the viewer placement and closes on Escape", async () => {
  const api = await startAppearanceRuntime();
  const changes = [];
  const off = onLinkPenChange(pen => changes.push(pen));
  const { app, host } = await mountApp();
  try {
    const details = openPenMenu(host);
    await new Promise(resolve => setTimeout(resolve, 20));
    const list = details.querySelector(".jn-link-style-list");
    const heavy = list.querySelector('[data-preset="heavy"]');
    heavy.click();

    assert.equal(await waitFor(() => getLinkPen().current.thickness === 4), true);
    assert.equal(getLinkPen().current.material, "double");
    assert.equal(changes.length, 1, "one setLinkPen call drives the existing default persistence");
    assert.equal(await waitFor(() => {
      const stored = api.settings.read({ kind: "viewer", userId: gm.id })?.stored?.placement?.link;
      return stored?.thickness === 4 && stored?.materialId === "journalinator:link-double";
    }), true, "the existing onLinkPenChange path persists the canonical placement once");

    // The existing appearance subscription may rebuild the app after the viewer
    // placement write, so re-open the current picker before testing Escape.
    const current = openPenMenu(host);
    await new Promise(resolve => setTimeout(resolve, 20));
    const drawn = current.querySelector('[data-preset="heavy"]');
    assert.equal(drawn.getAttribute("aria-pressed"), "true");
    assert.equal(current.querySelector('[data-preset="standard"]').getAttribute("aria-pressed"), "false");
    assert.equal(drawn.querySelector(".jn-link-style-check").textContent, "✓");

    const summary = current.querySelector("summary");
    // jsdom does not implement native <summary> focusability; make the focus
    // assertion meaningful without changing production markup.
    summary.tabIndex = -1;
    drawn.focus();
    drawn.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Escape", bubbles: true, cancelable: true
    }));
    assert.equal(current.open, false, "Escape closes the picker");
    assert.equal(document.activeElement, summary,
      "Escape restores focus to the toolbar trigger");
  } finally {
    off();
    app._onClose();
    disposeAppearanceRuntime();
  }
});

test("the private picker uses the same Link style component and applies to the shared pen", async () => {
  await startAppearanceRuntime();
  await privateStore.createFor(gm);
  const { app, host } = await mountApp();
  try {
    host.querySelector('.jn-view-option[data-view="private"]').click();
    assert.equal(await waitFor(() => host.querySelector(".journalinator-private-pen-menu")), true);
    const details = openPenMenu(host, ".journalinator-private-pen-menu");
    await new Promise(resolve => setTimeout(resolve, 20));
    const list = details.querySelector(".jn-link-style-list");
    assert.ok(list, "the private picker uses the same component");
    assert.equal(list.querySelectorAll(".jn-link-style-row").length, 4);
    assert.ok(list.querySelector(".jn-link-style-preview svg g[data-jn-appearance-link]"));
    assert.equal(details.querySelector(".jn-ft-preset-save, .jn-ft-preset-delete, .jn-ft-note"), null);

    list.querySelector('[data-preset="fine"]').click();
    assert.equal(await waitFor(() => getLinkPen().current.thickness === 1.3), true);
  } finally {
    app._onClose();
    disposeAppearanceRuntime();
  }
});

test("the toolbar picker remains bounded and scrolls only its row list", () => {
  const css = readFileSync(new URL("../styles/journal.css", import.meta.url), "utf8");
  assert.match(css, /\.jn-pen-panel\s*\{[^}]*max-height:\s*min\(70vh,\s*560px\)/s);
  assert.match(css, /\.jn-pen-panel\s*\{[^}]*overflow:\s*hidden/s);
  assert.match(css, /\.jn-link-style-list\s*\{[^}]*overflow-y:\s*auto/s);
  assert.match(css, /\.jn-link-style-preview\s*\{[^}]*background:/s);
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
