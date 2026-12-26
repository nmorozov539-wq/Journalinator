import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import showdown from "showdown";

import { manifestCss } from "./style-files.mjs";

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
const gm = makeUser("GM00000000000001", { isGM: true, name: "GM" });
const env = installFoundry({ user: gm, users: [gm] });
await makeContainers(env);
await game.settings.set("fvtt-journalinator", "allowPlayersEditMainDesk", true);
foundry.utils.cleanHTML = html => html;
foundry.applications = { api: { DialogV2: { confirm: async () => true, wait: async () => null } } };

const socket = await import("../scripts/socket.mjs");
socket.registerSocket();
const { notesStore } = await import("../scripts/store/notes-store.mjs");
const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");
const { MAIN_ANCHOR_ID, anchorWorld } = await import("../scripts/anchors.mjs");
const {
  mainPinWorld, moveOrigin, originFromBox, translateForAutoOrigin
} = await import("../scripts/sizing/geometry.mjs");

const BASE_SKIN = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };

function measure({ kind, text, parsed, width }) {
  if (kind === "text") return String(text ?? "").length * 8;
  if (kind === "height") {
    const inner = Math.max(60, Number(width) - 40);
    let lines = 0;
    for (const line of String(parsed?.body ?? "").split("\n")) {
      lines += Math.max(1, Math.ceil((line.length * 8) / inner));
    }
    return 40 + lines * 24;
  }
  return null;
}

async function createNote({ body = "", layout = "plain", x = 10, y = 20 } = {}) {
  const reply = await socket.requestEditReply({
    type: "createNote", body, layout, skin: BASE_SKIN, x, y, requestEdit: false
  });
  assert.equal(reply.type, "noteCreated");
  return notesStore.getNote(reply.noteId);
}

function mountCanvas(notes, layout = notesStore.getLayout(), callbacks = {}) {
  const canvas = new JournalCanvas({ onSelectNote() {}, measure, ...callbacks });
  document.body.append(canvas.root);
  canvas.update(notes, layout);
  return canvas;
}

function cleanup(canvas) {
  canvas.disconnectGeometry();
  canvas.root.remove();
}

function pin(canvas, noteId, anchorId = MAIN_ANCHOR_ID) {
  return canvas.root.querySelector(`[data-pin-ref="n:${noteId}:${anchorId}"]`);
}

function freePin(canvas, pinId) {
  return canvas.root.querySelector(`[data-pin-ref="p:${pinId}"]`);
}

function namedPinCard(rotation = 0) {
  return {
    rotation,
    anchors: { main: { kind: "main", x: 0.5, y: 0, createdBy: "" } },
    attachment: { mainPinEnabled: true }
  };
}

function assertNear(actual, expected, message, tolerance = 1) {
  assert.ok(Math.abs(actual - expected) <= tolerance,
    `${message}: ${actual} vs ${expected}`);
}

test("main pin world point is invariant across grow/shrink at every rotation", () => {
  const card = namedPinCard();
  const start = { x: 100, y: 50, w: 220, h: 120, rotation: 0 };
  for (const rotation of [0, 23, -17, 90]) {
    const origin = originFromBox(start, rotation);
    let box = { ...start };
    for (const [w, h] of [[220, 120], [380, 300], [300, 180], [380, 120], [220, 120]]) {
      const topLeft = translateForAutoOrigin({ origin, w, h, rotation });
      box = { ...topLeft, w, h, rotation };
      const world = mainPinWorld(card, box, rotation);
      assertNear(world.x, origin.x, `x invariant at ${rotation}deg/${w}x${h}`, 1e-9);
      assertNear(world.y, origin.y, `y invariant at ${rotation}deg/${w}x${h}`, 1e-9);
    }
    // Repeated cycles return to the same top-left, with no accumulated drift.
    const returned = translateForAutoOrigin({ origin, w: start.w, h: start.h, rotation });
    assertNear(returned.x, start.x, `cycle x stable at ${rotation}deg`, 1e-9);
    assertNear(returned.y, start.y, `cycle y stable at ${rotation}deg`, 1e-9);
  }
});

