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
globalThis.sessionStorage = dom.window.sessionStorage;

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const gm = makeUser("Phase3LinkGM000001", { isGM: true, name: "GM" });
const env = installFoundry({ user: gm, users: [gm] });
await makeContainers(env);
foundry.applications = { api: { DialogV2: { confirm: async () => true, prompt: async () => null, wait: async () => null } } };
foundry.utils.cleanHTML = html => html;
const warnings = [];
ui.notifications.warn = message => warnings.push(String(message));
const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");
const { t } = await import("../scripts/i18n.mjs");

const NOTE_SKIN = { style: "sticky", authorId: gm.id, blocks: [], links: [], attachment: {} };
const makeNote = id => ({
  _id: id,
  name: id,
  system: {
    ...structuredClone(NOTE_SKIN),
    attachment: { mainPinEnabled: true, pinStyle: "enamel" }
  }
});
const makeCard = (x, y, extra = {}) => ({
  x, y, width: 200, height: 100, rotation: 0,
  sizing: { mode: "manual", width: 200, minHeight: 100 },
  anchors: { main: { kind: "main", x: 0.5, y: 0, createdBy: gm.id } },
  ...extra
});
const event = (target, type, x = 0, y = 0, options = {}) => target.dispatchEvent(
  new MouseEvent(type, {
    bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, ...options
  })
);
const leftClick = (target, x, y) => {
  event(target, "pointerdown", x, y);
  event(target, "pointerup", x, y);
  event(target, "click", x, y);
};
const rightClick = (target, x, y) => {
  event(target, "pointerdown", x, y, { button: 2 });
  event(target, "pointerup", x, y, { button: 2 });
  event(target, "contextmenu", x, y, { button: 2 });
};
const rightDrag = (canvas, from, to, back = null) => {
  event(canvas.root, "pointerdown", from[0], from[1], { button: 2 });
  event(canvas.root, "pointermove", to[0], to[1], { button: -1, buttons: 2 });
  if (back) event(canvas.root, "pointermove", back[0], back[1], { button: -1, buttons: 2 });
  event(canvas.root, "pointerup", back?.[0] ?? to[0], back?.[1] ?? to[1], { button: 2 });
};
const mount = (callbacks = {}, layoutExtra = {}) => {
  const notes = [makeNote("noteA"), makeNote("noteB")];
  const layout = {
    subBoards: {
      board: { x: 0, y: 0, width: 1200, height: 900, name: "Board", createdBy: gm.id }
    },
    cards: {
      noteA: makeCard(100, 100),
      noteB: makeCard(500, 100),
    },
    labels: {}, pins: {}, pinLinks: {}, ...layoutExtra
  };
  const canvas = new JournalCanvas({ onSelectNote() {}, ...callbacks });
  document.body.append(canvas.root);
  canvas.pinsEnabled = true;
  canvas.update(notes, layout);
  canvas.view = { x: 0, y: 0, k: 1 };
  canvas.refreshGeometry();
  return { canvas, notes, layout };
};
const cleanup = canvas => {
  canvas.disconnectGeometry();
  canvas.root.remove();
};
const client = (canvas, x, y) => [x * canvas.view.k + canvas.view.x, y * canvas.view.k + canvas.view.y];
const cardEl = (canvas, id) => canvas.cardEls.get(id);

