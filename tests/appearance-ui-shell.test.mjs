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

test('first render after a reload paints saved pin creator colors before onFirstRender or any new pin',async()=>{
  const layout=containers.shared.pages.get(containers.ids.layoutPage);
  const savedCards=structuredClone(layout.system.cards),savedPins=structuredClone(layout.system.pins);
  const savedColor=player.color;
  const note=await JournalEntryPage.create({name:'jn-note-reload-paint',type:'fvtt-journalinator.note',
    system:{body:'# Reload paint',authorId:player.id}},{parent:containers.shared});
  player.color='#27ba65';
  layout.system.cards={...savedCards,[note.id]:{x:100,y:100,rotation:0,
    anchors:{main:{kind:'main',x:.5,y:0}}}};
  layout.system.pins={...savedPins,reloadPaintPin:{noteId:'',x:600,y:300,createdBy:player.id}};
  try {
    for(let reload=0;reload<2;reload++) {
      await startAppearanceRuntime();
      const app=new JournalApp(),host=document.createElement('div');document.body.append(host);app.element=host;
      try {
        const writesBefore=env.socketLog.length;
        // ApplicationV2 renders HTML first, then invokes its first-render lifecycle hook.
        app._replaceHTML(await app._renderHTML(await app._prepareContext()),host);
        for(const ref of [`n:${note.id}:main`,'p:reloadPaintPin']) {
          const pin=[...host.querySelectorAll('[data-pin-ref]')].find(el=>el.dataset.pinRef===ref);
          assert.ok(pin,ref);
          assert.ok(pin.classList.contains('jn-pin-appearance'),`${ref} must be canonical on its very first paint`);
          assert.equal(pin.querySelector('.jn-amber-pin-gem')?.dataset.playerColor,player.color);
        }
        assert.equal(env.socketLog.length,writesBefore,'first paint does not depend on creating or normalizing pins');
        app._onFirstRender();app._onRender();
      } finally {app._onClose();host.remove();disposeAppearanceRuntime();}
    }
  } finally {
    layout.system.cards=savedCards;layout.system.pins=savedPins;player.color=savedColor;
    containers.shared.pages.delete(note.id);
  }
});