test("a disabled or missing main pin uses the virtual top-center origin", () => {
  const box = { x: 30, y: 40, w: 220, h: 120, rotation: 0 };
  for (const card of [
    namedPinCard(),
    { ...namedPinCard(), attachment: { mainPinEnabled: false } },
    { anchors: {}, attachment: { mainPinEnabled: true } }
  ]) {
    const origin = originFromBox(box, 0);
    assert.deepEqual(mainPinWorld(card, box, 0), origin);
  }
});

test("moving an automatic card translates its origin by the same delta", () => {
  const card = namedPinCard(14);
  const origin = originFromBox({ x: 100, y: 50, w: 300, h: 180, rotation: 14 }, 14);
  const moved = moveOrigin(origin, 45, -20);
  const y = translateForAutoOrigin({ origin: moved, w: 300, h: 180, rotation: 14 });
  const world = mainPinWorld(card, { ...y, w: 300, h: 180, rotation: 14 }, 14);
  assertNear(world.x, origin.x + 45, "x moved", 1e-9);
  assertNear(world.y, origin.y - 20, "y moved", 1e-9);
});

test("canvas keeps automatic width fixed and keeps the main pin fixed across updates", async () => {
  const note = await createNote({ body: "# Auto\n\nshort body" });
  const canvas = mountCanvas([note]);
  try {
    const card = canvas.cardEls.get(note._id);
    const origin = notesStore.getLayout().cards[note._id].autoSizeOrigin;
    assert.equal(card.style.width, "440px");
    assert.ok(Number.parseFloat(card.style.minHeight) >= 240);
    assertNear(Number.parseFloat(pin(canvas, note._id).style.left), origin.x, "initial pin x");
    assertNear(Number.parseFloat(pin(canvas, note._id).style.top), origin.y, "initial pin y");

    const grown = { ...note, system: { ...note.system, body: "# Auto\n\n" + "x".repeat(600) } };
    canvas.update([grown], notesStore.getLayout());
    assert.equal(card.style.width, "440px", "long unbroken runs retain paper width");
    assertNear(Number.parseFloat(pin(canvas, note._id).style.left), origin.x, "grown pin x");
    assertNear(Number.parseFloat(pin(canvas, note._id).style.top), origin.y, "grown pin y");

    canvas.update([note], notesStore.getLayout());
    assert.equal(card.style.width, "440px", "deletion retains paper width");
    assertNear(Number.parseFloat(pin(canvas, note._id).style.left), origin.x, "shrunk pin x");
    assertNear(Number.parseFloat(pin(canvas, note._id).style.top), origin.y, "shrunk pin y");
  } finally { cleanup(canvas); }
});

test("a missing pin uses the stored reference box independently of measured content", async () => {
  const note = await createNote({ body: "# Legacy\n\nshort" });
  const layout = structuredClone(notesStore.getLayout());
  delete layout.cards[note._id].autoSizeOrigin;
  const canvas = mountCanvas([note], layout);
  try {
    const card = canvas.cardEls.get(note._id);
    const initialLeft = Number.parseFloat(card.style.left);
    const initialPin = Number.parseFloat(pin(canvas, note._id).style.left);
    const expectedOrigin = originFromBox({
      x: 10, y: 20, w: 220, h: 120, rotation: layout.cards[note._id].rotation
    }, layout.cards[note._id].rotation);
    const initialBox = canvas.cardBox(note._id);
    const expectedTopLeft = translateForAutoOrigin({
      origin: expectedOrigin,
      w: initialBox.w,
      h: initialBox.h,
      rotation: layout.cards[note._id].rotation
    });
    assertNear(initialLeft, expectedTopLeft.x, "initial left preserves the 220x120 origin", 1e-9);
    assertNear(initialPin, expectedOrigin.x, "virtual origin is the measured top-center");
    assert.equal(initialBox.w, 440, "a title keeps the fixed width of plain paper");

    const grown = { ...note, system: { ...note.system, body: "# Legacy\n\n" + "x".repeat(600) } };
    canvas.update([grown], layout);
    assert.equal(card.style.width, "440px");
    assertNear(Number.parseFloat(pin(canvas, note._id).style.left), initialPin,
      "missing origin stays independent of measured width");

    canvas.update([note], layout);
    assertNear(Number.parseFloat(card.style.left), initialLeft, "shrinking returns exactly");
    assertNear(Number.parseFloat(pin(canvas, note._id).style.left), initialPin,
      "repeated cycles do not drift");
  } finally { cleanup(canvas); }
});

