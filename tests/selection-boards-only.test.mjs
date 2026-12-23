import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter"
]) if (dom.window[key]) globalThis[key] = dom.window[key];
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const gm = makeUser("BoardsOnlyGM0001", { isGM: true, name: "GM" });
const env = installFoundry({ user: gm, users: [gm] });
await makeContainers(env);
const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");

const NOTE_SKIN = { style: "sticky", authorId: gm.id, blocks: [], links: [], attachment: {} };
const note = {
  _id: "boardNote0000001",
  name: "boardNote",
  system: { ...structuredClone(NOTE_SKIN), attachment: { mainPinEnabled: true, pinStyle: "enamel" } }
};
const layout = {
  subBoards: {
    board: { x: 0, y: 0, width: 1200, height: 900, name: "Board", createdBy: gm.id }
  },
  cards: {
    [note._id]: {
      x: 200, y: 200, width: 200, height: 100, rotation: 0,
      sizing: { mode: "manual", width: 200, minHeight: 100 },
      anchors: { main: { kind: "main", x: 0.5, y: 0, createdBy: gm.id } }
    }
  },
  labels: {},
  pins: { free: { noteId: "", x: 600, y: 400, isDefault: false, createdBy: gm.id } },
  pinLinks: {}
};
const event = (target, type, x, y, options = {}) => target.dispatchEvent(
  new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, ...options })
);
const click = (target, x, y, options = {}) => {
  event(target, "pointerdown", x, y, options);
  event(target, "pointerup", x, y, options);
  event(target, "click", x, y, options);
};
const mount = () => {
  const canvas = new JournalCanvas({ onSelectNote() {} });
  document.body.append(canvas.root);
  canvas.pinsEnabled = true;
  canvas.root.getBoundingClientRect = () => ({
    left: 0, top: 0, width: 1200, height: 900, right: 1200, bottom: 900, x: 0, y: 0
  });
  canvas.update([note], layout);
  canvas.view = { x: 0, y: 0, k: 1 };
  canvas.refreshGeometry();
  return canvas;
};

test("Boards only restricts clicks and box selection to visual boards", () => {
  const canvas = mount();
  try {
    const board = canvas.visualBoards.elements.get("board");
    assert.ok(board);
    const card = canvas.cardEls.get(note._id);
    const pin = canvas.pinLayer.querySelector('[data-pin-ref="p:free"]');
    assert.ok(card && pin);

    // Setup leaves normal object selection intact.
    click(card, 300, 250);
    assert.deepEqual(canvas.getSelectedNoteIds(), [note._id]);

    canvas.setSelectionMode({ mode: "all", excludeMainPins: false, selectBoardsOnly: true });
    assert.equal(canvas.selectBoardsOnly, true);
    assert.deepEqual(canvas.getSelectedNoteIds(), [], "entering Boards only clears object selections");
    assert.equal(canvas.getSelectedPinRefs().length, 0);

    // Clicking objects selects the board beneath them, never the object.
    click(card, 300, 250);
    assert.equal(canvas.visualBoards.selectedId, "board");
    assert.deepEqual(canvas.getSelectedNoteIds(), [], "a note click never selects the note");
    assert.equal(canvas.getSelectedPinRefs().length, 0, "a pin click never selects the pin");
    assert.equal(board.classList.contains("jn-board-selected"), true);

    click(pin, 600, 400);
    assert.equal(canvas.visualBoards.selectedId, "board");
    assert.equal(canvas.getSelectedPinRefs().length, 0);
    assert.equal(canvas.pinInteraction, null, "a pin click cannot arm a link thread");

    // Box drag on empty area selects nothing.
    event(canvas.root, "pointerdown", 100, 100);
    event(canvas.root, "pointermove", 1000, 800);
    event(canvas.root, "pointerup", 1000, 800);
    assert.deepEqual(canvas.getSelectedNoteIds(), []);
    assert.equal(canvas.getSelectedPinRefs().length, 0);

    // The frame still selects the board and can be dragged.
    const frame = board.querySelector("[data-board-move]");
    click(frame, 10, 10);
    assert.equal(canvas.visualBoards.selectedId, "board");

    // Clicking empty desk clears the board selection.
    click(canvas.root, 1500, 300);
    assert.equal(canvas.visualBoards.selectedId, null);
    assert.equal(board.classList.contains("jn-board-selected"), false);

    // Turning the filter off restores ordinary note selection.
    canvas.setSelectionMode({ mode: "all", excludeMainPins: false, selectBoardsOnly: false });
    click(card, 300, 250);
    assert.deepEqual(canvas.getSelectedNoteIds(), [note._id]);
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});