test("right press never cancels Pin, Link or Note tools; right-drag pans and right-click backs out on release", () => {
  const placed = [];
  const { canvas } = mount({
    onPlaceNoteAt: (x, y) => { placed.push([x, y]); }
  });
  try {
    // Pin tool: right press alone leaves it armed; release within threshold disarms.
    canvas.togglePinTool();
    event(canvas.root, "pointerdown", 700, 500, { button: 2 });
    assert.equal(canvas.pinTool, true, "pressing the right button does not cancel the Pin tool");
    event(canvas.root, "pointerup", 700, 500, { button: 2 });
    assert.equal(canvas.pinTool, false, "a right click disarms on release");
    event(canvas.root, "contextmenu", 700, 500, { button: 2 });

    // Pin tool + right drag pans and keeps the tool armed.
    canvas.togglePinTool();
    const before = { ...canvas.view };
    rightDrag(canvas, [100, 100], [140, 130]);
    assert.deepEqual([canvas.view.x - before.x, canvas.view.y - before.y], [40, 30]);
    assert.equal(canvas.pinTool, true, "right drag leaves the armed Pin tool alone");
    rightClick(canvas.root, 700, 500);
    assert.equal(canvas.pinTool, false);

    // Link tool: right press/drag leaves it armed; right click backs out one step.
    canvas.toggleLinkTool();
    assert.ok(canvas.linkPlacement);
    event(canvas.root, "pointerdown", 700, 500, { button: 2 });
    assert.ok(canvas.linkPlacement, "pressing the right button does not cancel the Link tool");
    event(canvas.root, "pointerup", 700, 500, { button: 2 });
    assert.equal(canvas.linkPlacement, null, "right click disarms an idle Link tool on release");

    // Note tool: right press does not place/cancel; right drag pans; right click disarms.
    canvas.cancelNotePlacement();
    canvas.beginNotePlacement();
    const noteBefore = { ...canvas.view };
    event(canvas.root, "pointerdown", 700, 500, { button: 2 });
    assert.equal(canvas.notePlacement, true);
    event(canvas.root, "pointerup", 700, 500, { button: 2 });
    assert.equal(canvas.notePlacement, false, "right click disarms the Note tool on release");
    assert.equal(placed.length, 0, "right buttons never place a note");

    canvas.beginNotePlacement();
    rightDrag(canvas, [100, 100], [130, 120]);
    assert.equal(canvas.notePlacement, true, "right drag pans and leaves the Note tool armed");
    assert.deepEqual([canvas.view.x - noteBefore.x, canvas.view.y - noteBefore.y], [30, 20]);

    // A right drag that returns to its press point is still a drag, never a click.
    const panBefore = { ...canvas.view };
    rightDrag(canvas, [100, 100], [140, 130], [100, 100]);
    assert.deepEqual([canvas.view.x, canvas.view.y], [panBefore.x, panBefore.y],
      "returning to the press point restores the camera on the drag");
    assert.equal(canvas.notePlacement, true, "a returned drag does not turn into a click");
  } finally { cleanup(canvas); }
});

test("disarming the Link tool notifies the host rail state", () => {
  const changes = [];
  const { canvas } = mount({ onLinkToolChange: active => changes.push(active) });
  try {
    canvas.toggleLinkTool();
    assert.deepEqual(changes, [true]);
    rightClick(canvas.root, 700, 500);
    assert.equal(canvas.linkPlacement, null);
    assert.deepEqual(changes, [true, false]);
  } finally { cleanup(canvas); }
});

test("right-click backs out a pin thread before the armed Pin tool", () => {
  const { canvas } = mount();
  try {
    canvas.togglePinTool();
    const source = canvas.pinLayer.querySelector('[data-pin-ref="n:noteA:main"]');
    leftClick(source, 200, 100);
    assert.ok(canvas.pinInteraction, "first pin click starts a thread");
    rightClick(canvas.root, 600, 400);
    assert.equal(canvas.pinInteraction, null, "first right click drops the unfinished thread");
    assert.equal(canvas.pinTool, true, "first right click leaves the Pin tool armed");
    rightClick(canvas.root, 600, 400);
    assert.equal(canvas.pinTool, false, "second right click exits the tool");
  } finally { cleanup(canvas); }
});

