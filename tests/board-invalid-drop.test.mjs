import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { installFoundry, makeUser } from "./fake-foundry.mjs";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter"
]) globalThis[key] = dom.window[key];
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.CSS = { escape: value => String(value).replace(/[^a-zA-Z0-9_-]/g, char => `\\${char}`) };
const gm = makeUser("BoardDropGM000001", { isGM: true });
installFoundry({ user: gm, users: [gm] });
const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");
const { planLayoutMotion } = await import("../scripts/visual-boards.mjs");

const pointer = (target, type, x, y, extra = {}) => {
  const event = new dom.window.MouseEvent(type, {
    bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y, ...extra
  });
  target.dispatchEvent(event);
  return event;
};
const note = id => ({
  _id: id, name: id,
  system: {
    style: "sticky", authorId: gm.id, blocks: [], links: [],
    attachment: { mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "enamel" }
  }
});
const boardA = { x: 0, y: 0, width: 1200, height: 900, name: "A", createdBy: gm.id };
const boardB = { x: 1400, y: 0, width: 1200, height: 900, name: "B", createdBy: gm.id };
const card = (x, y, overrides = {}) => ({
  x, y, rotation: 0,
  sizing: { mode: "manual", width: 500, minHeight: 120 },
  anchors: { main: { kind: "main", x: 0.5, y: 0, createdBy: gm.id } },
  autoSizeOrigin: { x: x + 250, y },
  boardId: "a",
  ...overrides
});

function mount({ cards, boards = { a: boardA, b: boardB }, callbacks = {} }) {
  const writes = [];
  const canvas = new JournalCanvas({
    onSelectNote() {},
    onLayoutMotion(motions) { writes.push(motions); return true; },
    ...callbacks
  });
  document.body.append(canvas.root);
  canvas.pinsEnabled = true;
  canvas.update(Object.keys(cards).map(note), {
    subBoards: structuredClone(boards),
    cards: structuredClone(cards),
    labels: {}, pins: {}, pinLinks: {}
  });
  canvas.hasCentered = true;
  canvas.view = { x: 0, y: 0, k: 1 };
  canvas.refreshGeometry();
  return {
    canvas, writes,
    cleanup() { canvas.disconnectGeometry(); canvas.root.remove(); }
  };
}

test("assigned note drags show an immediate red outline on the desk and clear across valid destinations", () => {
  {
    const { canvas, writes, cleanup } = mount({
      cards: { n: card(700, 100, { rotation: 24 }) }
    });
    const cardEl = canvas.cardEls.get("n");
    try {
      // Cursor is on the desk while the stored main pin plus delta is still on board A.
      pointer(cardEl, "pointerdown", 1180, 150);
      pointer(canvas.root, "pointermove", 1280, 150);
      assert.equal(cardEl.classList.contains("jn-board-invalid"), false,
        "a cursor on the desk does not invalidate a note whose stored main pin stays on its board");
      assert.equal(writes.length, 0, "preview movement never writes");
      pointer(canvas.root, "pointerup", 1280, 150);
      assert.equal(writes.length, 1, "a valid drop submits once");
      assert.equal(cardEl.classList.contains("jn-board-invalid"), false);
      const plan = planLayoutMotion(canvas.layout, writes[0]);
      assert.equal(plan.patch["cards.n.boardId"], undefined, "staying inside the current board keeps membership");
      assert.ok(writes[0].some(motion => motion.kind === "cards" && motion.id === "n" && motion.x === 800));
    } finally { cleanup(); }
  }
  {
    const { canvas, writes, cleanup } = mount({ cards: { n: card(700, 100) } });
    const cardEl = canvas.cardEls.get("n");
    try {
      // Cursor stays on board A while the stored main pin plus delta leaves its cork.
      pointer(cardEl, "pointerdown", 720, 150);
      pointer(canvas.root, "pointermove", 970, 150);
      assert.equal(cardEl.classList.contains("jn-board-invalid"), true,
        "the stored main pin plus delta, not the cursor, decides an invalid desk drop");
      assert.equal(writes.length, 0);
      pointer(canvas.root, "pointerup", 970, 150);
      assert.equal(writes.length, 0, "an invalid drop never writes");
      assert.equal(cardEl.classList.contains("jn-board-invalid"), false, "release clears the red outline");
    } finally { cleanup(); }
  }
  {
    const { canvas, writes, cleanup } = mount({
      cards: { n: card(100, 100, { autoSizeOrigin: { x: 350, y: 100 } }) }
    });
    const cardEl = canvas.cardEls.get("n");
    try {
      pointer(cardEl, "pointerdown", 150, 150);
      pointer(canvas.root, "pointermove", 1100, 150);
      assert.equal(cardEl.classList.contains("jn-board-invalid"), true, "A to desk is invalid immediately");
      assert.equal(writes.length, 0);
      pointer(canvas.root, "pointermove", 1400, 150);
      assert.equal(cardEl.classList.contains("jn-board-invalid"), false,
        "moving from the desk onto valid board B clears the outline before release");
      assert.equal(writes.length, 0, "preview movement never writes even across boards");
      pointer(canvas.root, "pointerup", 1400, 150);
      assert.equal(writes.length, 1, "A to desk to B submits one valid drop");
      const plan = planLayoutMotion(canvas.layout, writes[0]);
      assert.equal(plan.patch["cards.n.boardId"], "b");
      assert.equal(plan.patch["cards.n.autoSizeOrigin"].x, 350 + 1250);
    } finally { cleanup(); }
  }
  {
    const { canvas, writes, cleanup } = mount({ cards: { n: card(100, 100) } });
    const cardEl = canvas.cardEls.get("n");
    try {
      const before = { left: cardEl.style.left, top: cardEl.style.top };
      pointer(cardEl, "pointerdown", 150, 150);
      pointer(canvas.root, "pointermove", 1100, 150);
      assert.equal(cardEl.classList.contains("jn-board-invalid"), true);
      assert.equal(canvas.input.cancelActiveGesture(), true);
      assert.equal(cardEl.classList.contains("jn-board-invalid"), false, "cancellation clears the outline");
      assert.ok(cardEl.style.left === before.left && cardEl.style.top === before.top);
      assert.equal(writes.length, 0);

      pointer(cardEl, "pointerdown", 150, 150);
      pointer(canvas.root, "pointermove", 1100, 150);
      assert.equal(cardEl.classList.contains("jn-board-invalid"), true);
      canvas.root.dispatchEvent(new dom.window.Event("lostpointercapture", { bubbles: true }));
      assert.equal(cardEl.classList.contains("jn-board-invalid"), false, "lost capture clears the outline");
      assert.ok(cardEl.style.left === before.left && cardEl.style.top === before.top);
      assert.equal(writes.length, 0);
    } finally { cleanup(); }
  }
});

