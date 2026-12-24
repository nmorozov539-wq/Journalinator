/**
 * Characterization for the extracted inspector, selection, stamp and context-menu controllers.
 *
 * R3e moves the link/pen inspector, selection helpers, canonical/legacy stamp helpers and the
 * note/label/stamp context menu out of JournalCanvas. This keeps the public façade and the
 * documented controller seams pinned.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import showdown from "showdown";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter"
]) globalThis[key] = dom.window[key];
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.sessionStorage = dom.window.sessionStorage;
globalThis.showdown = showdown;

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const gm = makeUser("CanvasR3eGM000001", { isGM: true, name: "GM" });
const env = installFoundry({ user: gm, users: [gm] });
await makeContainers(env);
const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");
const { STAMP_COLORS, STAMP_IDS } = await import("../scripts/stamps.mjs");

const SKIN = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
const fakeRect = (w, h) => ({ left: 0, top: 0, width: w, height: h, right: w, bottom: h, x: 0, y: 0 });
const note = {
  _id: "canvasR3eNote0001",
  name: "jn-note-r3e",
  system: { body: "# R3e", layout: "plain", skin: SKIN, authorId: gm.id, links: [] }
};
const layout = {
  cards: { [note._id]: { x: 20, y: 20, rotation: 0, anchors: {} } },
  labels: {},
  pins: {},
  pinLinks: {}
};

function makeCanvas() {
  const canvas = new JournalCanvas({ onSelectNote() {} });
  document.body.append(canvas.root);
  canvas.root.getBoundingClientRect = () => fakeRect(1000, 800);
  canvas.update([note], layout);
  return canvas;
}

const cleanup = canvas => {
  canvas.disconnectGeometry();
  canvas.root.remove();
};

test("the canvas façade exposes the extracted inspector, selection, stamp and menu controllers", () => {
  const canvas = makeCanvas();
  try {
    for (const name of [
      "syncFloatingToolbar", "closePopover", "positionPopover", "getPen", "setPen",
      "resolveLinkAppearance", "canonicalValues", "linkTarget"
    ]) assert.equal(typeof canvas.inspector[name], "function", `inspector.${name} exists`);
    for (const name of [
      "setSelection", "highlightLabels", "syncSelectionBar", "syncLinkSelection",
      "closeLinkToolbar", "requestDeleteLink"
    ]) assert.equal(typeof canvas.selection[name], "function", `selection.${name} exists`);
    for (const name of [
      "stampColor", "paintCanonicalStamp", "openPicker", "resolveStampAppearance",
      "canonicalStampPickerMarkup", "updateCanonicalStamp", "stampSize"
    ]) assert.equal(typeof canvas.stamps[name], "function", `stamps.${name} exists`);
    for (const name of ["open", "close"])
      assert.equal(typeof canvas.contextMenuController[name], "function", `menu.${name} exists`);

    assert.equal(canvas.stamps.stampColor("#000000"), STAMP_COLORS.red,
      "an unknown legacy ink falls back to the default stamp colour");
    assert.equal(canvas.stamps.stampSize("9999"), 512, "the canonical size clamp is unchanged");
    assert.ok(Array.isArray(canvas.inspector.getPen().presets), "the pen store adapter is intact");
  } finally {
    cleanup(canvas);
  }
});

test("selection helpers keep note selection order and the legacy stamp context menu", () => {
  const canvas = makeCanvas();
  const trigger = document.createElement("button");
  trigger.getBoundingClientRect = () => ({ left: 40, top: 40, width: 20, height: 20, right: 60, bottom: 60 });
  document.body.append(trigger);
  try {
    canvas.selection.setSelection([note._id], note._id);
    assert.deepEqual(canvas.getSelectedNoteIds(), [note._id]);
    assert.equal(canvas.cardEls.get(note._id).classList.contains("selected"), true);
    canvas.selection.highlightLabels([]);
    assert.deepEqual(canvas.getSelectedLabelIds(), []);

    canvas.openStampPicker(note._id, trigger);
    const menu = canvas.contextMenu;
    assert.equal(menu.style.display, "flex", "the picker opens through the context menu controller");
    for (const stamp of STAMP_IDS) {
      assert.ok(menu.querySelector(`[data-stamp="${stamp}"]`), `legacy ${stamp} artwork is offered`);
    }
    const colorButtons = [...menu.querySelectorAll("[data-stamp-color]")];
    assert.equal(colorButtons.length, Object.keys(STAMP_COLORS).length);
    canvas.contextMenuController.close();
    assert.equal(menu.style.display, "none");
    assert.equal(menu.innerHTML, "");

    canvas.clearSelection();
    assert.deepEqual(canvas.getSelectedNoteIds(), []);
  } finally {
    trigger.remove();
    cleanup(canvas);
  }
});

test("contextual inspector has no header controls and resets sections across selections", () => {
  const canvas = makeCanvas();
  canvas.callbacks.resolveNoteAppearance = () => ({ rendererId: "journalinator:auto" });
  // Enable the existing controls without requiring a storage backend in this layout test.
  canvas.selectionBar.setAppearance({ definitions: { list: () => [] } });
  const second = { ...note, _id: "secondInspectorNote" };
  canvas.update([note, second], { ...layout, cards: { ...layout.cards, [second._id]: { x: 400, y: 30 } } });
  const panel = canvas.rightInspector.element;
  assert.equal(panel.querySelector("header, .jn-inspector-toggle, .jn-inspector-undo, .jn-inspector-title"), null);
  try {
    canvas.selection.setSelection([note._id], note._id);
    assert.equal(panel.hidden, false);
    const effects = canvas.selectionBar.element.querySelector('[data-action="effects"]');
    assert.equal(effects, null, "Effects are hibernated");
    assert.equal(canvas.selectionBar.element.querySelector('[data-action="material"]'), null,
      "Material is hibernated");
    const text = canvas.selectionBar.element.querySelector('[data-action="text"]');
    text.disabled = false; text.click();
    assert.equal(canvas.selectionBar.isOpen(), true);
    canvas.selection.setSelection([second._id], second._id);
    assert.equal(canvas.selectionBar.isOpen(), false);
    canvas.clearSelection();
    assert.equal(panel.hidden, true);
    canvas.togglePinTool();
    assert.equal(panel.hidden, true, "arming a creation tool cannot show an inspector");
    canvas.togglePinTool();
    canvas.selection.setSelection([second._id], second._id);
    assert.equal(panel.hidden, false);
    assert.equal(canvas.selectionBar.isOpen(), false);
    assert.equal(canvas.selectionBar.element.closest("aside"), panel);
    assert.equal(canvas.floatingToolbar.closest("aside"), panel);
  } finally { cleanup(canvas); }
});

test("inspector overlays a full-width canvas without panning a visible selection or moving objects", () => {
  const canvas = makeCanvas();
  try {
    const initial = structuredClone(canvas.layout);
    canvas.view = { x: 0, y: 0, k: .8 };
    let width = 1440;
    Object.defineProperty(canvas.root, "clientWidth", { configurable: true, get: () => width });
    canvas.canvasViewport.getBoundingClientRect = () => fakeRect(width, 900);
    const card = canvas.cardEls.get(note._id);
    card.getBoundingClientRect = () => ({ left: width - 260 + canvas.view.x, right: width - 40 + canvas.view.x,
      top: 100, bottom: 300, width: 220, height: 200 });
    canvas.selection.setSelection([note._id], note._id);
    assert.equal(canvas.root.style.getPropertyValue("--jn-inspector-width"), "");
    assert.equal(canvas.view.x, 0);
    assert.equal(canvas.view.k, .8);
    assert.deepEqual(canvas.layout, initial);
    canvas.rightInspector.ensureVisible();
    assert.equal(canvas.view.x, 0, "a visible selection does not pan again");
    width = 800;
    canvas.view.x = 0;
    canvas.rightInspector.ensureVisible();
    assert.equal(canvas.view.x, 0);
    assert.equal(canvas.view.k, .8);
    assert.deepEqual(canvas.layout, initial);
  } finally { cleanup(canvas); }
});

test('compact panels stay inside the app at bottom anchors and after narrowing', () => {
  const canvas = makeCanvas();
  const trigger = document.createElement('button');
  const popup = document.createElement('div');
  canvas.rightInspector.element.append(trigger, popup);
  const rect = (left, top, width, height) => ({left,top,width,height,right:left+width,bottom:top+height});
  canvas.root.getBoundingClientRect = () => rect(10,20,900,600);
  canvas.rightInspector.element.getBoundingClientRect = () => rect(860,74,36,530);
  trigger.getBoundingClientRect = () => rect(860,540,36,34);
  popup.getBoundingClientRect = () => rect(0,0,200,500);
  try {
    canvas.rightInspector.positionPanel(trigger,popup);
    assert.equal(popup.style.width,'230px');
    assert.equal(popup.style.maxHeight,'300px','height follows the short content-half cap');
    assert.equal(Number.parseFloat(popup.style.top)+74,112,'bottom anchored panel shifts upward');
    assert.equal(Number.parseFloat(popup.style.left)+860,654,'panel opens to the left of its trigger');
    canvas.root.getBoundingClientRect = () => rect(10,20,240,600);
    trigger.getBoundingClientRect = () => rect(200,540,36,34);
    canvas.rightInspector.positionPanel(trigger,popup);
    assert.equal(popup.style.width,'224px','narrow windows constrain the panel width');
    assert.ok(Number.parseFloat(popup.style.left)+860>=18,'left edge remains inside the canvas');
  } finally { cleanup(canvas); }
});

test('stamp panel belongs to the compact inspector and Escape restores its trigger', () => {
  const canvas=makeCanvas();
  try {
    canvas.selection.setSelection([note._id],note._id);
    const trigger=canvas.selectionBar.buttons.stamp;
    canvas.stamps.openPicker(note._id,trigger);
    assert.equal(canvas.contextMenu.parentElement,canvas.rightInspector.element);
    assert.equal(trigger.getAttribute('aria-expanded'),'true');
    assert.notEqual(canvas.contextMenu.style.display,'none');
    trigger.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
    assert.equal(canvas.contextMenu.style.display,'none');
    assert.equal(trigger.getAttribute('aria-expanded'),'false');
    assert.equal(document.activeElement,trigger);
  } finally {cleanup(canvas);}
});

test("right-side popovers are exclusive and close on outside pointer-down or Escape", () => {
  const canvas = new JournalCanvas({
    onSelectNote() {},
    resolveNoteAppearance: () => ({ rendererId: "ext:inspector-custom" })
  });
  document.body.append(canvas.root);
  canvas.root.getBoundingClientRect = () => fakeRect(1000, 800);
  canvas.update([note], layout);
  const outside = document.createElement("div");
  document.body.append(outside);
  try {
    const customRenderer = { id: "ext:inspector-custom", label: "Inspector custom", labelKey: null };
    canvas.selectionBar.setAppearance({
      definitions: {
        list: options => options?.kind === "note-renderer" ? [customRenderer] : []
      }
    });
    canvas.selection.setSelection([note._id], note._id);
    const bar = canvas.selectionBar.element;
    assert.equal(bar.querySelector('[data-action="material"]'), null, "Material is hibernated");
    const textTrigger = bar.querySelector('[data-action="text"]');
    const typeTrigger = bar.querySelector('[data-action="type"]');
    assert.ok(typeTrigger, "explicit custom renderer fixture keeps the Type control available");
    textTrigger.disabled = false;
    typeTrigger.disabled = false;
    textTrigger.click();
    assert.equal(bar.querySelector(".jn-note-text-panel").hidden, false);
    assert.equal(textTrigger.getAttribute("aria-expanded"), "true");

    typeTrigger.click();
    assert.equal(bar.querySelector(".jn-note-text-panel").hidden, true,
      "opening another popover closes the previous one");
    assert.equal(bar.querySelector(".jn-note-type-panel").hidden, false);

    outside.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    assert.equal(bar.querySelector(".jn-note-type-panel").hidden, true,
      "an outside pointer-down dismisses the open panel");

    typeTrigger.click();
    assert.equal(bar.querySelector(".jn-note-type-panel").hidden, false);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    assert.equal(bar.querySelector(".jn-note-type-panel").hidden, true);
    assert.equal(document.activeElement, typeTrigger, "Escape restores trigger focus");
  } finally {
    outside.remove();
    cleanup(canvas);
  }
});
