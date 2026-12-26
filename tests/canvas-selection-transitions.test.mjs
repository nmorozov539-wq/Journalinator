/**
 * Round 42 characterization: canvas selection ownership and transitions.
 *
 * Covers card press promotion vs click/toggle release, drag threshold and cancellation, mixed
 * note/pin/link additive selection, stale selection pruning on document updates and Pins-only
 * click/additive primary semantics while the selection state transitions live in one controller.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import showdown from "showdown";

const dom = new JSDOM("<!doctype html><body></body>", {
  pretendToBeVisual: true, url: "http://localhost/"
});
for (const key of [
  "document", "window", "Node", "HTMLElement", "SVGElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter"
]) {
  if (dom.window[key]) globalThis[key] = dom.window[key];
}
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.sessionStorage = dom.window.sessionStorage;
globalThis.showdown = showdown;

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const gm = makeUser("SelectionGM00001", { isGM: true, name: "GM" });
const env = installFoundry({ user: gm, users: [gm] });
await makeContainers(env);
await game.settings.set("fvtt-journalinator", "allowPlayersEditMainDesk", true);
const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");

const NOTE_SKIN = { style: "sticky", authorId: gm.id, blocks: [], links: [], attachment: {} };
const makeNote = (id, links = []) => ({
  _id: id,
  name: id,
  system: {
    ...structuredClone(NOTE_SKIN),
    links: structuredClone(links),
    attachment: { mainPinEnabled: true, pinStyle: "enamel" }
  }
});
const manualCard = (id, x, y, anchors) => ({
  x, y, rotation: 0,
  sizing: { mode: "manual", width: 200, minHeight: 100 },
  anchors
});
const mainAnchor = () => ({ kind: "main", x: 0.5, y: 0, createdBy: gm.id });

const a = makeNote("selNoteA00000001", [{
  id: "noteWire", targetId: "selNoteB00000001",
  sourceAnchorId: "main", targetAnchorId: "main"
}]);
const b = makeNote("selNoteB00000001");
const c = makeNote("selNoteC00000001");
const notes = [a, b, c];
const makeLayout = () => ({
  cards: {
    [a._id]: manualCard(a._id, 100, 100, { main: mainAnchor() }),
    [b._id]: manualCard(b._id, 400, 100, { main: mainAnchor() }),
    [c._id]: manualCard(c._id, 700, 100, { main: mainAnchor() })
  },
  labels: {
    loose: { text: "Loose", noteId: "", x: 100, y: 400, size: 14, color: "", stamp: "" },
    stamp: {
      noteId: a._id, stamp: "compass", corner: "bottom-right",
      text: "", x: 0, y: 0, size: 12, color: ""
    }
  },
  pins: {
    owned: { noteId: a._id, x: 0.8, y: 0.2, isDefault: false },
    free: { noteId: "", x: 900, y: 400, isDefault: false }
  },
  pinLinks: {
    pinWire: { source: "p:free", target: `n:${a._id}:main` }
  }
});

const event = (target, type, x = 0, y = 0, options = {}) => target.dispatchEvent(
  new MouseEvent(type, {
    bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, ...options
  })
);

function mount(callbacks = {}) {
  const canvas = new JournalCanvas({ onSelectNote() {}, ...callbacks });
  document.body.append(canvas.root);
  canvas.pinsEnabled = true;
  canvas.root.getBoundingClientRect = () => ({
    left: 0, top: 0, width: 1200, height: 800, right: 1200, bottom: 800, x: 0, y: 0
  });
  return canvas;
}

function prepare(callbacks = {}) {
  const canvas = mount(callbacks);
  const layout = makeLayout();
  canvas.update(notes, layout);
  canvas.view = { x: 0, y: 0, k: 1 };
  canvas.refreshGeometry();
  return { canvas, layout };
}

const cleanup = canvas => {
  canvas.disconnectGeometry();
  canvas.root.remove();
};

test("card press clears mixed link/label/pin selection and a click resolves the promoted note", () => {
  const selections = [];
  const { canvas } = prepare({ onSelectNote: id => selections.push(id) });
  try {
    canvas.selection.setSelection([], null, ["stamp"], ["p:free"], ["noteWire", "pinWire"]);
    assert.equal(canvas.selectedLinkId, null,
      "a mixed selection keeps link ids without promoting a single-link inspector");
    assert.deepEqual([...canvas.selectedLinkIds].sort(), ["noteWire", "pinWire"]);
    assert.deepEqual(canvas.getSelectedPinRefs(), ["p:free"]);
    assert.deepEqual(canvas.getSelectedLabelIds(), ["stamp"]);

    const cardA = canvas.cardEls.get(a._id);
    const cardB = canvas.cardEls.get(b._id);
    selections.length = 0;
    event(cardB, "pointerdown", 420, 120);
    assert.deepEqual([...canvas.selectedNoteIds], [b._id]);
    assert.equal(canvas.selectedNoteId, b._id);
    assert.equal(canvas.selectedLinkId, null);
    assert.equal(canvas.selectedLinkIds.size, 0, "the press drops incompatible selected links");
    assert.deepEqual(canvas.getSelectedPinRefs(), []);
    assert.deepEqual(canvas.getSelectedLabelIds(), []);
    assert.equal(cardB.classList.contains("selected"), true);
    assert.equal(cardA.classList.contains("selected"), false);
    assert.deepEqual(selections, [b._id], "press promotion reports the new primary note");
    selections.length = 0;

    event(canvas.root, "pointerup", 420, 120);
    assert.deepEqual([...canvas.selectedNoteIds], [b._id]);
    assert.equal(canvas.selectedNoteId, b._id);
    assert.deepEqual(selections, [b._id], "the click resolves the selection through one callback");
  } finally {
    cleanup(canvas);
  }
});

test("unselected card drag promotes immediately, threshold separates clicks, cancellation keeps selection", () => {
  const writes = [];
  const selections = [];
  const { canvas } = prepare({
    onSelectNote: id => selections.push(id),
    onLayoutMotion: motions => { writes.push(motions); return true; }
  });
  try {
    const cardA = canvas.cardEls.get(a._id);
    const cardB = canvas.cardEls.get(b._id);
    event(cardA, "pointerdown", 120, 120);
    event(canvas.root, "pointerup", 120, 120);
    assert.deepEqual([...canvas.selectedNoteIds], [a._id]);
    selections.length = 0;

    event(cardB, "pointerdown", 420, 120);
    assert.deepEqual([...canvas.selectedNoteIds], [b._id], "the press promotes before movement");
    event(canvas.root, "pointermove", 423, 121);
    event(canvas.root, "pointerup", 423, 121);
    assert.equal(writes.length, 0, "a sub-threshold press is a click and never writes");
    assert.deepEqual([...canvas.selectedNoteIds], [b._id]);
    assert.deepEqual(selections, [b._id, b._id],
      "click release resolves the press promotion through the normal selection path");
    selections.length = 0;

    event(cardA, "pointerdown", 120, 120);
    assert.deepEqual([...canvas.selectedNoteIds], [a._id]);
    event(canvas.root, "pointermove", 180, 150);
    assert.equal(canvas.input.hasActiveGesture(), true);
    event(canvas.root, "pointercancel", 180, 150);
    assert.equal(canvas.input.hasActiveGesture(), false);
    assert.equal(writes.length, 0, "cancellation restores the preview without a write");
    assert.deepEqual([...canvas.selectedNoteIds], [a._id],
      "the press selection survives pointer cancellation");
    assert.equal(cardA.classList.contains("selected"), true);
    assert.equal(cardB.classList.contains("selected"), false);
    event(canvas.root, "pointerup", 180, 150);
    assert.equal(writes.length, 0, "a release after cancellation never commits");
  } finally {
    cleanup(canvas);
  }
});

test("link clicks preserve mixed note/pin selection additively and double-click clears only links", () => {
  const deletes = [];
  const { canvas } = prepare({
    onDeleteLink: (sourceId, id) => deletes.push([sourceId, id])
  });
  try {
    const linkHit = canvas.root.querySelector('.jn-link-hit[data-id="noteWire"]');
    assert.ok(linkHit);
    canvas.selection.setSelection([a._id], a._id, [], ["p:free"], []);
    canvas.lastLinkClick = null;
    event(linkHit, "pointerdown", 600, 400, { ctrlKey: true });
    event(canvas.root, "pointerup", 600, 400, { ctrlKey: true });
    assert.deepEqual([...canvas.selectedNoteIds], [a._id]);
    assert.deepEqual(canvas.getSelectedPinRefs(), ["p:free"]);
    assert.equal(canvas.selectedLinkIds.has("noteWire"), true);
    assert.equal(canvas.selectedLinkId, null);

    canvas.lastLinkClick = null;
    event(linkHit, "pointerdown", 600, 400, { ctrlKey: true });
    event(canvas.root, "pointerup", 600, 400, { ctrlKey: true });
    assert.equal(canvas.selectedLinkIds.size, 0, "the second additive click toggles the link off");
    assert.deepEqual([...canvas.selectedNoteIds], [a._id]);
    assert.deepEqual(canvas.getSelectedPinRefs(), ["p:free"]);

    canvas.lastLinkClick = null;
    event(linkHit, "pointerdown", 600, 400);
    event(canvas.root, "pointerup", 600, 400);
    assert.equal(canvas.selectedLinkId, "noteWire");
    assert.deepEqual([...canvas.selectedLinkIds], ["noteWire"]);
    assert.deepEqual([...canvas.selectedNoteIds], []);
    assert.deepEqual(canvas.getSelectedPinRefs(), []);

    event(linkHit, "pointerdown", 600, 400);
    event(canvas.root, "pointerup", 600, 400);
    assert.deepEqual(deletes, [[a._id, "noteWire"]]);
    assert.equal(canvas.selectedLinkId, null);
    assert.equal(canvas.selectedLinkIds.size, 0);
  } finally {
    cleanup(canvas);
  }
});

test("removed notes, labels, pins and links prune stale selections on update", () => {
  const { canvas, layout } = prepare();
  try {
    canvas.selection.setSelection(
      [a._id, b._id], b._id, ["stamp", "loose"], ["p:free"], ["noteWire", "pinWire"]
    );
    assert.equal(canvas.selectedNoteId, b._id);

    const withoutB = structuredClone(layout);
    delete withoutB.cards[b._id];
    delete withoutB.pins.free;
    delete withoutB.pins.owned;
    withoutB.labels = {};
    withoutB.pinLinks = {};
    const noteAWithoutLinks = { ...a, system: { ...a.system, links: [] } };
    canvas.update([noteAWithoutLinks, c], withoutB);
    assert.deepEqual([...canvas.selectedNoteIds], [a._id], "only the surviving selected note remains");
    assert.equal(canvas.selectedNoteId, null, "a removed primary note is cleared");
    assert.deepEqual(canvas.getSelectedLabelIds(), []);
    assert.deepEqual(canvas.getSelectedPinRefs(), []);
    assert.deepEqual([...canvas.selectedLinkIds], []);
    assert.equal(canvas.selectedLinkId, null);
    assert.equal(canvas.cardEls.get(a._id).classList.contains("selected"), true);

    canvas.update(notes, layout);
    canvas.selection.setSelection([], null, [], [], ["noteWire"]);
    assert.equal(canvas.selectedLinkId, "noteWire");
    canvas.update([noteAWithoutLinks, b, c], layout);
    assert.equal(canvas.selectedLinkId, null);
    assert.equal(canvas.selectedLinkIds.size, 0, "a removed single link is pruned from selection");

    canvas.update(notes, layout);
    canvas.selection.setSelectedPin("p:free");
    assert.equal(canvas.selectedPinRef, "p:free");
    const withoutFree = structuredClone(layout);
    delete withoutFree.pins.free;
    delete withoutFree.pinLinks.pinWire;
    canvas.update(notes, withoutFree);
    assert.equal(canvas.selectedPinRef, null, "a removed selected pin clears its legacy primary");
  } finally {
    cleanup(canvas);
  }
});

test("pins-only clicks keep additive primary semantics and explicit clearing", () => {
  const { canvas } = prepare();
  try {
    canvas.setSelectionMode({ mode: "pins", excludeMainPins: false });
    const free = canvas.pinLayer.querySelector('[data-pin-ref="p:free"]');
    const owned = canvas.pinLayer.querySelector('[data-pin-ref="p:owned"]');
    assert.ok(free && owned);

    event(free, "pointerdown", 900, 400);
    event(free, "pointerup", 900, 400);
    assert.deepEqual(canvas.getSelectedPinRefs(), ["p:free"]);
    assert.equal(canvas.selectedPinRef, "p:free");

    event(owned, "pointerdown", 260, 120, { ctrlKey: true });
    event(owned, "pointerup", 260, 120, { ctrlKey: true });
    assert.deepEqual(canvas.getSelectedPinRefs().sort(), ["p:free", "p:owned"].sort());
    assert.equal(canvas.selectedPinRef, "p:owned");

    event(owned, "pointerdown", 260, 120, { ctrlKey: true });
    event(owned, "pointerup", 260, 120, { ctrlKey: true });
    assert.deepEqual(canvas.getSelectedPinRefs(), ["p:free"]);
    assert.equal(canvas.selectedPinRef, "p:free");

    canvas.selection.clearPinSelection();
    assert.deepEqual(canvas.getSelectedPinRefs(), []);
    assert.equal(canvas.selectedPinRef, null);
  } finally {
    cleanup(canvas);
  }
});