test("link tool stays armed across threads and supports note, middle-pin and free-pin endings", () => {
  const links = [];
  const actions = [];
  const { canvas } = mount({
    onCreateLink: (...args) => links.push(args),
    onBoardPinAction: action => actions.push(action)
  });
  try {
    canvas.toggleLinkTool();
    const cardA = cardEl(canvas, "noteA");
    const cardB = cardEl(canvas, "noteB");

    // Note to note: main pin anchors, stays armed, starts another thread on the next click.
    leftClick(cardA, 200, 150);
    assert.equal(canvas.linkPlacement.nodes.length, 1);
    assert.equal(canvas.linkPlacement.nodes[0].noteId, "noteA");
    assert.ok(canvas.previewPath, "thread preview follows the cursor");
    leftClick(cardA, 220, 160);
    assert.equal(canvas.linkPlacement.nodes.length, 1, "clicking the starting note again does nothing");
    leftClick(cardB, 600, 150);
    assert.equal(links.length, 1);
    assert.deepEqual(links[0].slice(0, 2), ["noteA", "noteB"]);
    assert.deepEqual([links[0][2].sourceAnchorId, links[0][2].targetAnchorId], ["main", "main"]);
    assert.ok(canvas.linkPlacement, "the Link tool stays armed after finishing a note link");
    assert.equal(canvas.linkPlacement.nodes.length, 0);
    assert.equal(canvas.linkPlacementHint.textContent, t("JN.Link.PickStart"));

    // Note -> two middle free pins -> note.
    leftClick(cardA, 200, 150);
    const [p1x, p1y] = client(canvas, 330, 420);
    leftClick(canvas.root, p1x, p1y);
    const [p2x, p2y] = client(canvas, 430, 500);
    leftClick(canvas.root, p2x, p2y);
    assert.equal(canvas.draftPins.querySelectorAll("[data-link-draft-index]").length, 2);
    const draftPin = canvas.draftPins.querySelector('[data-link-draft-index="1"]');
    assert.ok(draftPin.classList.contains("jn-pin"), "draft pins reuse the real pin button look");
    assert.ok(draftPin.classList.contains("jn-board-pin-control"));
    leftClick(cardB, 600, 150);
    assert.deepEqual(actions.at(-1), {
      type: "path", sourceRef: "n:noteA:main", targetRef: "n:noteB:main",
      pins: [{ x: 330, y: 420 }, { x: 430, y: 500 }],
      style: actions.at(-1).style
    });
    assert.ok(actions.at(-1).style, "new threads carry the current pen style");
    assert.ok(canvas.linkPlacement, "still armed after a pinned thread");
    assert.equal(canvas.draftPins.childElementCount, 0);

    // Start on empty board at a new pin, finish at a note.
    const [sx, sy] = client(canvas, 250, 600);
    leftClick(canvas.root, sx, sy);
    assert.equal(canvas.linkPlacement.nodes[0].kind, "newPin");
    leftClick(cardB, 600, 150);
    assert.deepEqual(actions.at(-1).pins, [{ x: 250, y: 600 }]);
    assert.deepEqual([actions.at(-1).sourceRef, actions.at(-1).targetRef], ["", "n:noteB:main"]);

    // Finish at the last free pin by clicking that pin again.
    leftClick(cardA, 200, 150);
    const [mx, my] = client(canvas, 360, 620);
    leftClick(canvas.root, mx, my);
    const marker = canvas.draftPins.querySelector('[data-link-draft-index="1"]');
    assert.ok(marker);
    leftClick(marker, mx, my);
    assert.deepEqual(actions.at(-1), {
      type: "path", sourceRef: "n:noteA:main", targetRef: "",
      pins: [{ x: 360, y: 620 }],
      style: actions.at(-1).style
    });

    // Start empty, add another free pin, end at that last pin.
    const [a0x, a0y] = client(canvas, 520, 620);
    const [a1x, a1y] = client(canvas, 620, 680);
    leftClick(canvas.root, a0x, a0y);
    leftClick(canvas.root, a1x, a1y);
    leftClick(canvas.root, a1x, a1y);
    assert.deepEqual(actions.at(-1).pins, [{ x: 520, y: 620 }, { x: 620, y: 680 }]);
    assert.deepEqual([actions.at(-1).sourceRef, actions.at(-1).targetRef], ["", ""]);
    assert.ok(canvas.linkPlacement, "the Link tool remains armed after ending at a free pin");
  } finally { cleanup(canvas); }
});

test("link tool Esc and right-click drop the unfinished thread first, then exit; locked notes refuse", () => {
  const links = [];
  const actions = [];
  const { canvas } = mount({
    onCreateLink: (...args) => links.push(args),
    onBoardPinAction: action => actions.push(action)
  });
  try {
    canvas.toggleLinkTool();
    const cardA = cardEl(canvas, "noteA");
    leftClick(cardA, 200, 150);
    const [px, py] = client(canvas, 340, 500);
    leftClick(canvas.root, px, py);
    assert.equal(canvas.linkPlacement.nodes.length, 2);
    // Right click drops the unfinished thread and leaves the tool armed.
    rightClick(canvas.root, 700, 500);
    assert.equal(canvas.linkPlacement.nodes.length, 0);
    assert.ok(canvas.previewPath === null);
    assert.equal(canvas.linkPlacementHint.textContent, t("JN.Link.PickStart"));
    assert.equal(actions.length + links.length, 0, "cancelling writes nothing");

    // Right drag keeps both the tool and its unfinished thread.
    leftClick(cardA, 200, 150);
    const before = { ...canvas.view };
    rightDrag(canvas, [100, 100], [140, 130]);
    assert.equal(canvas.view.x - before.x, 40);
    assert.equal(canvas.linkPlacement.nodes.length, 1, "right drag is not a right click");

    // Right click again drops that thread; next right click exits.
    rightClick(canvas.root, 700, 500);
    assert.ok(canvas.linkPlacement);
    assert.equal(canvas.linkPlacement.nodes.length, 0);
    rightClick(canvas.root, 700, 500);
    assert.equal(canvas.linkPlacement, null);
    assert.equal(canvas.root.dataset.placingLink, undefined);
    assert.equal(actions.length + links.length, 0, "cancelled threads write no pins or links");
  } finally { cleanup(canvas); }
});