test("tilted manual paper keeps its pin across measured heights, resize, cancel, drag and Auto", async () => {
  const note = await createNote({ body: "# Pin" });
  const id = note._id;
  const layout = structuredClone(notesStore.getLayout());
  const origin = { x: 317.25, y: 264.5 };
  Object.assign(layout.cards[id], {
    rotation: -17, autoSizeOrigin: origin, sizing: { mode: "manual", width: 320, minHeight: 240 }
  });
  const moves = [];
  const canvas = mountCanvas([note], layout, {
    onMoveCard: (...args) => moves.push(args),
    onResizeCard: () => assert.fail("cancel must not save")
  });
  const el = canvas.cardEls.get(id);
  const pointer = (target, type, clientX, clientY) => target.dispatchEvent(
    new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY, button: 0 }));
  function checkPin() {
    canvas.refreshGeometry();
    const point = anchorWorld(canvas.cardBox(id), layout.cards[id].anchors.main);
    for (const [axis, prop] of [["x", "left"], ["y", "top"]]) {
      assertNear(point[axis], origin[axis], "thread endpoint", 1e-8);
      assertNear(parseFloat(pin(canvas, id).style[prop]), origin[axis], "visible pin", 1e-8);
    }
  }
  try {
    let measured = 240;
    Object.defineProperty(el, "offsetHeight", { get: () => measured });
    for (measured of [240, 680, 315]) {
      canvas.sizingDirty.add(id);
      checkPin();
      assert.equal(canvas.cardBox(id).h, measured);
    }
    pointer(el.querySelector(".jn-card-resize"), "pointerdown", 100, 100);
    pointer(canvas.root, "pointermove", 220, 160);
    assert.equal(el.style.width, "440px");
    checkPin();
    pointer(canvas.root, "pointercancel", 220, 160);
    assert.equal(el.style.width, "320px");
    checkPin();
    pointer(el, "pointerdown", 100, 100);
    pointer(canvas.root, "pointermove", 150, 70);
    pointer(canvas.root, "pointerup", 150, 70);
    assert.deepEqual(moves, [[id, layout.cards[id].x + 50, layout.cards[id].y - 30]]);
    canvas.sizing.previewAutomatic([id]);
    checkPin();
  } finally { cleanup(canvas); }
});

test("manual resize enters manual sizing and the resize handle double-click restores auto", async () => {
  const note = await createNote({ body: "# Resize\n\nbody" });
  const manual = structuredClone(notesStore.getLayout());
  manual.cards[note._id].sizing = { mode: "manual", width: 320, minHeight: 240 };
  const resized = [];
  const automatic = [];
  let layout = manual;
  const canvas = mountCanvas([note], manual, {
    onResizeCard: (id, width, height) => resized.push([id, width, height]),
    onAutoSize: ids => automatic.push(ids)
  });
  try {
    const card = canvas.cardEls.get(note._id);
    assert.equal(card.style.width, "320px");
    assert.equal(card.style.minHeight, "240px");
    assert.match(card.className, /\bjn-sized\b/);

    const handle = card.querySelector(".jn-card-resize");
    handle.dispatchEvent(new MouseEvent("pointerdown", {
      bubbles: true, cancelable: true, clientX: 100, clientY: 100, button: 0
    }));
    canvas.root.dispatchEvent(new MouseEvent("pointermove", {
      bubbles: true, cancelable: true, clientX: 160, clientY: 140, button: 0
    }));
    canvas.root.dispatchEvent(new MouseEvent("pointerup", {
      bubbles: true, cancelable: true, clientX: 160, clientY: 140, button: 0
    }));
    assert.deepEqual(resized, [[note._id, 380, 280]]);

    card.dispatchEvent(new MouseEvent("pointerdown", {
      bubbles: true, cancelable: true, clientX: 20, clientY: 20, button: 0
    }));
    card.dispatchEvent(new MouseEvent("pointerup", {
      bubbles: true, cancelable: true, clientX: 20, clientY: 20, button: 0
    }));
    assert.equal(canvas.root.querySelector('.jn-note-controls [data-action="size"]'), null);
    handle.dispatchEvent(new MouseEvent("dblclick", {
      bubbles: true, cancelable: true, clientX: 20, clientY: 20, button: 0
    }));
    assert.deepEqual(automatic, [[note._id]]);
    assert.doesNotMatch(card.className, /\bjn-sized\b/);
    assert.equal(card.style.width, "440px", "immediate automatic preview");
    assert.equal(card.style.height, "", "automatic height is a minimum, never fixed");

    layout = structuredClone(manual);
    layout.cards[note._id].sizing = { mode: "auto", width: null, minHeight: null };
    canvas.update([note], layout);
    assert.equal(card.style.width, "440px");
    assert.ok(Number.parseFloat(card.style.minHeight) >= 240);
  } finally { cleanup(canvas); }
});