test("the Appearance button opens the curated desk panel and binds --jn-ap-* tokens", async () => {
  await startAppearanceRuntime();
  const { app, host } = await mountApp();
  try {
    const details = host.querySelector(".journalinator-appearance");
    assert.ok(details, `the Appearance dropdown owns desk settings: ${host.innerHTML.slice(0, 800)}`);
    assert.equal(host.querySelector(".journalinator-theme"), null);
    assert.ok(details.querySelector("summary .fa-circle-half-stroke"));
    const base = host.querySelector(".journalinator-root").style.getPropertyValue("--jn-ap-base");
    assert.match(base, /^#[0-9a-f]{6}$/i, "the resolved desk interface tokens are bound to the app root");
    assert.equal(host.querySelector(".journalinator-root").style.getPropertyValue("--jn-bg"), "",
      "legacy interface vars are not written inline by applyTheme");

    details.open = true;
    details.dispatchEvent(new dom.window.Event("toggle"));
    const panel = details.querySelector(".jn-ap-panel.jn-ap-menu");
    assert.ok(panel, "opening the dropdown mounts the compact menu");
    assert.equal(panel.querySelectorAll(".jn-ap-swatch-grid").length, 2);
    assert.deepEqual([...panel.querySelectorAll("[data-ap-desk-surface]")]
      .map(button => button.dataset.apDeskSurface), [
      "night", "graphite", "ink", "ember", "wood",
      "chalk", "museum", "linen", "kraft", "azure"
    ]);
    assert.equal(panel.querySelector('[data-ap-desk-surface="night"]').getAttribute("aria-pressed"), "true");
    assert.ok(panel.querySelector("[data-ap-vignette]"));
    assert.equal(panel.querySelector("[data-ap-vignette-output]").textContent, "0%");
    for (const retired of [
      '[data-ap-tab="interface"]', '[data-ap-tab="canvas"]', ".jn-ap-utilities",
      ".jn-ap-content", ".jn-ap-rail", ".jn-ap-footer", ".jn-ap-token-strip",
      "[data-ap-preset]", ".jn-ap-follow", '[data-ap-action="scene"]',
      "[data-ap-canvas-preset]", "[data-ap-action='follow']", "[data-ap-theme]",
      ".jn-ap-theme", "select"
    ]) {
      assert.equal(panel.querySelector(retired), null, `${retired} is retired`);
    }
    app._onClose();
  } finally {
    disposeAppearanceRuntime();
  }
});

test("New note is a main create button with a small type-menu chevron", async () => {
  await startAppearanceRuntime();
  const { app, host, redraw } = await mountApp();
  try {
    const main = host.querySelector(".journalinator-new");
    const chevron = host.querySelector(".journalinator-new-menu");
    assert.ok(host.querySelector(".jn-note-split"));
    assert.ok(main?.classList.contains("jn-toolbar-icon"));
    assert.ok(chevron?.classList.contains("jn-split-more"));
    assert.equal(host.querySelector(".journalinator-new-defaults"), null,
      "the separate default-appearance toolbar button is gone");

    const before = notesStore.getAllNotes().length;
    main.click();
    assert.equal(document.querySelector(".jn-creation-picker"), null,
      "the main button arms placement without opening a menu");
    assert.equal(main.getAttribute("aria-pressed"), "true");
    const canvas = host.querySelector(".jn-canvas");
    assert.equal(canvas.dataset.placingNote, "true");
    canvas.dispatchEvent(new MouseEvent("pointerdown", {
      bubbles: true, cancelable: true, button: 0, clientX: 420, clientY: 320
    }));
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(notesStore.getAllNotes().length, before + 1);
    assert.equal(notesStore.getAllNotes().at(-1).system.creationTypeId, "blank");
    assert.equal(host.querySelector(".journalinator-new").getAttribute("aria-pressed"), "false");

    host.querySelector(".journalinator-new-menu").click();
    const menu = document.querySelector(".jn-creation-picker");
    assert.ok(menu, "the chevron opens the creation picker");
    assert.equal(host.querySelector(".journalinator-new-menu").getAttribute("aria-expanded"), "true");
    assert.deepEqual(
      [...menu.querySelectorAll("[data-creation-entry]")].map(row => row.dataset.creationEntry),
      ["blank", "document", "profile"]
    );
    assert.ok(menu.querySelector('[data-creation-entry="document"] .jn-note-preview'));
    assert.ok(menu.querySelector(".jn-default-star"), "the default star is present");

    const count = notesStore.getAllNotes().length;
    menu.querySelector('[data-creation-entry="document"]').click();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(notesStore.getAllNotes().length, count,
      "choosing from the chevron menu only stores the type");
    assert.equal(document.querySelector(".jn-creation-picker"), null);
    await redraw();
    assert.ok(host.querySelector(".journalinator-new"), "the note tool survives a rerender");
    assert.ok(host.querySelector(".journalinator-new-menu"));
    app._onClose();
  } finally {
    disposeAppearanceRuntime();
  }
});

test("a player gets the same local desk panel without Follow or shared-interface controls", async () => {
  game.user = player;
  await startAppearanceRuntime();
  const { app, host } = await mountApp();
  try {
    const details = host.querySelector(".journalinator-appearance");
    details.open = true;
    details.dispatchEvent(new dom.window.Event("toggle"));
    const panel = details.querySelector(".jn-ap-panel");
    assert.equal(panel.querySelector('[data-ap-action="follow"]'), null);
    assert.equal(panel.querySelector(".jn-ap-follow"), null);
    assert.equal(panel.querySelector(".jn-ap-tabs"), null);
    assert.equal(panel.querySelectorAll("[data-ap-desk-surface]").length, 10);
    assert.equal(panel.querySelector('[data-ap-desk-surface="night"]').getAttribute("aria-pressed"), "true");
    panel.querySelector('[data-ap-desk-surface="azure"]').click();
    assert.equal(panel.querySelector('[data-ap-desk-surface="azure"]').getAttribute("aria-pressed"), "true");
    assert.equal(panel.querySelector("[data-ap-vignette-output]").textContent, "50%");
    assert.equal(panel.querySelectorAll(".jn-ap-look-chip").length, 0);
    await app._onClose();
  } finally {
    game.user = gm;
  }
});

test("visual style setting changes only structural style, not shared appearance", async () => {
  game.user = player;
  const api = await startAppearanceRuntime();
  const { applyVisualThemeSettingChange } = await import("../scripts/app/visual-style.mjs");
  const target = { kind: "viewer", userId: player.id };
  const read = api.settings.read(target);
  await api.settings.apply({ target, expectedRevision: read.revision,
    patch: { set: { followGM: false, backgroundMode: "personal" }, unset: [] } });
  const before = JSON.stringify(api.settings.read(target).effectiveInput);
  const { app, host } = await mountApp();
  const events = [];
  const hookId = Hooks.on("journalinatorVisualThemeChanged", value => events.push(value));
  try {
    const root = host.querySelector(".journalinator-root");
    const change = async id => {
      await game.settings.set("fvtt-journalinator", "visualStyle", id);
      applyVisualThemeSettingChange(id, document);
    };
    await change("standard");
    assert.equal(game.settings.get("fvtt-journalinator", "visualStyle"), "standard");
    assert.equal(root.dataset.jnVisualStyle, "standard");
    assert.deepEqual(events, ["standard"], "setting change notifies the style hook once");
    assert.equal(JSON.stringify(api.settings.read(target).effectiveInput), before,
      "visual style no longer rewrites viewer interface/background appearance");
    assert.ok(host.querySelector(".jn-canvas"));
    await change("fantasy");
    assert.equal(root.dataset.jnVisualStyle, "fantasy");
    assert.deepEqual(events, ["standard", "fantasy"]);
    assert.equal(host.querySelector("[data-ap-theme]"), null);
  } finally {
    Hooks.off("journalinatorVisualThemeChanged", hookId);
    await app._onClose();
    game.user = gm;
    await game.settings.set("fvtt-journalinator", "visualStyle", "fantasy");
  }
});

test("theme round-trips repaint structure without replacing the local desk tokens", async () => {
  game.user = gm;
  await game.settings.set("fvtt-journalinator", "visualStyle", "fantasy");
  await startAppearanceRuntime();
  const { setVisualTheme } = await import("../scripts/app/visual-style.mjs");
  const { app, host } = await mountApp();
  try {
    const details = host.querySelector(".journalinator-appearance");
    details.open = true;
    details.dispatchEvent(new dom.window.Event("toggle"));
    const root = host.querySelector(".journalinator-root");
    const deskAccent = root.style.getPropertyValue("--jn-ap-accent");
    const choose = async id => {
      await setVisualTheme(id, document);
      assert.equal(game.settings.get("fvtt-journalinator", "visualStyle"), id);
      assert.equal(root.dataset.jnVisualStyle, id);
      assert.equal(root.style.getPropertyValue("--jn-ap-accent"), deskAccent,
        `${id}: the local desk interface stays selected`);
      assert.equal(details.querySelector('[data-ap-tab="canvas"]'), null);
      assert.equal(details.querySelector("[data-ap-theme]"), null);
      return id;
    };
    assert.equal(await choose("standard"), "standard");
    assert.equal(await choose("fantasy"), "fantasy");
  } finally {
    await app._onClose();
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

test("the Appearance menu retires Canvas background, picture-picker and scene controls", async () => {
  const api = await startAppearanceRuntime();
  const { app, host } = await mountApp();
  try {
    const canvas = host.querySelector(".jn-canvas");
    assert.equal(canvas.dataset.jnAppearance, "on");
    assert.ok(canvas.querySelector(".jn-background").children.length > 0);
    const beforeRevision = api.settings.read({ kind: "shared-background" }).revision;

    const details = host.querySelector(".journalinator-appearance");
    details.open = true;
    details.dispatchEvent(new dom.window.Event("toggle"));
    const panel = details.querySelector(".jn-ap-panel");
    for (const retired of [
      '[data-ap-tab="canvas"]', ".jn-ap-canvas-editor", ".jn-ap-canvas-list",
      "[data-ap-canvas-preset]", '[data-ap-canvas-action="picture-pick"]',
      '[data-ap-action="scene"]', '[data-ap-action="new"]', ".jn-ap-footer"
    ]) {
      assert.equal(panel.querySelector(retired), null, `${retired} is retired`);
    }
    panel.querySelector('[data-ap-desk-surface="linen"]').click();
    assert.equal(panel.querySelector('[data-ap-desk-surface="linen"]').getAttribute("aria-pressed"), "true");
    assert.equal(panel.querySelector("[data-ap-vignette-output]").textContent, "50%");
    assert.equal(api.settings.read({ kind: "shared-background" }).revision, beforeRevision,
      "desk selection is local and never writes shared background appearance");
    assert.ok(host.querySelector(".jn-canvas .jn-background").children.length > 0);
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

    details.open = false;
    details.dispatchEvent(new dom.window.Event("toggle"));
    assert.equal(details.querySelectorAll(".jn-ap-panel").length, 0,
      "closing destroys and removes the panel surface");

    details.open = true;
    details.dispatchEvent(new dom.window.Event("toggle"));
    assert.equal(details.querySelectorAll(".jn-ap-panel").length, 1);
    assert.equal(details.querySelectorAll(".jn-ap-menu").length, 1,
      "reopening builds one fresh panel, not a duplicate");
    assert.equal(details.querySelectorAll('[data-ap-action="save"]').length, 0,
      "there is no footer save button");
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
    details.open = false;
    details.dispatchEvent(new dom.window.Event("toggle"));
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

test("an app re-render keeps the local desk preference and legacy interface writes cannot resurrect it", async () => {
  await startAppearanceRuntime();
  const { app, host, redraw } = await mountApp();
  try {
    let details = host.querySelector(".journalinator-appearance");
    details.open = true;
    details.dispatchEvent(new dom.window.Event("toggle"));
    details.querySelector('[data-ap-desk-surface="kraft"]').click();
    const range = details.querySelector("[data-ap-vignette]");
    range.value = "64";
    range.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    const persisted = host.querySelector(".journalinator-root").style.getPropertyValue("--jn-ap-accent");
    assert.match(persisted, /^#[0-9a-f]{6}$/i);

    await redraw();
    details = host.querySelector(".journalinator-appearance");
    details.open = true;
    details.dispatchEvent(new dom.window.Event("toggle"));
    assert.equal(details.querySelector('[data-ap-desk-surface="kraft"]').getAttribute("aria-pressed"), "true");
    assert.equal(details.querySelector("[data-ap-vignette-output]").textContent, "64%");
    assert.equal(host.querySelector(".journalinator-root").style.getPropertyValue("--jn-ap-accent"), persisted,
      "the local desk look survives an app re-render");

    const api = game.journalinator.appearance;
    await api.settings.apply({
      target: { kind: "shared-interface" },
      expectedRevision: api.settings.read({ kind: "shared-interface" }).revision,
      patch: { set: { interface: { roles: { accent: { type: "literal", value: "#00ff00" } } } }, unset: [] }
    });
    await redraw();
    assert.equal(host.querySelector(".journalinator-root").style.getPropertyValue("--jn-ap-accent"), persisted,
      "legacy shared-interface writes do not replace the local desk chrome");
  } finally {
    await app._onClose();
  }
});
