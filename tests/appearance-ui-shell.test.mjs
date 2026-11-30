/**
 * Stage 1 integration shell: the Appearance button replaces the legacy theme
 * picker when the facade is available, the JournalApp root receives --jn-ap-*
 * tokens, the panel mounts into the anchored dropdown, and owned dialog roots
 * bind/dispose explicitly.
 */
import test from "node:test";
import assert from "node:assert/strict";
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
const gm = makeUser("ShellGM000000000001", { isGM: true, name: "GM" });
const player = makeUser("ShellPlayer00000001", { name: "Player" });
const env = installFoundry({ user: gm, users: [gm, player] });
const containers = await makeContainers(env);
foundry.utils.cleanHTML = html => html;
foundry.applications = {
  api: {
    ApplicationV2: class {
      constructor() { this.element = null; }
      render() { return this; }
      close() { this.closed = true; return this; }
    },
    DialogV2: {
      confirm: async () => true,
      prompt: async () => null,
      wait: async () => null
    }
  },
  apps: { FilePicker: class { render() {} } }
};

const socket = await import("../scripts/socket.mjs");
const { startAppearanceRuntime, disposeAppearanceRuntime } = await import("../scripts/appearance/runtime.mjs");
socket.registerSocket();
const { default: JournalApp, pickAppearanceImage } = await import("../scripts/app/journal-app.mjs");
const { notesStore } = await import("../scripts/store/notes-store.mjs");
const { bindOwnedAppearanceRoot } = await import("../scripts/app/appearance-roots.mjs");
const { applyTheme, getTheme } = await import("../scripts/styles/themes.mjs");
const { openCreationMenu } = await import("../scripts/app/creation-menu.mjs");
const { buildImageDialog } = await import("../scripts/app/image-dialog.mjs");
const { createHistoryDialog } = await import("../scripts/app/history-dialog.mjs");

test.afterEach(() => {
  disposeAppearanceRuntime();
  document.body.replaceChildren();
});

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