test("editing content grows a manually sized note instead of clipping/scrollbar", async () => {
  const note = await createNote({ body: "# Manual\n\nshort" });
  const layout = structuredClone(notesStore.getLayout());
  layout.cards[note._id].sizing = { mode: "manual", width: 320, minHeight: 240 };
  const canvas = mountCanvas([note], layout);
  try {
    const card = canvas.cardEls.get(note._id);
    assert.equal(card.style.minHeight, "240px");
    const mirror = document.createElement("div");
    mirror.className = "jn-source-mirror";
    const inner = document.createElement("div");
    inner.className = "jn-source-mirror-inner";
    let contentHeight = 640;
    Object.defineProperty(inner, "offsetHeight", { get: () => contentHeight });
    mirror.append(inner);
    card.append(mirror);

    canvas.setEditingNote(note._id);
    canvas.sizingDirty.add(note._id);
    canvas.refreshGeometry();
    assert.equal(card.style.minHeight, "640px",
      "the live source height raises a manual note's paper height");

    contentHeight = 120;
    canvas.sizingDirty.add(note._id);
    canvas.refreshGeometry();
    assert.equal(card.style.minHeight, "240px",
      "shrinking content returns to the manual minimum, never below it");
  } finally { cleanup(canvas); }
});

test("an observed size change during a resize gesture does not revert the drag", async () => {
  const note = await createNote({ body: "# Resize\n\nbody" });
  const resized = [];
  const originalObserver = globalThis.ResizeObserver;
  let observerCallback = null;
  globalThis.ResizeObserver = class {
    constructor(callback) { observerCallback = callback; }
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  const canvas = mountCanvas([note], notesStore.getLayout(), {
    onResizeCard: (id, width, height) => resized.push([id, width, height])
  });
  try {
    const card = canvas.cardEls.get(note._id);
    const handle = card.querySelector(".jn-card-resize");
    handle.dispatchEvent(new MouseEvent("pointerdown", {
      bubbles: true, cancelable: true, clientX: 100, clientY: 100, button: 0
    }));
    canvas.root.dispatchEvent(new MouseEvent("pointermove", {
      bubbles: true, cancelable: true, clientX: 220, clientY: 180, button: 0
    }));
    assert.equal(card.style.width, "560px");
    observerCallback?.([{ target: card }]);
    canvas.refreshGeometry();
    assert.equal(card.style.width, "560px", "manual gesture survives an observer refresh");
    canvas.root.dispatchEvent(new MouseEvent("pointerup", {
      bubbles: true, cancelable: true, clientX: 220, clientY: 180, button: 0
    }));
    assert.deepEqual(resized, [[note._id, 560, 320]]);
  } finally {
    globalThis.ResizeObserver = originalObserver;
    cleanup(canvas);
  }
});

test("resize pointer moves defer layout reads while preserving auto-height pin origin and final state", async () => {
  const note = await createNote({ body: "# Resize pin\n\nbody" });
  const id = note._id;
  const layout = structuredClone(notesStore.getLayout());
  const origin = { x: 280, y: 210 };
  Object.assign(layout.cards[id], {
    rotation: -17, autoSizeOrigin: origin, sizing: { mode: "manual", width: 320, minHeight: 260 }
  });
  const resized = [];
  const canvas = mountCanvas([note], layout, {
    onResizeCard: (noteId, width, height) => resized.push([noteId, width, height])
  });
  const win = dom.window;
  const originalRaf = win.requestAnimationFrame;
  const originalCancel = win.cancelAnimationFrame;
  let nextFrame = 0;
  const frames = new Map();
  const cancelled = [];
  win.requestAnimationFrame = callback => {
    const frame = ++nextFrame;
    frames.set(frame, callback);
    return frame;
  };
  win.cancelAnimationFrame = frame => { cancelled.push(frame); frames.delete(frame); };
  const flushFrame = () => {
    const callbacks = [...frames.values()];
    frames.clear();
    for (const callback of callbacks) callback(16);
  };
  const card = canvas.cardEls.get(id);
  const reads = { width: 0, height: 0 };
  const contentHeight = 420;
  Object.defineProperty(card, "offsetWidth", {
    configurable: true,
    get() {
      reads.width += 1;
      return Number.parseFloat(card.style.width) || 320;
    }
  });
  Object.defineProperty(card, "offsetHeight", {
    configurable: true,
    get() {
      reads.height += 1;
      return Math.max(contentHeight, Number.parseFloat(card.style.minHeight) || 0);
    }
  });
  const mainPin = () => pin(canvas, id);
  const assertOrigin = (label) => {
    assertNear(Number.parseFloat(mainPin().style.left), origin.x, `${label} pin x`, 1e-6);
    assertNear(Number.parseFloat(mainPin().style.top), origin.y, `${label} pin y`, 1e-6);
  };
  const pointer = (target, type, clientX, clientY, extra = {}) => target.dispatchEvent(
    new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX, clientY, ...extra }));
  try {
    canvas.sizingDirty.add(id);
    canvas.refreshGeometry();
    reads.width = 0;
    reads.height = 0;
    const handle = card.querySelector(".jn-card-resize");
    pointer(handle, "pointerdown", 100, 100);
    pointer(canvas.root, "pointermove", 130, 80);
    pointer(canvas.root, "pointermove", 150, 60);
    pointer(canvas.root, "pointermove", 160, 20);
    assert.equal(reads.width, 0, "resize moves read no card width before the frame");
    assert.equal(reads.height, 0, "resize moves read no card height before the frame");
    assert.equal(card.style.width, "380px", "requested width still previews synchronously");
    assert.equal(card.style.minHeight, "340px", "requested minimum height previews synchronously");
    assert.ok(frames.size >= 1, "one resize measurement frame is scheduled");
    flushFrame();
    assert.equal(reads.width, 1, "the frame measures width once");
    assert.equal(reads.height, 1, "the frame measures height once");
    const expectedFrame = translateForAutoOrigin({ origin, w: 380, h: contentHeight, rotation: -17 });
    assertNear(Number.parseFloat(card.style.left), expectedFrame.x, "frame positions by actual height x", 1e-6);
    assertNear(Number.parseFloat(card.style.top), expectedFrame.y, "frame positions by actual height y", 1e-6);
    assert.deepEqual(canvas.cardSizes.get(id), { w: 380, h: contentHeight });
    assertOrigin("frame");

    reads.width = 0;
    reads.height = 0;
    pointer(canvas.root, "pointermove", 200, 0);
    assert.equal(reads.width + reads.height, 0, "the next move still avoids synchronous layout reads");
    pointer(canvas.root, "pointerup", 200, 0);
    assert.equal(reads.width, 1, "pointerup settles the pending measurement once");
    assert.equal(reads.height, 1);
    assert.deepEqual(resized, [[id, 420, 320]]);
    assert.equal(card.style.width, "420px");
    assert.equal(card.style.minHeight, "320px");
    const expectedFinal = translateForAutoOrigin({ origin, w: 420, h: contentHeight, rotation: -17 });
    assertNear(Number.parseFloat(card.style.left), expectedFinal.x, "final state keeps pin x", 1e-6);
    assertNear(Number.parseFloat(card.style.top), expectedFinal.y, "final state keeps pin y", 1e-6);
    assert.deepEqual(canvas.cardSizes.get(id), { w: 420, h: contentHeight });
    assertOrigin("final");
    flushFrame();
    assert.equal(reads.width + reads.height, 2, "no stale frame re-measures after pointerup");
    assert.deepEqual(resized, [[id, 420, 320]]);

    reads.width = 0;
    reads.height = 0;
    const framesBeforeCancel = nextFrame;
    pointer(handle, "pointerdown", 200, 0);
    pointer(canvas.root, "pointermove", 150, -50);
    assert.equal(reads.width + reads.height, 0);
    assert.equal(card.style.width, "370px");
    const pendingBeforeCancel = [...frames.keys()];
    pointer(canvas.root, "pointercancel", 150, -50);
    assert.ok(pendingBeforeCancel.some(frame => cancelled.includes(frame)),
      "pointercancel cancels the pending resize measurement frame");
    assert.equal(card.style.width, "320px", "pointercancel restores the original manual width");
    assert.equal(card.style.minHeight, "260px");
    const restored = translateForAutoOrigin({ origin, w: 320, h: contentHeight, rotation: -17 });
    assertNear(Number.parseFloat(card.style.left), restored.x, "cancel restores pin x", 1e-6);
    assertNear(Number.parseFloat(card.style.top), restored.y, "cancel restores pin y", 1e-6);
    assert.deepEqual(canvas.cardSizes.get(id), { w: 320, h: contentHeight });
    assertOrigin("cancel");
    assert.deepEqual(resized, [[id, 420, 320]], "canceled resize never writes");
    const readsAfterCancel = reads.width + reads.height;
    flushFrame();
    assert.equal(reads.width + reads.height, readsAfterCancel,
      "cancelled resize frame cannot repaint or re-measure");
    assert.equal(card.style.width, "320px");
    assert.ok(nextFrame >= framesBeforeCancel);
  } finally {
    win.requestAnimationFrame = originalRaf;
    win.cancelAnimationFrame = originalCancel;
    cleanup(canvas);
  }
});

