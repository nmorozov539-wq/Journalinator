/**
 * Stage 2a: the joined New note / Pin split tools, viewer creation selection,
 * selection-mode shell and private picker reachability.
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
const gm = makeUser("SplitGM00000000001", { isGM: true, name: "GM" });
const player = makeUser("SplitPlayer0000001", { name: "Player" });
const env = installFoundry({ user: gm, users: [gm, player] });
await makeContainers(env);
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
const {
  default: JournalApp, registerCreationEntry, unregisterCreationEntry, listCreationEntries
} = await import("../scripts/app/journal-app.mjs");
const { createNoteFromEntry, creationPlacementForEntry } = await import("../scripts/app/creation-menu.mjs");
const { mainPinWorld } = await import("../scripts/sizing/geometry.mjs");
const { notesStore } = await import("../scripts/store/notes-store.mjs");
const { privateStore } = await import("../scripts/store/private-store.mjs");
const { NOTE_DEFAULTS } = await import("../scripts/appearance/defaults.mjs");
const { DOCUMENT_SEED } = await import("../scripts/templates.mjs");

test.afterEach(async () => {
  disposeAppearanceRuntime();
  document.body.replaceChildren();
  await game.settings.set("fvtt-journalinator", "noteCreation",
    { enabled: false, selection: { type: "entry", id: "blank", label: "Blank" } });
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

async function waitFor(check, timeout = 5000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (check()) return true;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return false;
}

test('switching styles rebuilds the background menu and removes wood from the real persistent canvas',async()=>{
  await game.settings.set('fvtt-journalinator','visualStyle','fantasy');
  await game.settings.set('fvtt-journalinator','boardTheme','cork-photo');
  await startAppearanceRuntime();
  const {app,host}=await mountApp();
  try {
    assert.ok(host.querySelector('[data-theme-id="stylized"]'));
    assert.ok(host.querySelector('[data-theme-id="cork-photo"]'));
    assert.ok(host.querySelector('[data-theme-id="slate-felt"]'));
    assert.equal(host.querySelector('[data-jn-canvas-color-choice]'),null);
    const canvas=host.querySelector('.jn-canvas');
    assert.ok(canvas.querySelector('.jn-canvas-viewport .jn-background'),'regress the real nested painter layer');
    host.querySelector('[data-jn-visual-style-choice="standard"]').click();
    assert.ok(await waitFor(()=>host.querySelector('[data-jn-canvas-color-choice="blue"]')));
    assert.equal(host.querySelector('[data-theme-id]'),null);
    host.querySelector('[data-jn-canvas-color-choice="blue"]').click();
    assert.ok(await waitFor(()=>canvas.style.backgroundColor==='rgb(21, 30, 47)'));
    assert.equal(canvas.querySelector('.jn-background').style.display,'none');
    assert.equal(canvas.style.backgroundImage,'none');
    host.querySelector('[data-jn-visual-style-choice="fantasy"]').click();
    assert.ok(await waitFor(()=>host.querySelector('[data-theme-id="cork-photo"]')));
    assert.equal(host.querySelector('.jn-canvas'),canvas,'switching preserves the canvas instance');
    assert.equal(canvas.querySelector('.jn-background').style.display,'');
    host.querySelector('[data-theme-id="green-baize"]').click();
    assert.ok(await waitFor(()=>game.settings.get('fvtt-journalinator','boardTheme')==='green-baize'));
    assert.ok(await waitFor(()=>canvas.closest('.journalinator-root')?.style.getPropertyValue('--jn-sc-cork-tile').includes('green-baize')),
      'the selected material reaches the actual canvas, not just its menu');
    host.querySelector('[data-jn-visual-style-choice="standard"]').click();
    assert.ok(await waitFor(()=>host.querySelector('[data-jn-canvas-color-choice="blue"]')?.getAttribute('aria-pressed')==='true'));
    assert.equal(game.settings.get('fvtt-journalinator','boardTheme'),'green-baize');
    assert.equal(canvas.style.backgroundColor,'rgb(21, 30, 47)');
  }finally{await app.close();await game.settings.set('fvtt-journalinator','visualStyle','fantasy');}
});

function preset(values = {}) {
  return {
    version: 1,
    id: `user-${gm.id.toLowerCase()}:note-blue`,
    label: "Blue Document",
    creationTypeId: "document",
    values: {
      note: {
        ...structuredClone(NOTE_DEFAULTS),
        ...values,
        material: {
          ...structuredClone(NOTE_DEFAULTS.material),
          font: "serif",
          ...(values.material ?? {})
        }
      }
    }
  };
}

async function openMenu(host, selector = ".journalinator-new-menu") {
  host.querySelector(selector).click();
  return document.querySelector(".jn-creation-picker");
}

test('dedicated type and visual-style buttons remain reachable and save the selected defaults',async()=>{
  await startAppearanceRuntime();
  const {app,host}=await mountApp();
  try {
    host.querySelector('.journalinator-note-types').click();
    let menu=document.querySelector('.jn-creation-picker');assert.ok(menu);
    assert.equal(menu.style.zIndex,'2147483000');
    menu.querySelector('[data-creation-entry="profile"]').closest('.jn-note-tile')
      .querySelector('.jn-default-star').click();
    menu.querySelector('[data-creation-entry="profile"]').click();
    assert.equal(game.settings.get('fvtt-journalinator','noteCreation').selection.id,'profile');
    assert.equal(game.settings.get('fvtt-journalinator','noteCreation').enabled,true);
    host.querySelector('.journalinator-note-types').click();menu=document.querySelector('.jn-creation-picker');
    assert.equal(menu.querySelector('[data-creation-entry="profile"]').getAttribute('aria-checked'),'true');
    menu.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));
    host.querySelector('[data-jn-visual-style-choice="fantasy"]').click();
    await new Promise(resolve=>setTimeout(resolve,0));
    assert.equal(game.settings.get('fvtt-journalinator','visualStyle'),'fantasy');
    assert.equal(host.dataset.jnVisualStyle,'fantasy');
    host.querySelector('[data-jn-visual-style-choice="standard"]').click();
    await new Promise(resolve=>setTimeout(resolve,0));
    assert.equal(host.dataset.jnVisualStyle,'standard');
  } finally {app._creation.setDefaultEnabled(false);app._creation.setSelection({type:'entry',id:'blank'});await app._onClose();}
});

function placeNote(host, mainSelector = ".journalinator-new") {
  host.querySelector(mainSelector).click();
  host.querySelector(".jn-canvas").dispatchEvent(new MouseEvent("pointerdown", {
    bubbles: true, cancelable: true, button: 0, clientX: 420, clientY: 320
  }));
}

test("the Note button creates directly and its chevron opens the type menu", async () => {
  const api = await startAppearanceRuntime();
  await api.presets.register(preset(), { persist: true });
  const { app, host } = await mountApp();
  try {
    const split = host.querySelector(".jn-note-split");
    assert.ok(split, "the note tool is a main button plus a small menu chevron");
    const main = host.querySelector(".journalinator-new");
    const chevron = host.querySelector(".journalinator-new-menu");
    assert.ok(main.classList.contains("jn-toolbar-icon"));
    assert.ok(chevron, "the chevron opens the type menu");

    const before = notesStore.getAllNotes().length;
    main.click();
    assert.equal(document.querySelector(".jn-creation-picker"), null,
      "the main button arms placement without opening the menu");
    assert.equal(main.getAttribute("aria-pressed"), "true");
    const placementCanvas = host.querySelector(".jn-canvas");
    assert.equal(placementCanvas.dataset.placingNote, "true");
    placementCanvas.dispatchEvent(new MouseEvent("pointerdown", {
      bubbles: true, cancelable: true, button: 0, clientX: 420, clientY: 320
    }));
    assert.equal(await waitFor(() => notesStore.getAllNotes().length === before + 1), true);
    let created = notesStore.getAllNotes().at(-1);
    assert.equal(created.system.creationTypeId, "blank",
      "with no default the button places a Blank note");

    host.querySelector(".journalinator-new").dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true, cancelable: true
    }));
    const contextMenu = document.querySelector(".jn-creation-picker");
    assert.ok(contextMenu, "right-click on the main button opens the type menu");
    contextMenu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));

    const menu = await openMenu(host);
    assert.ok(menu);
    assert.equal(host.querySelector(".journalinator-new-menu").getAttribute("aria-expanded"), "true");
    assert.match(menu.textContent, /New note/);
    assert.match(menu.textContent, /My appearance presets/);
    assert.ok(menu.querySelector(".jn-note-tile .jn-default-star"),
      "every note type tile carries an always-visible default star");
    assert.deepEqual(
      [...menu.querySelectorAll("[data-creation-entry]")].map(row => row.dataset.creationEntry),
      ["blank", "document", "profile"]
    );
    const presetRow = menu.querySelector(`[data-creation-preset="user-${gm.id.toLowerCase()}:note-blue"]`);
    assert.ok(presetRow, "a personal note preset is listed");
    assert.equal(presetRow.classList.contains("jn-preset-chip-main"), true, "presets are slim chips");
    assert.ok(presetRow.querySelector(".jn-preset-chip-swatch"));
    assert.equal(presetRow.querySelector(".jn-note-preview"), null);
    assert.equal(presetRow.querySelector(".jn-preview-name").textContent, "Blue Document");
    assert.ok(presetRow.closest(".jn-note-preset-chip").querySelector(".jn-default-star"));
    assert.equal(menu.querySelector('[data-creation-entry="blank"]').getAttribute("aria-checked"), "true");

    const count = notesStore.getAllNotes().length;
    menu.querySelector('[data-creation-entry="document"]').click();
    assert.equal(document.querySelector(".jn-creation-picker"), null);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(notesStore.getAllNotes().length, count,
      "choosing from the chevron menu only stores the choice");
    assert.equal(host.querySelector(".journalinator-new").getAttribute("aria-label"), "New note");

    const next = await openMenu(host);
    assert.equal(next.querySelector('[data-creation-entry="document"]').getAttribute("aria-checked"), "true");
    const star = next.querySelector('[data-creation-entry="document"]').closest(".jn-note-tile")
      .querySelector(".jn-default-star");
    assert.equal(star.getAttribute("aria-pressed"), "false");
    star.click();
    assert.equal(star.getAttribute("aria-pressed"), "true");
    next.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));

    const documentBefore = notesStore.getAllNotes().length;
    placeNote(host);
    assert.equal(await waitFor(() => notesStore.getAllNotes().length === documentBefore + 1), true);
    created = notesStore.getAllNotes().at(-1);
    assert.equal(created.system.body, DOCUMENT_SEED);
    assert.equal(created.system.creationTypeId, "document",
      "with the default on the button creates the chosen type");
  } finally {
    app._onClose();
  }
});

test("a default preset keeps its type seed and copies its appearance once", async () => {
  const api = await startAppearanceRuntime();
  await api.presets.register(preset(), { persist: true });
  const { app, host } = await mountApp();
  try {
    const menu = await openMenu(host);
    menu.querySelector(`[data-creation-preset="user-${gm.id.toLowerCase()}:note-blue"]`).click();
    const next = await openMenu(host);
    next.querySelector(`[data-creation-preset="user-${gm.id.toLowerCase()}:note-blue"]`)
      .closest(".jn-note-preset-chip").querySelector(".jn-default-star").click();
    next.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));

    const before = notesStore.getAllNotes().length;
    placeNote(host);
    assert.equal(await waitFor(() => notesStore.getAllNotes().length === before + 1), true);
    const created = notesStore.getAllNotes().at(-1);
    assert.equal(created.system.body, DOCUMENT_SEED, "the preset keeps its creation type seed");
    assert.equal(created.system.creationTypeId, "document");
    assert.equal(created.system.appearance.values.note.material.font, "serif");
    assert.equal(created.system.appearance.revision, 0);
  } finally {
    app._onClose();
  }
});

test("note placement cancels from Escape and the secondary button without creating", async () => {
  await startAppearanceRuntime();
  const { app, host } = await mountApp();
  try {
    const before = notesStore.getAllNotes().length;
    let main = host.querySelector(".journalinator-new");
    let canvas = host.querySelector(".jn-canvas");
    main.click();
    assert.equal(main.getAttribute("aria-pressed"), "true");
    assert.equal(canvas.dataset.placingNote, "true");
    canvas.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    assert.equal(canvas.dataset.placingNote, undefined);
    assert.equal(host.querySelector(".journalinator-new").getAttribute("aria-pressed"), "false");
    assert.equal(notesStore.getAllNotes().length, before);

    main = host.querySelector(".journalinator-new");
    main.click();
    canvas = host.querySelector(".jn-canvas");
    canvas.dispatchEvent(new MouseEvent("pointerdown", {
      bubbles: true, cancelable: true, button: 2, clientX: 400, clientY: 300
    }));
    assert.equal(canvas.dataset.placingNote, undefined);
    assert.equal(host.querySelector(".journalinator-new").getAttribute("aria-pressed"), "false");
    assert.equal(notesStore.getAllNotes().length, before);
  } finally {
    app._onClose();
  }
});

test("the saved default survives remount while double-click always offers every note type", async () => {
  await startAppearanceRuntime();
  let { app, host } = await mountApp();
  try {
    let menu = await openMenu(host);
    menu.querySelector('[data-creation-entry="document"]').click();
    menu = await openMenu(host);
    menu.querySelector('[data-creation-entry="document"]').closest(".jn-note-tile")
      .querySelector(".jn-default-star").click();
    menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    assert.equal(host.querySelector(".journalinator-new").getAttribute("aria-label"), "Create Document note");

    const before = notesStore.getAllNotes().length;
    app._creation.openMenuAt(100, 100, { clientX: 100, clientY: 100 });
    const chooser=document.querySelector(".jn-creation-picker");
    assert.ok(chooser,"a saved default never bypasses the double-click chooser");
    assert.equal(notesStore.getAllNotes().length,before,"opening the chooser creates nothing");
    chooser.querySelector('[data-creation-entry="document"]').click();
    assert.equal(await waitFor(() => notesStore.getAllNotes().length === before + 1), true);
    assert.equal(notesStore.getAllNotes().at(-1).system.creationTypeId, "document");

    app._onClose();
    ({ app, host } = await mountApp());
    assert.equal(host.querySelector(".journalinator-new").getAttribute("aria-label"), "Create Document note",
      "the one client default survives a new app instance");

    menu = await openMenu(host);
    menu.querySelector('[data-creation-entry="document"]').closest(".jn-note-tile")
      .querySelector(".jn-default-star").click();
    menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    assert.equal(host.querySelector(".journalinator-new").getAttribute("aria-label"), "New note");

    const count = notesStore.getAllNotes().length;
    app._creation.openMenuAt(200, 200, { clientX: 200, clientY: 200 });
    const recovery = document.querySelector(".jn-creation-picker");
    assert.ok(recovery, "default off asks for the type on board double-click");
    recovery.querySelector('[data-creation-entry="profile"]').click();
    assert.equal(await waitFor(() => notesStore.getAllNotes().length === count + 1), true);
    assert.equal(notesStore.getAllNotes().at(-1).system.creationTypeId, "profile");
  } finally {
    app._onClose();
  }
});

test("the chosen entry survives rerenders and shared/private switches", async () => {
  const api = await startAppearanceRuntime();
  await api.presets.register(preset(), { persist: true });
  const page = await privateStore.createFor(gm);
  const { app, host, redraw } = await mountApp();
  try {
    let menu = await openMenu(host);
    menu.querySelector('[data-creation-entry="document"]').click();

    await redraw();
    menu = await openMenu(host);
    assert.equal(menu.querySelector('[data-creation-entry="document"]').getAttribute("aria-checked"), "true");
    menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));

    const count = notesStore.getAllNotes().length;
    host.querySelector('.jn-view-option[data-view="private"]').click();
    assert.equal(await waitFor(() => host.querySelector(".journalinator-private-new")), true);
    assert.equal(notesStore.getAllNotes().length, count, "switching views never creates a note");

    menu = await openMenu(host, ".journalinator-private-new-menu");
    assert.ok(menu);
    assert.equal(menu.querySelector('[data-creation-entry="document"]').getAttribute("aria-checked"), "true");
    assert.ok(host.querySelector(".jn-pin-split"));
    assert.ok(host.querySelector(".journalinator-private-add-pin"));
    assert.ok(host.querySelector(".journalinator-private-add-pin-menu"));
    menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));

    host.querySelector('.jn-view-option[data-view="shared"]').click();
    assert.equal(await waitFor(() => host.querySelector(".journalinator-new")), true);
    menu = await openMenu(host);
    assert.equal(menu.querySelector('[data-creation-entry="document"]').getAttribute("aria-checked"), "true");
    menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    assert.equal(page.id, privateStore.findActive(gm.id).id);
  } finally {
    app._onClose();
  }
});

test("a vanished default provider opens the type menu instead of creating another type", async () => {
  await startAppearanceRuntime();
  const entry = {
    id: "provider-note",
    label: "Provider note",
    description: "Seeded by a provider",
    rendererId: "journalinator:document",
    seed: { body: "# Provider\n\nBody", layout: "plain", template: null },
    preview: { variant: "custom", heading: true, lines: 2, image: false }
  };
  registerCreationEntry(entry);
  const { app, host } = await mountApp();
  try {
    assert.deepEqual(listCreationEntries().map(item => item.id),
      ["blank", "document", "profile", "provider-note"]);
    let menu = await openMenu(host);
    menu.querySelector('[data-creation-entry="provider-note"]').click();
    menu = await openMenu(host);
    menu.querySelector('[data-creation-entry="provider-note"]').closest(".jn-note-tile")
      .querySelector(".jn-default-star").click();
    menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));

    const before = notesStore.getAllNotes().length;
    placeNote(host);
    assert.equal(await waitFor(() => notesStore.getAllNotes().some(
      note => note.system.creationTypeId === "provider-note")), true);
    assert.equal(notesStore.getAllNotes().length, before + 1);

    assert.equal(unregisterCreationEntry("provider-note"), true);
    const count = notesStore.getAllNotes().length;
    env.notifications.length = 0;
    host.querySelector(".journalinator-new").click();
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(notesStore.getAllNotes().length, count,
      "a vanished default never falls back to another type");
    const recoveryMenu = document.querySelector(".jn-creation-picker");
    assert.ok(recoveryMenu, "the type menu opens so the viewer can recover");
    const unavailable = recoveryMenu.querySelector(".is-unavailable");
    assert.ok(unavailable);
    assert.equal(unavailable.getAttribute("aria-checked"), "true");
    assert.match(unavailable.textContent, /Provider note/);
    assert.ok(env.notifications.some(([level, text]) => level === "warn" && /no longer available/i.test(text)));
    recoveryMenu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  } finally {
    app._onClose();
  }
});

test("the Pin tool has a main placement button and a closable menu chevron", async () => {
  await startAppearanceRuntime();
  const { app, host } = await mountApp();
  try {
    assert.ok(host.querySelector(".jn-pin-split"));
    const pin = host.querySelector(".journalinator-add-pin");
    const menuButton = host.querySelector(".journalinator-add-pin-menu");
    assert.ok(pin.classList.contains("jn-split-main"));
    assert.ok(menuButton.classList.contains("jn-split-more"));
    assert.equal(host.querySelector(".journalinator-pin-defaults"), null);
    pin.click();
    assert.equal(pin.getAttribute("aria-pressed"), "true");
    assert.equal(host.querySelector(".jn-pin-popover").hidden, true,
      "the main button arms placement without opening the menu");

    menuButton.click();
    const popover = host.querySelector(".jn-pin-popover");
    assert.equal(popover.hidden, false);
    assert.equal(menuButton.getAttribute("aria-expanded"), "true");
    assert.equal(popover.querySelector(".jn-pin-context-label")?.textContent, "For new pins");
    menuButton.click();
    assert.equal(popover.hidden, true, "the chevron toggles the menu closed");
    assert.equal(menuButton.getAttribute("aria-expanded"), "false");
    menuButton.click();
    assert.equal(popover.hidden, false);
    const appShell = document.createElement("div");
    appShell.className = "application";
    document.body.append(appShell);
    appShell.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true }));
    assert.equal(popover.hidden, true, "an outside app press closes the menu");
    assert.equal(menuButton.getAttribute("aria-expanded"), "false");
    appShell.remove();

    pin.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    assert.equal(popover.hidden, true, "right-click no longer opens the pin menu");
  } finally {
    app._onClose();
  }
});

test("selection mode is an accessible shell whose state survives rerenders and view switches", async () => {
  await startAppearanceRuntime();
  await privateStore.createFor(gm);
  const { app, host, redraw } = await mountApp();
  try {
    let details = host.querySelector(".journalinator-selection-mode");
    assert.ok(details);
    const all = details.querySelector('[data-selection-mode="all"]');
    const pins = details.querySelector('[data-selection-mode="pins"]');
    const exclude = details.querySelector("[data-selection-exclude-main]");
    assert.equal(all.checked, true);
    assert.equal(pins.checked, false);
    assert.equal(exclude.closest("label").hidden, true);

    pins.checked = true;
    pins.dispatchEvent(new Event("change", { bubbles: true }));
    assert.equal(details.classList.contains("on"), true);
    assert.equal(exclude.closest("label").hidden, false);
    exclude.checked = true;
    exclude.dispatchEvent(new Event("change", { bubbles: true }));

    await redraw();
    details = host.querySelector(".journalinator-selection-mode");
    assert.equal(details.querySelector('[data-selection-mode="pins"]').checked, true);
    assert.equal(details.querySelector("[data-selection-exclude-main]").checked, true);
    assert.equal(details.querySelector("[data-selection-exclude-main]").closest("label").hidden, false);

    host.querySelector('.jn-view-option[data-view="private"]').click();
    assert.equal(await waitFor(() => host.querySelector(".journalinator-selection-mode")), true);
    details = host.querySelector(".journalinator-selection-mode");
    assert.equal(details.querySelector('[data-selection-mode="pins"]').checked, true,
      "selection mode survives a view switch");
    assert.equal(details.querySelector("[data-selection-exclude-main]").checked, true);
  } finally {
    app._onClose();
  }
});

test("creation placement puts the main pin on the requested world point", () => {
  const profile = listCreationEntries().find(entry => entry.id === "profile");
  const point = { x: 500, y: 300 };
  const topLeft = creationPlacementForEntry(profile, point);
  assert.deepEqual(topLeft, { x: 350, y: 300 });
  const pin = mainPinWorld({}, {
    x: topLeft.x, y: topLeft.y, w: 300, h: 190, rotation: 0
  }, 0);
  assert.deepEqual(pin, point, "the top-centre pin lands under the cursor");
});

test("createNoteFromEntry keeps the create-time lease and one appearance copy", async () => {
  const requests = [];
  const result = await createNoteFromEntry({
    entry: {
      id: "provider-payload",
      label: "Provider payload",
      rendererId: "journalinator:document",
      seed: { body: "# Payload", layout: "plain", template: null }
    },
    appearance: {
      version: 1,
      revision: 0,
      lastWrite: null,
      values: {
        note: {
          ...structuredClone(NOTE_DEFAULTS),
          material: { ...structuredClone(NOTE_DEFAULTS.material), font: "serif" }
        }
      }
    },
    requestEditReply: async message => {
      requests.push(message);
      return {
        type: "noteCreated", noteId: "Note000000000123", revision: 0,
        body: message.body, layout: message.layout, appearance: message.appearance
      };
    }
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].requestEdit, true);
  assert.equal(requests[0].body, "# Payload");
  assert.equal(requests[0].appearance.values.note.material.font, "serif");
  assert.equal(result.ok, true);
  assert.equal(result.note.revision, 0);
});

for (const view of ['shared','private']) test(`${view}: a real double-click opens one chooser and selecting saves one note`,async()=>{
  await startAppearanceRuntime();
  const page=view==='private' ? await privateStore.createFor(gm) : null;
  const {app,host,redraw}=await mountApp();
  try {
    app._creation.setSelection({type:'entry',id:'blank'});
    app._creation.setDefaultEnabled(true);
    if(view==='private'){
      app._setView('private');
      await redraw();
    }
    const count=()=>view==='shared' ? notesStore.getAllNotes().length : Object.keys(privateStore.read(page).notes).length;
    const before=count(),canvas=host.querySelector('.jn-canvas');
    for(let i=0;i<2;i++) for(const type of ['pointerdown','pointerup','click']) {
      canvas.dispatchEvent(new MouseEvent(type,{bubbles:true,cancelable:true,button:0,clientX:2400,clientY:1800}));
    }
    canvas.dispatchEvent(new MouseEvent('dblclick',{bubbles:true,cancelable:true,button:0,clientX:2400,clientY:1800,detail:2}));
    assert.equal(count(),before,'double-click waits for the selected type');
    assert.equal(document.querySelectorAll('.jn-creation-picker').length,1,'event tail opens only one popup');
    document.querySelector('.jn-creation-picker [data-creation-entry="blank"]').click();
    assert.equal(await waitFor(()=>count()>=before+1),true);
    // Let both write queues and the editor-opening continuation finish.
    await new Promise(resolve=>setTimeout(resolve,80));
    assert.equal(count(),before+1,'the event tail must never enqueue a duplicate create');
  } finally {app._creation.setDefaultEnabled(false);await app._onClose();}
});