test("the Appearance button replaces the theme picker and binds --jn-ap-* to the app root", async () => {
  const api = await startAppearanceRuntime();
  const { app, host } = await mountApp();
  try {
    const details = host.querySelector(".journalinator-appearance");
    assert.ok(details, `the Appearance dropdown replaces the legacy theme picker: ${host.innerHTML.slice(0, 800)}`);
    assert.equal(host.querySelector(".journalinator-theme"), null);
    assert.ok(details.querySelector("summary .fa-palette"));
    const base = host.querySelector(".journalinator-root").style.getPropertyValue("--jn-ap-base");
    assert.match(base, /^#[0-9a-f]{6}$/i, "the resolved interface tokens are bound to the app root");
    assert.equal(host.querySelector(".journalinator-root").style.getPropertyValue("--jn-bg"), "",
      "legacy interface vars are no longer written inline by applyTheme");

    details.open = true;
    details.dispatchEvent(new dom.window.Event("toggle"));
    const panel = details.querySelector(".jn-ap-panel");
    assert.ok(panel, "opening the dropdown mounts the panel");
    assert.ok(panel.querySelector('[data-ap-tab="interface"]'));
    assert.ok(panel.querySelector('[data-ap-tab="canvas"]'));
    assert.ok(panel.querySelector('[data-ap-role="base"]'));
    assert.ok(panel.querySelector(".jn-ap-token-strip"));
    assert.ok(panel.querySelector('[data-ap-preset="builtin:dark"]'));
    assert.equal(panel.querySelector(".jn-ap-follow").hidden, true, "GMs see no Follow switch");

    app._onClose();
  } finally {
    disposeAppearanceRuntime();
  }
});

test("New note is a split control: main creates directly and the chevron opens the picker", async () => {
  await startAppearanceRuntime();
  const { app, host, redraw } = await mountApp();
  try {
    const split = host.querySelector(".jn-note-split");
    const main = split?.querySelector(".journalinator-new");
    const more = split?.querySelector(".journalinator-new-menu");
    assert.ok(split, "the joined New note control is present");
    assert.ok(main?.classList.contains("jn-split-main"));
    assert.ok(more?.classList.contains("jn-split-more"));
    assert.equal(more.getAttribute("aria-haspopup"), "menu");
    assert.equal(host.querySelector(".journalinator-new-defaults"), null,
      "the separate default-appearance toolbar button is gone");

    const before = notesStore.getAllNotes().length;
    main.click();
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(notesStore.getAllNotes().length, before + 1,
      "the main split action creates the chosen note without opening a menu");
    assert.equal(document.querySelector(".jn-creation-menu, .jn-creation-picker"), null);

    more.click();
    const menu = document.querySelector(".jn-creation-picker");
    assert.ok(menu, "the chevron opens the creation picker");
    assert.equal(more.getAttribute("aria-expanded"), "true");
    assert.deepEqual(
      [...menu.querySelectorAll("[data-creation-entry]")].map(row => row.dataset.creationEntry),
      ["blank", "document", "profile"]
    );
    assert.ok(menu.querySelector('[data-creation-entry="document"] .jn-type-scheme'));
    assert.equal(menu.querySelectorAll('[role="menuitemradio"]').length >= 3, true);

    menu.dispatchEvent(new dom.window.KeyboardEvent("keydown", {
      key: "Escape", bubbles: true, cancelable: true
    }));
    assert.equal(document.querySelector(".jn-creation-picker"), null);
    await redraw();
    assert.match(host.querySelector(".journalinator-new").getAttribute("aria-label"), /Blank/,
      "the viewer creation choice survives a rerender");
    app._onClose();
  } finally {
    disposeAppearanceRuntime();
  }
});

test("a player gets the Follow switch and a following player sees no tabs", async () => {
  game.user = player;
  const api = await startAppearanceRuntime();
  const read = api.settings.read({ kind: "viewer", userId: player.id });
  await api.settings.apply({
    target: { kind: "viewer", userId: player.id },
    expectedRevision: read.revision,
    patch: { set: { followGM: true }, unset: [] }
  });
  const { app, host } = await mountApp();
  try {
    const details = host.querySelector(".journalinator-appearance");
    details.open = true;
    details.dispatchEvent(new dom.window.Event("toggle"));
    const panel = details.querySelector(".jn-ap-panel");
    assert.ok(panel.querySelector('[data-ap-action="follow"]'), "players see the single Follow switch");
    assert.equal(panel.querySelector(".jn-ap-main").hidden, true, "while following, the tabs/main are hidden");
    assert.equal(panel.querySelector('[data-ap-tab="interface"]')?.closest(".jn-ap-main").hidden, true);

    panel.querySelector('[data-ap-action="follow"]').checked = false;
    panel.querySelector('[data-ap-action="follow"]').dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(panel.querySelector(".jn-ap-main").hidden, false, "turning Follow off restores the editor");
    const stored = api.settings.read({ kind: "viewer", userId: player.id });
    assert.equal(stored.effectiveInput.followGM, false);
    assert.equal(stored.effectiveInput.interface != null, true, "personal interface values are retained");
    app._onClose();
  } finally {
    game.user = gm;
  }
});

test("applyTheme can leave interface colours to the resolver while keeping structural tokens", () => {
  const theme = getTheme("parchment");
  const root = {
    dataset: {},
    style: { values: {}, setProperty(name, value) { this.values[name] = value; } }
  };
  applyTheme(root, theme, { interfaceColors: false });
  assert.equal(root.style.values["--jn-bg"], undefined, "interface colours are not owned by applyTheme");
  assert.ok(root.style.values["--jn-sc-cork"], "structural/background material tokens remain");
  assert.equal(root.dataset.theme, "parchment");
});

test("the Canvas tab paints the shared board and saves the resolved background", async () => {
  const api = await startAppearanceRuntime();
  const { app, host } = await mountApp();
  try {
    const canvas = host.querySelector(".jn-canvas");
    assert.equal(canvas.dataset.jnAppearance, "on");
    assert.ok(canvas.querySelector(".jn-background").children.length > 0);
    const before = canvas.querySelector(".jn-background").style.backgroundColor;

    const details = host.querySelector(".journalinator-appearance");
    details.open = true;
    details.dispatchEvent(new dom.window.Event("toggle"));
    details.querySelector('[data-ap-tab="canvas"]').click();
    let editor = details.querySelector(".jn-ap-canvas-editor");
    assert.ok(editor, "the Canvas tab mounts the canvas editor");
    assert.ok(editor.querySelector('[data-ap-canvas-group="texture"]'));
    assert.ok(editor.querySelector('[data-ap-canvas-group="picture"]'));
    assert.ok(editor.querySelector('[data-ap-canvas-group="frame"]'));
    assert.ok(editor.querySelector('[data-ap-canvas-group="lighting"]'));

    details.querySelector("[data-ap-canvas-new]").click();
    editor = details.querySelector(".jn-ap-canvas-editor");
    editor.querySelector('[data-ap-canvas-color="base"]').click();
    const native = details.querySelector("[data-ap-canvas-color-native]");
    native.value = "#123456";
    native.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    assert.equal(canvas.querySelector(".jn-background").style.backgroundColor, "rgb(18, 52, 86)",
      "the live board is the draft preview");
    assert.notEqual(before, canvas.querySelector(".jn-background").style.backgroundColor);

    editor.closest(".jn-ap-panel").querySelector('[data-ap-action="save"]').click();
    await new Promise(resolve => setTimeout(resolve, 0));
    const stored = api.settings.read({ kind: "shared-background" }).stored.background;
    assert.equal(stored.color.value, "#123456");
    assert.ok(containers.ids.shared);
    app._onClose();
  } finally {
    disposeAppearanceRuntime();
  }
});

test("cancelling the native appearance picker resolves instead of hanging", async () => {
  const original = foundry.applications.apps.FilePicker;
  let options = null;
  class FakePicker {
    constructor(input) { options = input; }
    browse() {}
  }
  foundry.applications.apps.FilePicker = { implementation: FakePicker };
  try {
    const pending = pickAppearanceImage();
    options.close();
    assert.equal(await pending, null, "close/cancel resolves null");

    const chosen = pickAppearanceImage();
    options.callback("assets/picked.webp");
    assert.equal(await chosen, "assets/picked.webp");
  } finally {
    foundry.applications.apps.FilePicker = original;
  }
});

test("owned dialog roots receive tokens and dispose only their own values", async () => {
  const api = await startAppearanceRuntime();
  const root = document.createElement("div");
  const binding = bindOwnedAppearanceRoot(api, root, gm);
  assert.match(root.style.getPropertyValue("--jn-ap-base"), /^#[0-9a-f]{6}$/i);
  binding.dispose();
  assert.equal(root.style.getPropertyValue("--jn-ap-base"), "");
  await api.settings.apply({
    target: { kind: "shared-interface" },
    expectedRevision: api.settings.read({ kind: "shared-interface" }).revision,
    patch: { set: { interface: { mode: "light" } }, unset: [] }
  });
  assert.equal(root.style.getPropertyValue("--jn-ap-base"), "", "a disposed owned root stops updating");
});

test("body-mounted creation and image dialogs bind and dispose their own appearance root", async () => {
  await startAppearanceRuntime();
  const menu = openCreationMenu({ anchor: document.body, onChoose() {}, t: key => key });
  assert.match(menu.element.style.getPropertyValue("--jn-ap-base"), /^#[0-9a-f]{6}$/i);
  menu.close();
  assert.equal(menu.element.style.getPropertyValue("--jn-ap-base"), "",
    "creation menu restores its owned properties on close");

  const dialog = buildImageDialog({ t: key => key });
  assert.match(dialog.element.style.getPropertyValue("--jn-ap-base"), /^#[0-9a-f]{6}$/i);
  dialog.close();
  assert.equal(dialog.element.style.getPropertyValue("--jn-ap-base"), "",
    "image dialog restores its owned properties on close");
});

test("the history dialog binds its owned overlay and restores it on close", async () => {
  await startAppearanceRuntime();
  const dialog = createHistoryDialog({
    noteId: "note-1",
    note: { system: { body: "# A note" } },
    list: () => [],
    requestEditReply: async () => ({}),
    t: key => key
  });
  assert.match(dialog.element.style.getPropertyValue("--jn-ap-base"), /^#[0-9a-f]{6}$/i);
  dialog.close();
  assert.equal(dialog.element.style.getPropertyValue("--jn-ap-base"), "");
});

test("a cancelled panel is removed so reopening the same dropdown has one panel", async () => {
  await startAppearanceRuntime();
  const { app, host } = await mountApp();
  try {
    const details = host.querySelector(".journalinator-appearance");
    details.open = true;
    details.dispatchEvent(new dom.window.Event("toggle"));
    assert.equal(details.querySelectorAll(".jn-ap-panel").length, 1);

    details.querySelector('[data-ap-action="cancel"]').click();
    assert.equal(details.querySelectorAll(".jn-ap-panel").length, 0,
      "Cancel destroys and removes the panel surface");

    details.open = true;
    details.dispatchEvent(new dom.window.Event("toggle"));
    assert.equal(details.querySelectorAll(".jn-ap-panel").length, 1);
    assert.equal(details.querySelectorAll('[data-ap-action="save"]').length, 1,
      "reopening builds one fresh panel, not a duplicate");
    app._onClose();
  } finally {
    disposeAppearanceRuntime();
  }
});

test("Cancel after an app re-render closes the current dropdown", async () => {
  await startAppearanceRuntime();
  const { app, host, redraw } = await mountApp();
  try {
    let details = host.querySelector(".journalinator-appearance");
    details.open = true;
    details.dispatchEvent(new dom.window.Event("toggle"));
    await redraw();
    details = host.querySelector(".journalinator-appearance");
    details.querySelector('[data-ap-action="cancel"]').click();
    assert.equal(details.open, false, "the current details element is closed");
    assert.equal(details.querySelectorAll(".jn-ap-panel").length, 0);
    app._onClose();
  } finally {
    disposeAppearanceRuntime();
  }
});

test("palette status is a slim read-only DTO", async () => {
  const api = await startAppearanceRuntime();
  const status = api.palettes.status();
  assert.deepEqual(Object.keys(status).sort(), ["viewer", "world"]);
  for (const value of Object.values(status)) {
    if (!value) continue;
    assert.deepEqual(Object.keys(value).sort(), ["hasPalette", "status"]);
    assert.equal(typeof value.hasPalette, "boolean");
    assert.equal(typeof value.status, "string");
  }
});

test("an app re-render refreshes a clean panel and repaints a dirty draft preview", async () => {
  const api = await startAppearanceRuntime();
  const { app, host, redraw } = await mountApp();
  try {
    let details = host.querySelector(".journalinator-appearance");
    details.open = true;
    details.dispatchEvent(new dom.window.Event("toggle"));
    details.querySelector('[data-ap-action="new"]').click();
    details.querySelector('[data-ap-role="accent"]').click();
    const native = details.querySelector("[data-ap-color-native]");
    native.value = "#ff00ff";
    native.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    const draftPreview = host.querySelector(".journalinator-root").style.getPropertyValue("--jn-ap-accent");
    assert.match(draftPreview, /^#[0-9a-f]{6}$/i);

    await redraw();
    assert.equal(host.querySelector(".journalinator-root").style.getPropertyValue("--jn-ap-accent"), draftPreview,
      "the dirty draft preview is repainted on the new app root");

    details = host.querySelector(".journalinator-appearance");
    details.open = false;
    details.dispatchEvent(new dom.window.Event("toggle"));
    details.querySelector('[data-ap-action="discard"]').click();
    const expected = api.resolve({ target: { kind: "shared-interface" } }).value.roles.accent;
    await api.settings.apply({
      target: { kind: "shared-interface" },
      expectedRevision: api.settings.read({ kind: "shared-interface" }).revision,
      patch: { set: { interface: { roles: { accent: { type: "literal", value: "#00ff00" } } } }, unset: [] }
    });
    await redraw();
    details = host.querySelector(".journalinator-appearance");
    details.open = true;
    details.dispatchEvent(new dom.window.Event("toggle"));
    assert.equal(
      details.querySelector('[data-ap-role="accent"] .jn-ap-swatch').style.getPropertyValue("--jn-ap-well-color"),
      api.resolve({ target: { kind: "shared-interface" } }).value.roles.accent,
      "a clean reopen reflects the latest saved look"
    );
    assert.notEqual(expected, api.resolve({ target: { kind: "shared-interface" } }).value.roles.accent);
  } finally {
    app._onClose();
  }
});