test("input invalidations coalesce into exactly one geometry update per frame", async () => {
  const note = await createNote({ body: "# Frame\n\nbody" });
  const canvas = mountCanvas([note]);
  const view = dom.window;
  const originalFrame = view.requestAnimationFrame;
  const originalCancel = view.cancelAnimationFrame;
  const originalRefresh = canvas.refreshGeometry.bind(canvas);
  const frames = [];
  let refreshes = 0;
  view.requestAnimationFrame = callback => {
    frames.push(callback);
    return frames.length;
  };
  view.cancelAnimationFrame = () => {};
  canvas.refreshGeometry = () => {
    refreshes += 1;
    return originalRefresh();
  };
  try {
    canvas.scheduleGeometry();
    canvas.scheduleGeometry();
    canvas.scheduleGeometry();
    assert.equal(frames.length, 1, "three invalidations share one frame");
    frames.shift()(16);
    assert.equal(refreshes, 1, "one geometry pass");
  } finally {
    view.requestAnimationFrame = originalFrame;
    view.cancelAnimationFrame = originalCancel;
    canvas.refreshGeometry = originalRefresh;
    cleanup(canvas);
  }
});

test("attached pins follow the resized paper while free pins stay put", async () => {
  const note = await createNote({ body: "# Pins\n\nshort" });
  const layout = structuredClone(notesStore.getLayout());
  layout.cards[note._id].anchors = {
    ...layout.cards[note._id].anchors,
    edge: { kind: "minor", x: 1, y: 0.5, createdBy: "" }
  };
  layout.pins = { free1: { noteId: "", x: 900, y: 40, isDefault: false } };
  const canvas = mountCanvas([note], layout);
  try {
    const origin = layout.cards[note._id].autoSizeOrigin;
    const freeBefore = {
      left: freePin(canvas, "free1").style.left,
      top: freePin(canvas, "free1").style.top
    };
    const minorBefore = Number.parseFloat(pin(canvas, note._id, "edge").style.top);

    const grown = { ...note, system: { ...note.system, body: "# Pins\n\n" + "x".repeat(600) } };
    canvas.update([grown], layout);
    const box = canvas.cardBox(note._id);
    assert.equal(box.w, 440);
    assertNear(Number.parseFloat(pin(canvas, note._id).style.left), origin.x, "main pin fixed");
    assertNear(Number.parseFloat(pin(canvas, note._id).style.top), origin.y, "main pin fixed");

    const expected = anchorWorld(box, layout.cards[note._id].anchors.edge);
    const minorAfter = pin(canvas, note._id, "edge");
    assertNear(Number.parseFloat(minorAfter.style.left), expected.x, "minor pin stays attached");
    assertNear(Number.parseFloat(minorAfter.style.top), expected.y, "minor pin stays attached");
    assert.notEqual(Number.parseFloat(minorAfter.style.top), minorBefore,
      "the attached pin moves naturally with the taller paper");
    assert.deepEqual({
      left: freePin(canvas, "free1").style.left,
      top: freePin(canvas, "free1").style.top
    }, freeBefore, "free pins do not move with a note");
  } finally { cleanup(canvas); }
});

