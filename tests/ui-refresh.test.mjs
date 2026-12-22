import { makeNoteOnTestBoard } from "./board-fixtures.mjs";
/**
 * UI refresh integration: one Find surface with per-canvas state, rail
 * popover dismissal/focus rules and persistence isolation.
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
const gm = makeUser("RefreshGM000000001", { isGM: true, name: "GM" });
const player = makeUser("RefreshPlayer00001", { name: "Player" });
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
    DialogV2: { confirm: async () => true, prompt: async () => null, wait: async () => null }
  },
  apps: { FilePicker: class { render() {} } }
};

const socket = await import("../scripts/socket.mjs");
const { startAppearanceRuntime, disposeAppearanceRuntime } = await import("../scripts/appearance/runtime.mjs");
socket.registerSocket();
const { default: JournalApp } = await import("../scripts/app/journal-app.mjs");
const { privateStore } = await import("../scripts/store/private-store.mjs");
const { notesStore } = await import("../scripts/store/notes-store.mjs");
const { NOTE_DEFAULTS } = await import("../scripts/appearance/defaults.mjs");

const MODULE_ID = "fvtt-journalinator";
const NOTE_TYPE = `${MODULE_ID}.note`;
let sequence = 0;

async function makeNote(title, authorId = gm.id, layout = "plain") {
  sequence += 1;
  return JournalEntryPage.create({
    name: `refresh-note-${sequence}`,
    type: NOTE_TYPE,
    system: {
      schemaVersion: 2,
      body: `# ${title}\n\nBody for ${title}`,
      layout,
      authorId,
      createdAt: 1000 + sequence,
      updatedAt: 1000 + sequence
    }
  }, { parent: containers.shared });
}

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

function input(element, value) {
  element.value = value;
  element.dispatchEvent(new InputEvent("input", { bubbles: true }));
}

function keydown(target, key, options = {}) {
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options }));
}

test.afterEach(() => {
  disposeAppearanceRuntime();
  document.body.replaceChildren();
});

test("Find keeps independent query and filters per canvas and hides Authors on Private", async () => {
  await startAppearanceRuntime();
  await makeNote("Harbor ledger", gm.id, "plain");
  await makeNote("Captain Voss", player.id, "profile");
  await privateStore.createFor(gm);
  const { app, host } = await mountApp();
  try {
    const search = host.querySelector(".journalinator-search");
    input(search, "harbor");
    const authorChip = host.querySelector(".jn-find-authors [data-find-chip]");
    assert.ok(authorChip, "shared notes expose author chips");
    assert.equal(host.querySelector(".jn-find-layouts"), null,
      "obsolete Plain/Profile layout chips are absent");
    assert.equal(host.querySelector('[data-find-chip^="layout:"]'), null);
    authorChip.click();
    assert.equal(app._query, "harbor");
    assert.equal(app._filterAuthors.size, 1);
    assert.equal(host.querySelector(".jn-filter-indicator").hidden, false);
    assert.ok(host.querySelector(".jn-rail-dot"));

    host.querySelector('.jn-view-option[data-view="private"]').click();
    assert.equal(await waitFor(() => app._currentView() === "private"), true);
    assert.equal(await waitFor(() => host.querySelector(".journalinator-search")?.value === ""), true);
    assert.equal(host.querySelector(".journalinator-search").value, "",
      "Private starts with its own empty query");
    assert.equal(host.querySelector(".jn-find-authors-section").hidden, true,
      "Authors are hidden on Private");
    assert.equal(host.querySelector(".jn-filter-indicator").hidden, true);

    host.querySelector('.jn-view-option[data-view="shared"]').click();
    assert.equal(await waitFor(() => app._currentView() === "shared"), true);
    assert.equal(await waitFor(() => host.querySelector(".journalinator-search")?.value === "harbor"), true);
    assert.equal(host.querySelector(".journalinator-search").value, "harbor",
      "switching back restores the shared query");
    assert.equal(app._filterAuthors.size, 1);
    assert.equal(host.querySelector(`.jn-find-authors [data-value="${authorChip.dataset.value}"]`)
      .getAttribute("aria-pressed"), "true");

    host.querySelector(".jn-find-clear").click();
    assert.equal(app._query, "");
    assert.equal(app._filterAuthors.size, 0);
    assert.equal(host.querySelector(".journalinator-search").value, "");
    assert.equal(host.querySelector(".jn-filter-indicator").hidden, true);
  } finally {
    app._onClose();
  }
});

test("Find lists at most eight results, reports more, and jumps to a result", async () => {
  await startAppearanceRuntime();
  for (let index = 1; index <= 10; index += 1) await makeNote(`Result ${index}`);
  const { app, host } = await mountApp();
  try {
    host.querySelector(".jn-search-trigger").click();
    input(host.querySelector(".journalinator-search"), "Result");
    const items = [...host.querySelectorAll(".jn-switcher [data-id]")];
    assert.equal(items.length, 8, "the results area shows at most eight notes");
    assert.match(host.querySelector(".jn-switcher-more").textContent, /\+2 more/);
    assert.match(host.querySelector(".jn-find-count").textContent, /10 of \d+ notes shown/);
    assert.ok(Number(host.querySelector(".jn-filter-indicator").dataset.hiddenCount) >= 0);

    items[0].click();
    assert.equal(host.querySelector(".journalinator-find").open, false);
    assert.equal(app._query, "", "jumping clears the active query");
  } finally {
    app._onClose();
  }
});

test("rail popovers dismiss before the armed tool and restore trigger focus on Escape", async () => {
  await startAppearanceRuntime();
  await makeNote("First");
  const { app, host } = await mountApp();
  try {
    const note = host.querySelector(".journalinator-new");
    note.click();
    const canvas = host.querySelector(".jn-canvas");
    assert.equal(canvas.dataset.placingNote, "true");

    host.querySelector(".jn-search-trigger").click();
    const find = host.querySelector(".journalinator-find");
    assert.equal(find.open, true);
    assert.equal(document.activeElement, host.querySelector(".journalinator-search"));

    keydown(host.querySelector(".journalinator-search"), "Escape");
    assert.equal(find.open, false, "the first Escape closes the popover");
    assert.equal(document.activeElement, find.querySelector("summary"),
      "Escape restores focus to the rail trigger");
    assert.equal(canvas.dataset.placingNote, "true",
      "closing the popover leaves the note tool armed");

    keydown(host.querySelector(".jn-canvas"), "Escape");
    assert.equal(canvas.dataset.placingNote, undefined,
      "a subsequent Escape returns to Select");

    note.click();
    host.querySelector(".jn-search-trigger").click();
    host.querySelector(".journalinator-root").dispatchEvent(new MouseEvent("pointerdown", {
      bubbles: true, cancelable: true, button: 0
    }));
    assert.equal(find.open, false, "an outside pointer-down dismisses the popover");
    assert.equal(canvas.dataset.placingNote, "true",
      "outside dismissal does not change the armed tool");

    const summary = host.querySelector(".jn-search-trigger");
    summary.click();
    assert.equal(host.querySelector(".journalinator-find").open, true);
    summary.click();
    assert.equal(host.querySelector(".journalinator-find").open, false,
      "clicking the owning tool again closes the popover");
    assert.equal(canvas.dataset.placingNote, "true");
  } finally {
    app._onClose();
  }
});

test("personal look presets stay dormant and the Note button has no menu", async () => {
  const api = await startAppearanceRuntime();
  await api.presets.register({
    version: 1,
    id: `user-${gm.id.toLowerCase()}:ui-look`,
    label: "UI look",
    creationTypeId: "document",
    values: { note: structuredClone(NOTE_DEFAULTS) }
  }, { persist: true });
  const { app, host } = await mountApp();
  try {
    const before = notesStore.getAllNotes().length;
    assert.equal(host.querySelector(".journalinator-new-menu"), null,
      "the personal-look chevron is retired");
    assert.equal(document.querySelector(".jn-creation-picker"), null);
    const main = host.querySelector(".journalinator-new");
    main.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    assert.equal(document.querySelector(".jn-creation-picker"), null,
      "right-clicking the Note button opens no saved-look picker");
    app._creation.setSelection({ type: "preset", id: `user-${gm.id.toLowerCase()}:ui-look` });
    app._creation.setDefaultEnabled(true);
    assert.equal(host.querySelector(".journalinator-new").getAttribute("aria-label"), "New note");
    assert.equal(host.querySelector(".jn-canvas").dataset.placingNote, undefined,
      "a dormant stored default does not arm placement");
    assert.equal(notesStore.getAllNotes().length, before,
      "dormant presets create nothing");
  } finally {
    app._onClose();
  }
});

test("open rail panels re-clamp after content grows inside a scaled application", async () => {
  const previous = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    constructor(notify) { this.notify = notify; this.targets = new Set(); }
    observe(target) { this.targets.add(target); }
    unobserve(target) { this.targets.delete(target); }
    disconnect() { this.targets.clear(); }
  };
  let app;
  try {
    await startAppearanceRuntime();
    const mounted = await mountApp();
    app = mounted.app;
    const host = mounted.host;
    const rail = host.querySelector('.journalinator-toolrail');
    const details = host.querySelector('.journalinator-appearance');
    const panel = details.querySelector('.jn-ap-host');
    const rect = (left, top, width, height) => ({
      left, top, width, height, right: left + width, bottom: top + height
    });
    host.querySelector('.journalinator-root').getBoundingClientRect = () => rect(100, 50, 1200, 750);
    rail.getBoundingClientRect = () => rect(120, 70, 69, 600);
    details.getBoundingClientRect = () => rect(128, 600, 54, 54);
    let panelHeight = 300;
    panel.getBoundingClientRect = () => rect(100, 50, 480, panelHeight);
    Object.defineProperty(panel, 'offsetWidth', { get: () => 320 });
    Object.defineProperty(panel, 'offsetHeight', { get: () => panelHeight / 1.5 });

    details.querySelector('summary').click();
    const screenBottom = () => 50 + Number.parseFloat(panel.style.top) * 1.5 + panelHeight;
    assert.ok(Math.abs(screenBottom() - 792) < 0.01, 'initial panel fits above the bottom margin');
    assert.ok(Math.abs(Number.parseFloat(panel.style.maxHeight) - 734 / 1.5) < 0.01,
      'height limit accounts for the application transform');
    assert.ok(app._toolrailResizeObserver.targets.has(panel), 'panel content resizing is observed');

    panelHeight = 600;
    app._toolrailResizeObserver.notify();
    assert.ok(Math.abs(screenBottom() - 792) < 0.01,
      'a growing notice or disclosure moves the open panel upward instead of clipping');
    assert.ok(100 + Number.parseFloat(panel.style.left) * 1.5 >= 197,
      'the panel stays to the right of the rail with its gap');
  } finally {
    app?._onClose();
    if (previous === undefined) delete globalThis.ResizeObserver;
    else globalThis.ResizeObserver = previous;
  }
});

for (const view of ['shared', 'private']) test(`${view}: async shell preparation never disconnects the live canvas`, async () => {
  await startAppearanceRuntime();
  const page = view === 'private' ? await privateStore.createFor(gm) : null;
  const {app,host,redraw}=await mountApp();
  try {
    if(page) {app._setView('private');await redraw();}
    const canvas=host.querySelector('.jn-canvas');
    const viewport=canvas.querySelector('.jn-canvas-viewport');
    const mutations=[];
    const observer=new dom.window.MutationObserver(records=>mutations.push(...records));
    observer.observe(host,{childList:true,subtree:true});
    const result=await app._renderHTML(await app._prepareContext());
    await new Promise(resolve=>setTimeout(resolve,25));
    assert.equal(canvas.isConnected,true,'canvas stays connected during the asynchronous render gap');
    assert.equal(host.querySelector('.jn-canvas'),canvas);
    assert.equal(canvas.querySelector('.jn-canvas-viewport'),viewport);
    assert.equal(mutations.some(record=>[...record.removedNodes].some(node=>node===canvas||node.contains?.(canvas))),false);
    app._replaceHTML(result,host);app._onRender();
    assert.equal(host.querySelector('.jn-canvas'),canvas,'replacement retains the canvas instance');
    assert.equal(canvas.isConnected,true);
    observer.disconnect();
  } finally {await app._onClose();}
});

test("Escape disarms each armed canvas tool before Foundry can close the app", async () => {
  await startAppearanceRuntime();
  await makeNote("First");
  const { app, host } = await mountApp();
  try {
    const canvas = host.querySelector(".jn-canvas");
    const tools = [
      [".journalinator-laser", () => app._laser.isArmed()],
      [".journalinator-add-pin", () => app._sharedCanvas().pinTool],
      [".journalinator-sub-board", () => app._sharedCanvas().visualBoards.armed],
      [".journalinator-new", () => app._sharedCanvas().notePlacement]
    ];
    for (const [selector, armed] of tools) {
      host.querySelector(selector).click();
      assert.equal(armed(), true, `${selector} arms`);
      assert.equal(document.activeElement, canvas, `${selector} moves focus to the canvas`);
      canvas.blur();
      const escape = new KeyboardEvent("keydown", {
        key: "Escape", bubbles: true, cancelable: true
      });
      document.body.dispatchEvent(escape);
      assert.equal(escape.defaultPrevented, true, `${selector} consumes Escape`);
      assert.equal(armed(), false, `${selector} disarms instead of closing the app`);
    }
    const passive = new KeyboardEvent("keydown", {
      key: "Escape", bubbles: true, cancelable: true
    });
    document.body.dispatchEvent(passive);
    assert.equal(passive.defaultPrevented, false,
      "with no pending state Escape is left to Foundry");
  } finally {
    app._onClose();
  }
});

test("inspector Send shares exclusivity, Escape focus and outside dismissal with note panels", async () => {
  await startAppearanceRuntime();
  const note = await makeNote("Send menu selection");
  const { app, host } = await mountApp();
  try {
    const canvas = app._sharedCanvas();
    canvas.selectedNoteIds.add(note._id);
    canvas._syncSelectionBar();
    const trigger = host.querySelector('.jn-note-controls [data-action="send"]');
    assert.equal(trigger.disabled, false);
    trigger.click();
    const panel = host.querySelector('.journalinator-transfer-send');
    assert.equal(panel.hidden, false);
    assert.equal(panel.classList.contains('jn-inspector-send-panel'), true);
    assert.equal(canvas.rightInspector.activeOwner, 'send');

    keydown(panel.querySelector('select') ?? panel, 'Escape');
    assert.equal(panel.hidden, true);
    assert.equal(document.activeElement, trigger);
    assert.equal(canvas.rightInspector.activeOwner, null);

    trigger.click();
    host.querySelector('.jn-ap-note-text-button').click();
    assert.equal(panel.hidden, true, 'opening Text closes Send');
    assert.equal(canvas.rightInspector.activeOwner, 'note');
    assert.equal(host.querySelector('.jn-note-text-panel').hidden, false);

    trigger.click();
    assert.equal(host.querySelector('.jn-note-text-panel').hidden, true, 'opening Send closes Text');
    canvas.root.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    assert.equal(panel.hidden, true);
    assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  } finally {
    app._onClose();
  }
});

test("a player update waits for the camera drag before rebuilding the shell", async () => {
  const { app, host, redraw } = await mountApp();
  try {
    app.rendered = true;
    const canvas = app._sharedCanvas();
    const world = canvas.canvasViewport;
    const initialShell = host.firstElementChild;
    const pointer = (type, x, button, buttons) => world.dispatchEvent(new MouseEvent(type, {
      bubbles: true, cancelable: true, button, buttons, clientX: x, clientY: 100
    }));
    let renders = 0;
    app.render = () => {
      renders++;
      return redraw();
    };
    pointer("pointerdown", 100, 2, 2);
    pointer("pointermove", 120, -1, 2);
    const x = canvas.view.x;

    Hooks.callAll("updateUser", player, { color: "#228899" });
    await Promise.resolve();
    assert.equal(renders, 0);
    assert.equal(host.firstElementChild, initialShell);

    pointer("pointermove", 125, -1, 2);
    assert.equal(canvas.view.x, x + 5);
    pointer("pointerup", 125, 2, 0);
    assert.equal(await waitFor(() => host.firstElementChild !== initialShell), true);
    assert.equal(renders, 1);
    assert.equal(canvas.root.isConnected, true);
    assert.equal(canvas.view.x, x + 5);
  } finally {
    await app._onClose();
  }
});

test("a note update that flips shared compatibility rebuilds the shell controls", async () => {
  const note = await makeNote("Compatibility", gm.id);
  const { app, host } = await mountApp();
  app.rendered = true;
  try {
    assert.equal(host.querySelector('[data-notice="incompatible"]'), null);
    await note.update({ "system.schemaVersion": 1 });
    assert.equal(await waitFor(() => !!host.querySelector('[data-notice="incompatible"]')), true,
      "becoming incompatible shows the read-only notice without reopening the app");
    await note.update({ "system.schemaVersion": 2 });
    assert.equal(await waitFor(() => !host.querySelector('[data-notice="incompatible"]')), true,
      "returning to a current schema restores the writable shell");
  } finally {
    await app._onClose();
  }
});

test("a Markdown save refreshes its card without rebuilding the whole large board", async () => {
  const note = await makeNote("Narrow body refresh", gm.id);
  const { app } = await mountApp();
  app.rendered = true;
  const canvas = app._sharedCanvas();
  const refresh = canvas.refreshNote;
  const update = canvas.update;
  let specific = 0, whole = 0;
  canvas.refreshNote = id => { specific++; return refresh.call(canvas, id); };
  canvas.update = (...args) => { whole++; return update.apply(canvas, args); };
  try {
    await note.update({ "system.body": "# Narrow body refresh\n\nSaved text",
      "system.revision": 1, _stats: { modifiedTime: Date.now() } });
    assert.equal(await waitFor(() => specific > 0), true);
    assert.equal(whole, 0, "body-only updates avoid a whole-canvas pass");
    assert.match(canvas.cardEls.get(note.id)?.textContent ?? "", /Saved text/);
    await note.update({ "system.attachment.mainSnapRadius": 32 });
    assert.equal(await waitFor(() => whole > 0), true,
      "graph and attachment changes still refresh the full board");
  } finally {
    canvas.refreshNote = refresh;
    canvas.update = update;
    await app._onClose();
  }
});

test("shared lease events do not rebuild an unrelated private board", async () => {
  const shared = await makeNote("Shared lease", gm.id);
  privateStore.findActive(gm.id) ?? await privateStore.createFor(gm);
  const privatePage = privateStore.findActive(gm.id);
  const workspace = privateStore.read(privatePage);
  const made = makeNoteOnTestBoard(privateStore, {
    body: "# Private board", x: 40, y: 40, cards: workspace.layout.cards, notes: workspace.notes
  });
  workspace.notes[made.note.id] = made.note;
  workspace.layout.cards[made.note.id] = made.card;
  await privateStore.save(privatePage, workspace, privateStore.flags(privatePage).rev);

  const { app, host } = await mountApp();
  try {
    host.querySelector('.jn-view-option[data-view="private"]').click();
    assert.equal(await waitFor(() => app._currentView() === "private"), true);
    assert.equal(await waitFor(() => !!host.querySelector(".jn-card")), true);
    const canvas = app._privateWorkspace().canvas;
    let specific = 0;
    const original = canvas.refreshNote;
    canvas.refreshNote = id => { specific++; return original.call(canvas, id); };
    try {
      Hooks.callAll("journalinatorEditStateChanged", shared.id, { lease: null, preview: null });
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(specific, 0, "a shared note id never triggers a private refresh");
      Hooks.callAll("journalinatorEditStateChanged", made.note.id, { lease: null, preview: null });
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(specific, 1, "the visible private note still refreshes promptly");
    } finally {
      canvas.refreshNote = original;
    }
  } finally {
    await app._onClose();
  }
});

test("shared layout reservation and receipt changes stay silent until one committed refresh", async () => {
  await startAppearanceRuntime();
  const note = await makeNote("Commit target", gm.id);
  const layout = containers.shared.pages.get(containers.ids.layoutPage);
  const originalRaf = window.requestAnimationFrame;
  const originalCancel = window.cancelAnimationFrame;
  const pending = new Map();
  let nextFrame = 1;
  window.requestAnimationFrame = callback => {
    const id = nextFrame++;
    pending.set(id, callback);
    return id;
  };
  window.cancelAnimationFrame = id => { pending.delete(id); };
  const flush = () => {
    const callbacks = [...pending.values()];
    pending.clear();
    for (const callback of callbacks) callback();
  };
  const settle = async () => {
    await Promise.resolve();
    await Promise.resolve();
  };
  const { app } = await mountApp();
  app.rendered = true;
  flush();
  const canvas = app._sharedCanvas();
  const originalUpdate = canvas.update;
  const originalRefresh = app._appearance.refreshBackground;
  let whole = 0;
  let background = 0;
  try {
    canvas.update = function(...args) { whole += 1; return originalUpdate.apply(this, args); };
    app._appearance.refreshBackground = function(...args) {
      background += 1;
      return originalRefresh.apply(this, args);
    };
    await layout.update({
      [`flags.${MODULE_ID}.boardGeometryReservations.claim_1`]: {
        kind: "geometry", by: player.id, at: 100, expires: 12100
      }
    });
    await layout.update({
      [`flags.${MODULE_ID}.clipboardReceipts.${player.id}_operation1`]: {
        type: "clipboardPasteApplied", verified: true
      }
    });
    await settle();
    assert.equal(pending.size, 0, "two metadata-only updates schedule no board refresh");
    assert.equal(whole, 0);
    assert.equal(background, 0);
    Hooks.callAll("updateJournalEntryPage", layout, {
      _id: layout.id,
      [`flags.${MODULE_ID}.boardGeometryReservations.claim_2.kind`]: "geometry",
      [`flags.${MODULE_ID}.boardGeometryReservations.claim_2.by`]: player.id,
      [`flags.${MODULE_ID}.boardGeometryReservations.claim_2.at`]: 100,
      [`flags.${MODULE_ID}.boardGeometryReservations.claim_2.expires`]: 12100,
      [`flags.${MODULE_ID}.boardGeometryReservations.claim_2.members`]:
        [{ kind: "cards", id: note.id }],
      "_stats.modifiedTime": 123,
      "_stats.lastModifiedBy": player.id
    });
    Hooks.callAll("updateJournalEntryPage", layout, {
      _id: layout.id,
      [`flags.${MODULE_ID}.boardGeometryReservations.-=claim_2`]: null,
      [`flags.${MODULE_ID}.directPinOperations.${player.id}_pinop1`]: { status: "applied" }
    });
    await settle();
    assert.equal(pending.size, 0, "observed flattened additions and removals stay silent");
    await layout.update({
      [`system.cards.${note.id}.x`]: 100,
      [`flags.${MODULE_ID}.boardGeometryReservations.-=claim_1`]: null,
      "_stats": { modifiedTime: 456, lastModifiedBy: player.id }
    });
    await settle();
    flush();
    assert.equal(pending.size, 0);
    assert.equal(whole, 1, "the reservation publish and commit produce one canvas refresh");
    assert.equal(background, 1, "the committed update still refreshes appearance once");

    Hooks.callAll("updateJournalEntryPage", layout, {
      [`system.cards.${note.id}.x`]: 200,
      [`flags.${MODULE_ID}.boardGeometryReservations.-=claim_3`]: null
    });
    await settle();
    flush();
    assert.equal(whole, 2, "mixed system and claim release is not skipped");
    Hooks.callAll("updateJournalEntryPage", layout, {
      [`flags.${MODULE_ID}.boardGeometryReservations.claim_4.unexpected`]: true
    });
    await settle();
    flush();
    assert.equal(whole, 3, "unsupported metadata shape falls back to refresh");
  } finally {
    canvas.update = originalUpdate;
    app._appearance.refreshBackground = originalRefresh;
    await app._onClose();
    window.requestAnimationFrame = originalRaf;
    window.cancelAnimationFrame = originalCancel;
  }
});

test("a shared layout schema transition still rebuilds the shell beside metadata", async () => {
  const { app, host } = await mountApp();
  app.rendered = true;
  const layout = containers.shared.pages.get(containers.ids.layoutPage);
  try {
    assert.equal(host.querySelector('[data-notice="incompatible"]'), null);
    await layout.update({
      "system.schemaVersion": 1,
      [`flags.${MODULE_ID}.clipboardReceipts.${player.id}_operation1`]: { type: "x" }
    });
    assert.equal(await waitFor(() => !!host.querySelector('[data-notice="incompatible"]')), true,
      "a layout schema transition is not hidden as metadata");
    await layout.update({ "system.schemaVersion": 2 });
    assert.equal(await waitFor(() => !host.querySelector('[data-notice="incompatible"]')), true);
  } finally {
    await app._onClose();
  }
});
