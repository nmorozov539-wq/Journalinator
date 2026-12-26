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

const gm = makeUser("MotionNoticeGM0001", { isGM: true, name: "GM" });
const env = installFoundry({ user: gm, users: [gm] });
foundry.applications = { api: { DialogV2: { confirm: async () => true, prompt: async () => null, wait: async () => null } } };
const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");
const { createUndoController } = await import("../scripts/app/journal-app/undo.mjs");
const { createActionRegistry } = await import("../scripts/app/actions/registry.mjs");
const { createActionDispatcher } = await import("../scripts/app/actions/dispatcher.mjs");
const { DEFAULT_BINDING_ACTIONS } = await import("../scripts/app/actions/keybindings.mjs");
const { layoutMotionRejectionReason } = await import("../scripts/visual-boards.mjs");
const { motionRejectionNoticeKey } = await import("../scripts/app/canvas/motion-notices.mjs");

const pointer = (target, type, x, y) => target.dispatchEvent(new dom.window.MouseEvent(type, {
  bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y
}));
const note = id => ({
  _id: id, name: id,
  system: {
    style: "sticky", authorId: gm.id, blocks: [], links: [],
    attachment: { mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "enamel" }
  }
});
const boardA = { x: 0, y: 0, width: 1200, height: 900, name: "A", createdBy: gm.id };
const card = (x, y, overrides = {}) => ({
  x, y, rotation: 0,
  sizing: { mode: "manual", width: 500, minHeight: 120 },
  anchors: { main: { kind: "main", x: 0.5, y: 0, createdBy: gm.id } },
  autoSizeOrigin: { x: x + 250, y },
  boardId: "a",
  ...overrides
});

function mount(cards, callbacks = {}) {
  const writes = [];
  const canvas = new JournalCanvas({
    onSelectNote() {},
    onLayoutMotion(motions) { writes.push(motions); return true; },
    ...callbacks
  });
  document.body.append(canvas.root);
  canvas.pinsEnabled = true;
  canvas.update(Object.keys(cards).map(note), {
    subBoards: { a: structuredClone(boardA) },
    cards: structuredClone(cards),
    labels: {}, pins: {}, pinLinks: {}
  });
  canvas.hasCentered = true;
  canvas.view = { x: 0, y: 0, k: 1 };
  canvas.refreshGeometry();
  return { canvas, writes, cleanup() { canvas.disconnectGeometry(); canvas.root.remove(); } };
}

const lastWarning = () => env.notifications.at(-1)?.[1];

test("layout motion rejection reasons distinguish stale and off-board drops", () => {
  const layout = {
    subBoards: { a: boardA },
    cards: { n: card(700, 100) },
    labels: {}, pins: {}
  };
  const motion = {
    kind: "cards", id: "n", x: 1800, y: 100,
    expected: { x: 700, y: 100, boardId: "a", origin: { x: 950, y: 100 } }
  };
  assert.equal(layoutMotionRejectionReason(layout, [motion]), "offBoard");
  assert.equal(layoutMotionRejectionReason({
    ...layout, cards: { n: { ...layout.cards.n, x: 710 } }
  }, [motion]), "stale");
  assert.equal(layoutMotionRejectionReason(layout, [{
    ...motion, x: 750
  }]), null);
  assert.equal(motionRejectionNoticeKey("cards", "offBoard"), "JN.Note.MoveOffBoard");
  assert.equal(motionRejectionNoticeKey("pins", "stale"), "JN.Pin.MoveStale");
  assert.equal(motionRejectionNoticeKey("labels", "locked"), "JN.Label.MoveLocked");
});

test("dropping a note off the cork explains the placement refusal", () => {
  const { canvas, writes, cleanup } = mount({ n: card(700, 100) });
  const cardEl = canvas.cardEls.get("n");
  try {
    pointer(cardEl, "pointerdown", 720, 150);
    pointer(canvas.root, "pointermove", 970, 150);
    pointer(canvas.root, "pointerup", 970, 150);
    assert.equal(writes.length, 0);
    assert.equal(lastWarning(), game.i18n.localize("JN.Note.MoveOffBoard"));
    assert.match(lastWarning(), /cork/i);
  } finally { cleanup(); }
});

test("a note changed while dragging explains the stale refusal", () => {
  const { canvas, writes, cleanup } = mount({ n: card(700, 100) });
  const cardEl = canvas.cardEls.get("n");
  try {
    pointer(cardEl, "pointerdown", 720, 150);
    pointer(canvas.root, "pointermove", 800, 150);
    canvas.layout.cards.n.x += 25;
    pointer(canvas.root, "pointerup", 800, 150);
    assert.equal(writes.length, 0);
    assert.equal(lastWarning(), game.i18n.localize("JN.Note.MoveStale"));
    assert.match(lastWarning(), /changed/i);
  } finally { cleanup(); }
});

test("deleting an occupied board warns that notes are still on it", async () => {
  const { canvas, cleanup } = mount({ n: card(300, 300) });
  const host = document.createElement("div");
  document.body.append(host);
  host.append(canvas.root);
  const controller = createUndoController({
    element: host,
    _currentView: () => "shared",
    _sharedCanvas: () => canvas,
    _privateWorkspace: () => null,
    _noteLocked: () => false,
    _warnReadOnly: () => assert.fail("unexpected read-only warning"),
    _warnIncompatible: () => assert.fail("unexpected incompatible warning"),
    _warnLocked: () => assert.fail("unexpected lock warning")
  });
  const registry = createActionRegistry([{
    id: "canvas.delete",
    defaultBindings: DEFAULT_BINDING_ACTIONS["canvas.delete"],
    run: () => controller.deleteActiveSelection()
  }]);
  const dispatcher = createActionDispatcher({
    registry, host: { element: host }, document, platform: globalThis.navigator
  });
  try {
    canvas.visualBoards.selectedId = "a";
    const event = new dom.window.KeyboardEvent("keydown", {
      key: "Delete", code: "Delete", bubbles: true, cancelable: true
    });
    canvas.root.dispatchEvent(event);
    await dispatcher.dispatch(event);
    assert.equal(event.defaultPrevented, true);
    assert.equal(lastWarning(), game.i18n.localize("JN.Board.Occupied"));
    assert.match(lastWarning(), /notes/i);
  } finally {
    dispatcher.dispose();
    controller.dispose();
    host.remove();
    cleanup();
  }
});