test("thread endpoints refresh in the same update that finishes automatic geometry", async () => {
  const a = await createNote({ body: "# A\n\nshort", x: 10, y: 20 });
  const b = await createNote({ body: "# B\n\nother", x: 500, y: 20 });
  const linked = {
    ...a,
    system: {
      ...a.system,
      links: [{
        id: "link1", targetId: b._id,
        sourceAnchorId: "edge", targetAnchorId: MAIN_ANCHOR_ID,
        sourceSide: "right", targetSide: "left"
      }]
    }
  };
  const layout = structuredClone(notesStore.getLayout());
  layout.cards[a._id].anchors = {
    ...layout.cards[a._id].anchors,
    edge: { kind: "minor", x: 1, y: 0.5, createdBy: "" }
  };
  const canvas = mountCanvas([linked, b], layout);
  try {
    const before = canvas.root.querySelector('.jn-links g[data-id="link1"] .jn-thread-layer')?.getAttribute("d");
    assert.ok(before, "thread rendered");

    const grown = {
      ...linked,
      system: { ...linked.system, body: "# A\n\n" + "x".repeat(600) }
    };
    canvas.update([grown, b], layout);
    const after = canvas.root.querySelector('.jn-links g[data-id="link1"] .jn-thread-layer')?.getAttribute("d");
    assert.ok(after && after !== before, "thread path follows the new box in the same pass");

    const thread = canvas.threads.get("link1");
    const box = canvas.cardBox(a._id);
    const expected = anchorWorld(box, layout.cards[a._id].anchors.edge);
    assertNear(thread.start.x, expected.x, "thread start tracks the finished box");
    assertNear(thread.start.y, expected.y, "thread start tracks the finished box");
  } finally { cleanup(canvas); }
});

