/**
 * Characterization for the extracted inspector, selection, stamp and context-menu controllers.
 *
 * R3e moves the link/pen inspector, selection helpers, canonical/legacy stamp helpers and the
 * note/label/stamp context menu out of JournalCanvas. This keeps the public façade and the
 * documented controller seams pinned while the pointer/input controller stays on the canvas.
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