test("owner-pin and grouped drags share the desk outline and clear it on valid handoff or merge", () => {
  {
    const { canvas, writes, cleanup } = mount({
      cards: { n: card(200, 200, { autoSizeOrigin: { x: 450, y: 200 } }) }
    });
    const cardEl = canvas.cardEls.get("n");
    const pin = canvas.pinLayer.querySelector('[data-pin-ref="n:n:main"]');
    assert.ok(pin);
    try {
      pointer(pin, "pointerdown", 0, 0);
      pointer(pin, "pointerup", 0, 0);
      pointer(pin, "pointerdown", 0, 0);
      pointer(canvas.root, "pointermove", 850, 0);
      assert.equal(cardEl.classList.contains("jn-board-invalid"), true,
        "dragging an owner pin onto the desk outlines its note immediately");
      assert.equal(writes.length, 0);
      pointer(canvas.root, "pointermove", 1150, 0);
      assert.equal(cardEl.classList.contains("jn-board-invalid"), false,
        "handing the owner pin to valid board B clears the outline");
      pointer(canvas.root, "pointerup", 1150, 0);
      assert.equal(writes.length, 1, "an owner-pin drop submits once");
      assert.equal(planLayoutMotion(canvas.layout, writes[0]).patch["cards.n.boardId"], "b");
    } finally { cleanup(); }
  }
  {
    const { canvas, writes, cleanup } = mount({
      cards: {
        n1: card(190, 200, { sizing: { mode: "manual", width: 220, minHeight: 120 },
          autoSizeOrigin: { x: 300, y: 200 } }),
        n2: card(990, 200, { sizing: { mode: "manual", width: 220, minHeight: 120 },
          autoSizeOrigin: { x: 1100, y: 200 } })
      }
    });
    const first = canvas.cardEls.get("n1"), second = canvas.cardEls.get("n2");
    try {
      canvas.selection.setSelection(["n1", "n2"], "n1");
      pointer(first, "pointerdown", 0, 0);
      pointer(canvas.root, "pointermove", 200, 0);
      assert.equal(first.classList.contains("jn-board-invalid"), true);
      assert.equal(second.classList.contains("jn-board-invalid"), true,
        "a rejected group drop outlines every dragged note in the group");
      assert.equal(writes.length, 0);
      pointer(canvas.root, "pointermove", 1300, 0);
      assert.equal(first.classList.contains("jn-board-invalid"), false);
      assert.equal(second.classList.contains("jn-board-invalid"), false);
      pointer(canvas.root, "pointerup", 1300, 0);
      assert.equal(writes.length, 1, "a valid group drop submits once");
      const plan = planLayoutMotion(canvas.layout, writes[0]);
      assert.equal(plan.patch["cards.n1.boardId"], "b");
      assert.equal(plan.patch["cards.n2.boardId"], "b");
    } finally { cleanup(); }
  }
  {
    const { canvas, writes, cleanup } = mount({
      cards: {
        n1: card(60, 200, { sizing: { mode: "manual", width: 220, minHeight: 120 },
          autoSizeOrigin: { x: 170, y: 200 } }),
        n2: card(800, 200, { sizing: { mode: "manual", width: 220, minHeight: 120 },
          autoSizeOrigin: { x: 910, y: 200 } })
      },
      callbacks: { onBoardPinAction: () => true }
    });
    const cardEl = canvas.cardEls.get("n1");
    const source = "n:n1:main", target = "n:n2:main";
    const sourcePin = canvas.pinLayer.querySelector(`[data-pin-ref="${source}"]`);
    const targetPin = canvas.pinLayer.querySelector(`[data-pin-ref="${target}"]`);
    assert.ok(sourcePin && targetPin);
    try {
      canvas.setSelectionMode({ mode: "pins", excludeMainPins: false });
      pointer(sourcePin, "pointerdown", -220, 0);
      pointer(canvas.root, "pointermove", 910, 0);
      assert.equal(cardEl.classList.contains("jn-board-invalid"), true,
        "a pins-only group drag outlines its dragged owner over the desk");
      pointer(canvas.root, "pointermove", 910, 200);
      assert.equal(cardEl.classList.contains("jn-board-invalid"), false,
        "hovering a merge target rolls back and clears the outline");
      pointer(canvas.root, "pointercancel", 910, 200);
      assert.equal(cardEl.classList.contains("jn-board-invalid"), false);
      assert.equal(writes.length, 0);
    } finally { cleanup(); }
  }
});