test("pin occlusion candidates stay local on large boards with exact rotated bounds and z order", async () => {
  const { createOcclusionIndex, cardCoversPoint } = await import("../scripts/app/canvas/pins.mjs");
  assert.equal(typeof createOcclusionIndex, "function");
  const cards = [];
  for (let gy = 0; gy < 40; gy++) {
    for (let gx = 0; gx < 40; gx++) {
      const rank = gy * 40 + gx;
      cards.push({
        id: `c${rank}`, rank,
        box: {
          x: gx * 300, y: gy * 220, w: 240, h: 140,
          rotation: rank % 7 === 0 ? 45 : rank % 5 === 0 ? -20 : 0
        }
      });
    }
  }
  const index = createOcclusionIndex(cards);
  const point = { x: 10 * 300 + 120, y: 10 * 220 + 70 };
  const centerCandidates = index.candidatesAt(point.x, point.y, -1);
  assert.ok(centerCandidates.length > 0 && centerCandidates.length < 12,
    `expected local candidates, got ${centerCandidates.length}`);
  assert.ok(centerCandidates.length < cards.length / 100,
    "large boards do not scan every card for each pin");
  const higherOnly = index.candidatesAt(point.x, point.y, 400);
  assert.ok(higherOnly.every(card => card.rank > 400), "z order filters cards at or below the owner");
  assert.ok(higherOnly.some(card => card.id === "c410"),
    "only cards above the owner rank can cover its pin");
  for (const card of centerCandidates) {
    if (card.rank > 400) assert.equal(higherOnly.some(entry => entry.id === card.id), true);
  }
  for (let sample = 0; sample < 20; sample++) {
    const x = (sample * 577) % 12000, y = (sample * 383) % 8800;
    const minRank = sample * 51;
    const brute = cards.filter(card =>
      card.rank > minRank
      && Math.abs(x - (card.box.x + card.box.w / 2))
        <= card.box.w / 2 * Math.abs(Math.cos(card.box.rotation * Math.PI / 180))
          + card.box.h / 2 * Math.abs(Math.sin(card.box.rotation * Math.PI / 180))
      && Math.abs(y - (card.box.y + card.box.h / 2))
        <= card.box.w / 2 * Math.abs(Math.sin(card.box.rotation * Math.PI / 180))
          + card.box.h / 2 * Math.abs(Math.cos(card.box.rotation * Math.PI / 180))
    ).map(card => card.id).sort();
    const actual = index.candidatesAt(x, y, minRank).map(card => card.id).sort();
    assert.deepEqual(actual, brute, `candidate AABB/set parity at ${x},${y}`);
  }

  const rotated = createOcclusionIndex([{
    id: "rotated", rank: 1, box: { x: -100, y: -50, w: 200, h: 100, rotation: 45 }
  }]);
  const aabbButOutside = rotated.candidatesAt(100, 100, 0);
  assert.equal(aabbButOutside.length, 1, "broadphase keeps a candidate inside the rotated AABB");
  assert.equal(cardCoversPoint(aabbButOutside[0], 100, 100), false,
    "exact rotated containment rejects an AABB-only candidate");
  assert.equal(cardCoversPoint(aabbButOutside[0], 0, 0), true);
});

