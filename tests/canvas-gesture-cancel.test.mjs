import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter"
]) globalThis[key] = dom.window[key];
globalThis.CSS = { escape: value => String(value).replace(/[^a-zA-Z0-9_-]/g, char => `\\${char}`) };
const gm = makeUser("GestureGM0000001", { isGM: true });
const env = installFoundry({ user: gm, users: [gm] });
const containers = await makeContainers(env);
const { notesStore } = await import("../scripts/store/notes-store.mjs");
const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");

const note = await JournalEntryPage.create({
  name: "gesture-note", type: "fvtt-journalinator.note",
  system: { body: "# Gesture note", authorId: gm.id }
}, { parent: containers.shared });
const card = {
  x: 20, y: 20, rotation: 0,
  sizing: { mode: "manual", width: 200, minHeight: 120 },
  anchors: { main: { kind: "main", x: 0.5, y: 0, createdBy: gm.id } }
};
await containers.shared.pages.get(containers.ids.layoutPage).update({
  "system.cards": { [note.id]: card },
  "system.labels": {
    freeLabel: { text: "Move me", noteId: "", x: 300, y: 300, size: 14, color: "", stamp: "" },
    stampLabel: { text: "", noteId: note.id, stamp: "compass", corner: "bottom-right", x: 0, y: 0, size: 12, color: "" }
  },
  "system.pins": { freePin: { noteId: "", x: 600, y: 400, isDefault: false } },
  "system.pinLinks": {}
});

function pointer(target, type, x, y, extra = {}) {
  const event = new MouseEvent(type, {
    bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y, ...extra
  });
  target.dispatchEvent(event);
  return event;
}

function mount(overrides = {}) {
  const calls = { move: 0, moveMany: 0, resize: 0, pinAction: 0 };
  const canvas = new JournalCanvas({
    onSelectNote() {},
    onMoveCard() { calls.move += 1; },
    onMoveCards() { calls.moveMany += 1; },
    onResizeCard() { calls.resize += 1; },
    onBoardPinAction() { calls.pinAction += 1; },
    ...overrides
  });
  document.body.append(canvas.root);
  canvas.pinsEnabled = true;
  canvas.view = { x: 0, y: 0, k: 1 };
  canvas.update(notesStore.getAllNotes(), notesStore.getLayout());
  canvas._cardBox = id => id === note.id
    ? { x: card.x, y: card.y, w: card.sizing.width, h: card.sizing.minHeight }
    : { x: 0, y: 0, w: 0, h: 0 };
  return { canvas, calls };
}

test("R11 Escape cancellation restores a card preview and pointerup never moves it", () => {
  const { canvas, calls } = mount();
  try {
    const cardEl = canvas.cardEls.get(note.id);
    pointer(cardEl, "pointerdown", 30, 30);
    pointer(canvas.root, "pointermove", 90, 65);
    assert.notEqual(cardEl.style.left, `${card.x}px`);
    assert.equal(canvas.input.hasActiveGesture(), true);
    assert.equal(canvas.input.cancelActiveGesture(), true);
    assert.equal(canvas.input.hasActiveGesture(), false);
    assert.equal(cardEl.style.left, `${card.x}px`);
    assert.equal(cardEl.style.top, `${card.y}px`);
    pointer(canvas.root, "pointerup", 90, 65);
    assert.equal(calls.move + calls.moveMany, 0, "the canceled card gesture never persists");
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test("R11 Escape cancellation restores resize previews", () => {
  const { canvas, calls } = mount();
  try {
    const cardEl = canvas.cardEls.get(note.id);
    const resize = cardEl.querySelector(".jn-card-resize");
    assert.ok(resize);
    pointer(resize, "pointerdown", 220, 140);
    pointer(canvas.root, "pointermove", 280, 190);
    assert.notEqual(cardEl.style.width, `${card.sizing.width}px`);
    assert.equal(canvas.input.cancelActiveGesture(), true);
    assert.equal(cardEl.style.width, `${card.sizing.width}px`);
    pointer(canvas.root, "pointerup", 280, 190);
    assert.equal(calls.resize, 0);

    // Standalone labels are not rendered by the current canvas, so their retired drag path is
    // not a supported gesture to exercise here. Attached stamp cancellation is covered below.
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test("R11 Escape cancellation restores a pins-only group drag and keeps a stamp click from selecting", () => {
  const { canvas, calls } = mount();
  try {
    canvas.selectionMode = "pins";
    const pin = canvas.pinLayer.querySelector('[data-pin-ref="p:freePin"]');
    assert.ok(pin);
    pointer(pin, "pointerdown", 600, 400);
    pointer(canvas.root, "pointermove", 700, 500);
    assert.equal(canvas.input.hasActiveGesture(), true);
    assert.equal(canvas.input.cancelActiveGesture(), true);
    pointer(canvas.root, "pointerup", 700, 500);
    assert.equal(calls.pinAction, 0, "canceled pin group drag never writes");

    canvas.selectionMode = "all";
    const stamp = canvas.cardEls.get(note.id).querySelector(".jn-stamp");
    assert.ok(stamp);
    pointer(stamp, "pointerdown", 40, 50);
    assert.equal(canvas.input.cancelActiveGesture(), true);
    pointer(canvas.root, "pointerup", 40, 50);
    assert.equal(canvas.selectedLabelIds.size, 0, "canceled stamp click does not change selection");
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test("wheel zoom keeps its cursor anchor while a pan is in progress", () => {
  const { canvas } = mount();
  try {
    canvas.view = { x: 10, y: 20, k: 0.5 };
    pointer(canvas.root, "pointerdown", 100, 100, { button: 1, buttons: 4 });
    pointer(canvas.root, "pointermove", 120, 110, { buttons: 4 });

    const anchor = canvas.viewport.toWorld(120, 110);
    canvas.root.dispatchEvent(new window.WheelEvent("wheel", {
      bubbles: true, cancelable: true, clientX: 120, clientY: 110, deltaY: -120
    }));
    assert.ok(canvas.view.k > 0.5);
    const afterZoom = canvas.viewport.toWorld(120, 110);
    assert.ok(Math.abs(afterZoom.x - anchor.x) < 1e-8);
    assert.ok(Math.abs(afterZoom.y - anchor.y) < 1e-8);

    const zoomed = { ...canvas.view };
    pointer(canvas.root, "pointermove", 125, 117, { buttons: 4 });
    assert.deepEqual(canvas.view, { x: zoomed.x + 5, y: zoomed.y + 7, k: zoomed.k });

    canvas.root.dispatchEvent(new Event("lostpointercapture", { bubbles: true }));
    assert.equal(canvas.input.hasActiveGesture(), false);
    pointer(canvas.root, "pointermove", 350, 350);
    assert.deepEqual(canvas.view, { x: zoomed.x + 5, y: zoomed.y + 7, k: zoomed.k });
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test("the first document update keeps a camera already zoomed on an empty board", () => {
  const { canvas } = mount();
  try {
    canvas.update([], { cards: {} });
    Object.defineProperties(canvas.root, {
      clientWidth: { value: 800 },
      clientHeight: { value: 600 }
    });
    canvas.root.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 600 });
    canvas.root.dispatchEvent(new window.WheelEvent("wheel", {
      bubbles: true, cancelable: true, clientX: 200, clientY: 200, deltaY: 120
    }));
    const zoomed = { ...canvas.view };
    canvas.update(notesStore.getAllNotes(), notesStore.getLayout());
    assert.deepEqual(canvas.view, zoomed);
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});