test("locked notes refuse with a warning and keep the Link tool armed", () => {
  const links = [];
  const actions = [];
  const { canvas } = mount({
    onCreateLink: (...args) => links.push(args),
    onBoardPinAction: action => actions.push(action)
  });
  try {
    canvas.toggleLinkTool();
    const cardA = cardEl(canvas, "noteA");
    const cardB = cardEl(canvas, "noteB");
    leftClick(cardB, 600, 150);
    canvas.isNoteLocked = id => id === "noteA";
    warnings.length = 0;
    leftClick(cardA, 200, 150);
    assert.ok(warnings.length > 0, "locked note warns");
    assert.equal(links.length + actions.length, 0, "locked note creates nothing");
    assert.ok(canvas.linkPlacement, "Link tool stays armed");
    assert.equal(canvas.linkPlacement.nodes.length, 0, "the refused finish drops the unfinished thread");
  } finally { cleanup(canvas); }
});

test("clicking a pin as a link endpoint leaves no orphan thread preview", () => {
  const actions = [];
  const { canvas } = mount(
    { onBoardPinAction: action => actions.push(action) },
    { pins: { free: { noteId: "", x: 900, y: 400, isDefault: false, createdBy: gm.id } } }
  );
  try {
    canvas.toggleLinkTool();
    const cardA = cardEl(canvas, "noteA");
    const freePin = canvas.pinLayer.querySelector('[data-pin-ref="p:free"]');
    assert.ok(freePin);
    leftClick(cardA, 200, 150);
    assert.equal(canvas.svg.querySelectorAll(".jn-link-preview").length, 1);
    // Pointerdown on a direct pin starts its pin-thread preview too; it must replace, not orphan, the link preview.
    leftClick(freePin, 900, 400);
    assert.equal(canvas.svg.querySelectorAll(".jn-link-preview").length, 0,
      "no stray preview thread is left behind");
    assert.deepEqual(actions.at(-1)?.type, "path");
    assert.deepEqual([actions.at(-1)?.sourceRef, actions.at(-1)?.targetRef, actions.at(-1)?.pins],
      ["n:noteA:main", "p:free", []]);
  } finally { cleanup(canvas); }
});

test("link tool refuses new pins outside a board and keeps the unfinished thread", () => {
  const actions = [];
  const warnings = [];
  const { canvas } = mount({
    onBoardPinAction: action => actions.push(action)
  });
  try {
    const originalWarn = ui.notifications.warn;
    ui.notifications.warn = message => warnings.push(String(message));
    try {
      canvas.toggleLinkTool();
      const cardA = cardEl(canvas, "noteA");
      const cardB = cardEl(canvas, "noteB");
      // Starting on empty desk outside the board places nothing.
      const [offX, offY] = client(canvas, 1500, 400);
      leftClick(canvas.root, offX, offY);
      assert.equal(canvas.linkPlacement.nodes.length, 0);
      assert.equal(canvas.draftPins.childElementCount, 0);
      assert.ok(warnings.length > 0, "off-board clicks warn");
      // A middle pin click outside the board leaves the thread on its valid start.
      leftClick(cardA, 200, 150);
      warnings.length = 0;
      leftClick(canvas.root, offX, offY);
      assert.equal(canvas.linkPlacement.nodes.length, 1);
      assert.equal(canvas.draftPins.childElementCount, 0);
      assert.ok(warnings.length > 0);
      // The thread can still finish on the board.
      const [onX, onY] = client(canvas, 300, 420);
      leftClick(canvas.root, onX, onY);
      assert.equal(canvas.draftPins.childElementCount, 1, "on-board draft pin is shown");
      leftClick(cardB, 600, 150);
      assert.deepEqual(actions.at(-1).pins, [{ x: 300, y: 420 }]);
    } finally {
      ui.notifications.warn = originalWarn;
    }
  } finally { cleanup(canvas); }
});

test("Note tool stays armed after placing, places again on the next click, and right-drag pans", () => {
  const placed = [];
  const { canvas } = mount({
    onPlaceNoteAt: (x, y) => { placed.push([x, y]); return Promise.resolve("noteC"); }
  });
  try {
    canvas.beginNotePlacement();
    const [x1, y1] = client(canvas, 300, 400);
    leftClick(canvas.root, x1, y1);
    assert.equal(placed.length, 1);
    assert.equal(canvas.notePlacement, true, "Note tool stays armed after placing");
    const [x2, y2] = client(canvas, 360, 460);
    leftClick(canvas.root, x2, y2);
    assert.equal(placed.length, 2, "another click places another note");
    assert.equal(canvas.notePlacement, true);
    const before = { ...canvas.view };
    rightDrag(canvas, [100, 100], [125, 115]);
    assert.deepEqual([canvas.view.x - before.x, canvas.view.y - before.y], [25, 15]);
    assert.equal(canvas.notePlacement, true);
    rightClick(canvas.root, 700, 500);
    assert.equal(canvas.notePlacement, false, "right click backs out of Note placement");
  } finally { cleanup(canvas); }
});