test("occlusion index sends unsafe integer grid bounds to overflow instead of hanging", async () => {
  const { createOcclusionIndex } = await import("../scripts/app/canvas/pins.mjs");
  const index = createOcclusionIndex([
    { id: "huge-positive", rank: 1, box: { x: 1e24, y: 1e24, w: 100, h: 100, rotation: 0 } },
    { id: "huge-negative", rank: 2, box: { x: -1e24, y: -1e24, w: 100, h: 100, rotation: 0 } },
    { id: "normal", rank: 3, box: { x: 10, y: 10, w: 200, h: 100, rotation: 0 } }
  ]);
  assert.equal(index.size, 3);
  const hugeCandidates = index.candidatesAt(1e24 + 50, 1e24 + 50, 0);
  assert.ok(hugeCandidates.some(card => card.id === "huge-positive"),
    "unsafe bounds remain queryable through the overflow list");
  const normalCandidates = index.candidatesAt(20, 20, 0);
  assert.ok(normalCandidates.some(card => card.id === "normal"));
  const safeQuery = index.candidatesAt(1e24, 1e24, -1);
  assert.ok(Array.isArray(safeQuery));
});

test("card CSS has no width/height/pin/thread resize transitions", () => {
  const css = manifestCss;
  const blocks = [...css.matchAll(/([^{}]*\.jn-card[^{}]*)\{([^}]*)\}/g)]
    .filter(match => !match[1].includes(".jn-card-resize"));
  for (const [, selector, body] of blocks) {
    const transitions = [...body.matchAll(/transition\s*:\s*([^;]+);/g)].map(match => match[1]);
    for (const value of transitions) {
      if (/^none\b/.test(value.trim())) continue;
      assert.doesNotMatch(value, /\b(width|height|left|top|transform)\b/,
        `manifest ${selector.trim()} must not animate geometry`);
    }
  }
  assert.match(css, /\.jn-card\s*\{[^}]*transition:\s*none/s);
  assert.match(css, /\.jn-canvas \.jn-card\s*\{[^}]*transition:\s*none/s);
  assert.match(css, /\.jn-card-paper\s*\{[^}]*overflow-wrap:\s*anywhere/s);
  const paper = css.match(/\.jn-card-paper\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.doesNotMatch(paper, /(?:max-height|overflow\s*:\s*hidden)/,
    "manual overflow grows vertically instead of clipping");
  assert.match(css,
    /\.jn-card-profile \.jn-note-body img\.jn-profile-portrait\s*\{[^}]*max-height:\s*220px[^}]*\}/s);
  assert.match(css, /\.jn-note-body img\s*\{[^}]*object-fit:\s*contain/s);
  assert.match(css, /\.jn-note-body pre\s*\{[^}]*overflow-x:\s*auto/s);
  assert.match(css, /\.jn-note-body table\s*\{[^}]*overflow-x:\s*auto/s);
});
