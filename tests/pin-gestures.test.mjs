import { TEST_SUB_BOARDS } from "./board-fixtures.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { manifestCss } from "./style-files.mjs";
import { JSDOM } from "jsdom";
import showdown from "showdown";
import { pinRef } from '../scripts/board-pins.mjs';

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
for (const key of ["document", "HTMLElement", "Node", "Event", "KeyboardEvent", "MouseEvent"]) {
  globalThis[key] = dom.window[key];
}
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.showdown = showdown;
const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const user = makeUser("PinGM00000000001", { isGM: true, name: "GM" });
const env = installFoundry({ user, users: [user] });
await makeContainers(env, { boards: TEST_SUB_BOARDS });
foundry.applications = { api: { DialogV2: { confirm: async () => true,
  prompt: async () => null, wait: async () => null } } };
const { registerSocket, requestWrite } = await import("../scripts/socket.mjs");
const { notesStore } = await import("../scripts/store/notes-store.mjs");
const { readLinks } = await import("../scripts/board/link-store.mjs");
const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");
const { anchorWorld, cardNormalizedPoint } = await import("../scripts/anchors.mjs");
registerSocket();
const tick = () => new Promise(resolve => setTimeout(resolve, 50));
const SKIN = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
const makeNote = async (body, x, y) => {
  const reply = await requestWrite({
    type: "createNote", body, layout: "plain", skin: SKIN, x, y
  });
  await tick();
  assert.equal(reply?.type, "noteCreated");
  return reply.noteId;
};
const noteByBody = body => notesStore.getAllNotes().find(note => note.system.body === body);
const frame = () => new Promise(resolve => dom.window.requestAnimationFrame(() => resolve()));
const event = (target, type, x = 0, y = 0, button = 0, buttons = 0) => target.dispatchEvent(
  new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button, buttons })
);
const screenPoint = (canvas, x, y) => [x * canvas.view.k + canvas.view.x, y * canvas.view.k + canvas.view.y];
const cardLocalPoint = (canvas, noteId, x, y) =>
  cardNormalizedPoint(canvas.cardBox(noteId), { x, y });

test("pin tool and all four pin gestures use distinct pointer transactions", async () => {
  await makeNote("# Pin A", 10, 20);
  await makeNote("# Pin B", 350, 20);
  const notes = notesStore.getAllNotes();
  const a = noteByBody("# Pin A");
  const b = noteByBody("# Pin B");
  assert.ok(a && b);
  const actions = [];
  const anchors = [];
  const movedCards = [];
  const canvas = new JournalCanvas({ onBoardPinAction: action => actions.push(action),
    onAddCardAnchor: (noteId, anchor) => anchors.push({ noteId, ...anchor }),
    onSelectNote() {}, onMoveCard: (...args) => movedCards.push(args), onCreateNoteAt() {} });
  document.body.append(canvas.root);
  canvas.pinsEnabled = true;
  canvas.update(notes, notesStore.getLayout());
  const cardA = canvas.cardEls.get(a.id), cardB = canvas.cardEls.get(b.id);
  let source = canvas.root.querySelector(`[data-pin-ref="n:${a.id}:main"]`);
  assert.ok(source);

  canvas.togglePinTool();
  assert.ok(canvas.root.classList.contains("jn-placing-pin"), "pin tool marks the canvas");
  event(cardA, "pointerdown", 70, 60);
  event(cardA, "pointerup", 70, 60);
  assert.deepEqual(anchors.at(-1), { noteId: a.id, kind: "minor",
    ...cardLocalPoint(canvas, a.id, 70, 60) });
  assert.equal(actions.length, 0, "a pin placed on a note is a card attachment, not a board pin");
  event(canvas.root, "pointerdown", 1600, 1300);
  event(canvas.root, "pointerup", 1600, 1300);
  assert.deepEqual(actions.at(-1), { type: "add", noteId: "", x: 1600, y: 1300 });
  canvas.togglePinTool();
  assert.equal(canvas.root.classList.contains("jn-placing-pin"), false,
    "toggling the pin tool off clears the placement class");
  canvas.togglePinTool();
  canvas.deactivatePinTool();
  assert.equal(canvas.root.classList.contains("jn-placing-pin"), false,
    "deactivation also clears the placement class");

  const manualId = "manual1";
  const layout = structuredClone(notesStore.getLayout());
  layout.pins = { [manualId]: { noteId: a.id, x: 0.3, y: 0.4, isDefault: false },
    free1: { noteId: "", x: 1600, y: 1300, isDefault: false } };
  layout.pinLinks = {};
  canvas.update(notes, layout);
  source = canvas.root.querySelector(`[data-pin-ref="n:${a.id}:main"]`);
  const manual = canvas.root.querySelector('[data-pin-ref="p:manual1"]');
  assert.ok(manual);
  event(source, "pointerdown", 105, 20);
  assert.ok(canvas.root.querySelector(".jn-link-preview"), "thread appears on first press");
  event(source, "pointerup", 105, 20);
  event(canvas.root, "pointermove", 160, 70);
  assert.ok(canvas.root.querySelector(".jn-link-preview .jn-thread-layer")?.getAttribute("d")?.includes("160"),
    "thread follows the pointer with the button up");
  event(manual, "pointerdown", 67, 48);
  event(manual, "pointerup", 67, 48);
  const connect = actions.at(-1);
  assert.deepEqual([connect.type, connect.source, connect.target], ["connect", `n:${a.id}:main`, "p:manual1"]);
  assert.equal(connect.style.material, "linen", "a new link carries the pen's style");
  assert.equal(canvas.root.querySelector(".jn-link-preview"), null);

  const free = canvas.root.querySelector('[data-pin-ref="p:free1"]');
  event(manual, "pointerdown", 67, 48);
  event(manual, "pointerup", 67, 48);
  event(free, "pointerdown", 1600, 1300);
  event(free, "pointerup", 1600, 1300);
  const standalone = actions.at(-1);
  assert.deepEqual([standalone.type, standalone.source, standalone.target], ["connect", "p:manual1", "p:free1"],
    "standalone pins start and receive connections");
  const countBeforeSelf = actions.length;
  event(source, "pointerdown", 105, 20);
  event(source, "pointerup", 105, 20);
  event(source, "pointerdown", 105, 20);
  event(source, "pointerup", 105, 20);
  assert.equal(actions.length, countBeforeSelf, "source pin does not fall through to its note");
  canvas.input.cancelPinInteraction(); // Start a fresh thread gesture, not a selected-pin move.

  event(source, "pointerdown", 105, 20);
  event(canvas.root, "pointermove", 390, 60);
  event(cardB, "pointerup", 390, 60);
  const toBody = actions.at(-1);
  assert.deepEqual([toBody.type, toBody.source, toBody.target], ["connect", `n:${a.id}:main`, `n:${b.id}:main`],
    "a drag released on note body uses its default pin");

  const cardStart = {
    left: Number.parseFloat(cardA.style.left),
    top: Number.parseFloat(cardA.style.top)
  };
  event(manual, "pointerdown", 67, 48);
  event(manual, "pointerup", 67, 48);
  event(manual, "pointerdown", 67, 48);
  event(manual, "pointerup", 67, 48);
  event(canvas.root, "pointermove", 500, 300);
  assert.equal(canvas.root.querySelector(".jn-moving-pin"), null,
    "an attached pin drags its owner instead of becoming a free pin ghost");
  assert.equal(Number.parseFloat(cardA.style.left), cardStart.left + 433,
    "the owning note follows the pin handle");
  event(canvas.root, "pointerdown", 500, 300);
  event(canvas.root, "pointerup", 500, 300);
  assert.equal(movedCards.at(-1)?.[0], a.id,
    "release commits one canonical card move for the pin owner");
  assert.ok(movedCards.at(-1)?.[1] > cardStart.left && movedCards.at(-1)?.[2] > cardStart.top,
    "the committed card move follows the drag direction");
  assert.equal(actions.filter(action => action.type === "move").length, 0,
    "an attached pin handle never emits a free board-pin move");

  // A second drag keeps the same owner: the handle is not converted to a free board pin.
  event(manual, "pointerdown", 67, 48);
  event(manual, "pointerup", 67, 48);
  event(manual, "pointerdown", 67, 48);
  event(canvas.root, "pointermove", 390, 60);
  event(cardB, "pointerup", 390, 60);
  await tick();
  assert.equal(actions.filter(action => action.type === "move").length, 0,
    "dropping an attached pin on another note still moves only its owner");
  canvas.disconnectGeometry();
  canvas.root.remove();
});

test("pin tool paints a pin-tipped cursor on the canvas and its descendants", () => {
  const css = manifestCss;
  const block = css.match(/\.jn-canvas\.jn-placing-pin,[\s\S]*?\}/)?.[0];
  assert.ok(block, "the pin tool cursor rule exists");
  assert.match(block, /\.jn-canvas\.jn-placing-pin\s+\.jn-world\s+\*/,
    "the rule covers every world descendant");
  const cursor = block.match(/cursor:\s*url\("data:image\/svg\+xml,([^"]+)"\)\s+(\d+)\s+(\d+),\s*crosshair;/);
  assert.ok(cursor, "cursor uses an inline SVG with a hotspot and crosshair fallback");
  const [, svg, hotX, hotY] = cursor;
  assert.match(svg, /width='28'%20height='28'/, "cursor is a compact 28px pin");
  assert.match(svg, /viewBox='0%200%2028%2028'/);
  assert.match(svg, /%3Cpath%20d='M14%2026\.5/, "cursor draws a pin body");
  assert.match(svg, /%3Ccircle%20cx='14'%20cy='11\.5'/, "cursor has a pin head");
  assert.match(svg, /stroke='%23241b22'/, "the pin has a dark outline for dark cork");
  assert.equal(`${hotX} ${hotY}`, "14 27", "the hotspot sits on the pin tip");
});

test("pin heads keep a fixed board size while their hit targets stay screen-sized through zoom", () => {
  const notes = notesStore.getAllNotes();
  const a = notes.find(note => note.system.body === "# Pin A");
  const b = notes.find(note => note.system.body === "# Pin B");
  const layout = structuredClone(notesStore.getLayout());
  layout.pins = { noteExtra: { noteId: a.id, x: 0.4, y: 0.5, isDefault: false },
    standalone: { noteId: "", x: 700, y: 300, isDefault: false } };
  layout.pinLinks = { visible: { source: "p:noteExtra", target: "p:standalone" } };
  const canvas = new JournalCanvas({ onSelectNote() {} });
  document.body.append(canvas.root);
  canvas.update(notes, layout);
  const worldChildren = [...canvas.world.children];
  assert.ok(worldChildren.indexOf(canvas.pinLayer) > worldChildren.indexOf(canvas.svg));
  assert.ok(worldChildren.indexOf(canvas.pinLayer) > worldChildren.indexOf(canvas.pinLinksSvg));
  const refs = [`n:${a.id}:main`, "p:noteExtra", "p:standalone"];
  for (const k of [0.35, 0.8, 1.5, 2.8]) {
    canvas.view.k = k;
    canvas.refreshGeometry();
    assert.equal(Number.parseFloat(canvas.root.style.getPropertyValue("--jn-main-pin-size")), 56,
      "pin heads keep their world size instead of growing at low zoom");
    assert.equal(Number.parseFloat(canvas.root.style.getPropertyValue("--jn-pin-hit-size")) * k, 20,
      "the hit target stays 20px on screen");
    for (const ref of refs) assert.ok(canvas.pinLayer.querySelector(`[data-pin-ref="${ref}"]`));
    const pin = canvas.pinLayer.querySelector('[data-pin-ref="p:noteExtra"]');
    pin.dispatchEvent(new dom.window.WheelEvent("wheel", {
      bubbles: true, cancelable: true, clientX: 20, clientY: 20, deltaY: 20
    }));
    assert.equal(Number.parseFloat(canvas.root.style.getPropertyValue("--jn-main-pin-size")), 56,
      "wheel zoom leaves the pin head at its fixed world size");
    assert.ok(Math.abs(Number.parseFloat(canvas.root.style.getPropertyValue("--jn-pin-hit-size")) * canvas.view.k - 20) < 1e-9,
      "zoom compensation updates the hit target in the same wheel event");
  }
  const path = canvas.pinLinksSvg.querySelector('[data-pin-link="visible"] .jn-thread-layer');
  assert.ok(path?.getAttribute("d"));
  canvas.disconnectGeometry();
  canvas.root.remove();
});

test("the link magnet snaps within the screen-space pin hitbox at every zoom", () => {
  const id = "pinMagnet0000001";
  const note = {
    _id: id, name: "Magnet note",
    system: {
      style: "sticky", authorId: user.id, blocks: [], links: [],
      attachment: { mainPinEnabled: true, mainSnapRadius: 1, minorSnapRadius: 1, pinStyle: "enamel" }
    }
  };
  const layout = {
    cards: {
      [id]: {
        x: 100, y: 100, width: 600, height: 400, rotation: 0,
        anchors: {
          main: { kind: "main", x: 0.5, y: 0, createdBy: user.id },
          magnet: { kind: "minor", x: 0.5, y: 0.5, createdBy: user.id }
        }
      }
    },
    labels: {}
  };
  const canvas = new JournalCanvas({ onSelectNote() {} });
  document.body.append(canvas.root);
  canvas.pinsEnabled = true;
  try {
    canvas.update([note], layout);
    canvas.toggleLinkTool();
    const card = canvas.cardEls.get(id);
    const pin = canvas.pinLayer.querySelector(`[data-pin-ref="n:${id}:magnet"]`);
    const preview = () => canvas.svg.querySelector(".jn-pin-target");
    const hover = (k, worldX, worldY) => {
      canvas.view = { x: 0, y: 0, k };
      canvas.refreshGeometry();
      card.dispatchEvent(new MouseEvent("pointermove", {
        bubbles: true, clientX: worldX * k, clientY: worldY * k
      }));
    };

    // The pin sits at world (200, 150); its hit target is 10 screen px around that point even
    // though this note's configured minor magnet is only 1px.
    hover(1, 408, 300);
    assert.equal(preview()?.dataset.anchorId, "magnet", "a link touching the hitbox snaps to the pin");
    assert.ok(pin.classList.contains("jn-pin-snap"));

    hover(0.5, 418, 300); // 18 world px = 9 screen px from the pin.
    assert.equal(preview()?.dataset.anchorId, "magnet",
      "the hitbox scales with the board, so the same screen distance still snaps when zoomed out");
    assert.ok(pin.classList.contains("jn-pin-snap"));

    hover(2, 540, 300); // Outside the enlarged 240-world-pixel head.
    assert.notEqual(preview()?.dataset.anchorId, "magnet",
      "zooming in shrinks the world-space hitbox instead of making the magnet enormous");
    assert.equal(pin.classList.contains("jn-pin-snap"), false);

    hover(4, 406.25, 300); // 25 screen px away: outside the 20px target, but on the 56px head.
    assert.equal(preview()?.dataset.anchorId, "magnet",
      "when the visible head grows past the minimum target, the magnet grows with it");
  } finally {
    canvas.cancelLinkTool();
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test("box selection includes free pins and moves them with the selected notes", async () => {
  const noteId = "pinSelect0000001";
  const note = {
    _id: noteId, name: "Selection note",
    system: {
      style: "sticky", authorId: user.id, blocks: [], links: [],
      attachment: { mainPinEnabled: true, pinStyle: "enamel" }
    }
  };
  const layout = {
    cards: {
      [noteId]: {
        x: 100, y: 100, width: 200, height: 100, rotation: 0,
        anchors: { main: { kind: "main", x: 0.5, y: 0, createdBy: user.id } }
      }
    },
    labels: {},
    pins: { free: { noteId: "", x: 350, y: 150, isDefault: false } },
    pinLinks: {}
  };
  const movedCards = [];
  const pinActions = [];
  const canvas = new JournalCanvas({
    onSelectNote() {},
    onMoveCard: (...args) => movedCards.push(args),
    onBoardPinAction: action => { pinActions.push(action); }
  });
  document.body.append(canvas.root);
  canvas.pinsEnabled = true;
  try {
    canvas.update([note], layout);
    const card = canvas.cardEls.get(noteId);
    card.getBoundingClientRect = () => ({
      left: 100, top: 100, right: 300, bottom: 200, width: 200, height: 100
    });
    const pointer = (type, x, y) => canvas.root.dispatchEvent(new MouseEvent(type, {
      bubbles: true, button: 0, clientX: x, clientY: y
    }));

    pointer("pointerdown", 90, 90);
    pointer("pointermove", 400, 250);
    pointer("pointerup", 400, 250);
    assert.deepEqual(canvas.getSelectedNoteIds(), [noteId]);
    assert.deepEqual(canvas.getSelectedPinRefs(), ["p:free"]);
    assert.ok(card.classList.contains("selected"));
    assert.ok(canvas.pinLayer.querySelector('[data-pin-ref="p:free"]').classList.contains("jn-pin-selected"));

    event(card, "pointerdown", 150, 150);
    event(canvas.root, "pointermove", 200, 180);
    await frame();
    const freePin = canvas.pinLayer.querySelector('[data-pin-ref="p:free"]');
    assert.equal(Number.parseFloat(freePin.style.left), 400,
      "the selected free pin follows the note group before release");
    assert.equal(Number.parseFloat(freePin.style.top), 180);
    event(canvas.root, "pointerup", 200, 180);

    assert.deepEqual(movedCards.at(-1), [noteId, 150, 130]);
    assert.deepEqual(pinActions.at(-1), { type: "move", ref: "p:free", noteId: "", x: 400, y: 180 });
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test("box-selecting an attached pin selects its owning note, not an independent pin", () => {
  const noteId = "pinAttachSelect01";
  const note = {
    _id: noteId, name: "Attached selection",
    system: {
      style: "sticky", authorId: user.id, blocks: [], links: [],
      attachment: { mainPinEnabled: true, pinStyle: "enamel" }
    }
  };
  const layout = {
    cards: {
      [noteId]: {
        x: 100, y: 100, width: 200, height: 100, rotation: 0,
        anchors: { main: { kind: "main", x: 0.5, y: 0, createdBy: user.id } }
      }
    },
    labels: {}, pins: {}, pinLinks: {}
  };
  const canvas = new JournalCanvas({ onSelectNote() {} });
  document.body.append(canvas.root);
  canvas.pinsEnabled = true;
  try {
    canvas.update([note], layout);
    const pointer = (type, x, y) => canvas.root.dispatchEvent(new MouseEvent(type, {
      bubbles: true, button: 0, clientX: x, clientY: y
    }));
    pointer("pointerdown", 195, 95);
    pointer("pointermove", 205, 105);
    pointer("pointerup", 205, 105);
    assert.deepEqual(canvas.getSelectedNoteIds(), [noteId]);
    assert.deepEqual(canvas.getSelectedPinRefs(), [],
      "the attached pin is part of its note, not a separate board object");
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test("double-click type menu creates once at the original panned world point", () => {
  const a = notesStore.getAllNotes().find(note => note.system.body === "# Pin A");
  const calls = [];
  const canvas = new JournalCanvas({ onSelectNote() {},
    onEditNote: (...args) => calls.push(["edit", ...args]),
    onCreateNoteAt: (...args) => calls.push(["create", ...args]) });
  document.body.append(canvas.root);
  canvas.update(notesStore.getAllNotes(), notesStore.getLayout());
  canvas.view = { x: 60, y: -25, k: 1.6 };
  canvas.refreshGeometry();
  const card = canvas.cardEls.get(a.id);
  const text = card.querySelector(".jn-note-body");
  const pin = canvas.pinLayer.querySelector(`[data-pin-ref="n:${a.id}:main"]`);
  event(text, "dblclick", 90, 70);
  assert.equal(calls.filter(call => call[0] === "edit").length, 1);
  assert.equal(calls.at(-1)[1], a.id, "editing requests the clicked note");
  event(pin, "dblclick", 90, 70);
  assert.equal(calls.filter(call => call[0] === "edit").length, 1,
    "a pin double click never starts editing");
  assert.notEqual(canvas.contextMenu.style.display, "flex");

  const world = { x: 1200, y: 800 };
  const screen = { x: world.x * canvas.view.k + canvas.view.x,
    y: world.y * canvas.view.k + canvas.view.y };
  event(canvas.root, "dblclick", screen.x, screen.y);
  assert.equal(calls.filter(call => call[0] === "create").length, 1,
    "an empty-board double click opens one creation menu");
  const [, x, y, options] = calls.at(-1);
  assert.ok(Math.abs(x - world.x) < 1e-6,
    "the board point is the main-pin anchor");
  assert.ok(Math.abs(y - world.y) < 1e-6);
  assert.equal(options.clientX, screen.x);
  assert.equal(options.clientY, screen.y);
  canvas.disconnectGeometry();
  canvas.root.remove();
});

test("empty-canvas note creation requires the two clicks within 250 ms, native tail included", () => {
  const calls = [];
  const canvas = new JournalCanvas({ onSelectNote() {},
    onCreateNoteAt: (...args) => calls.push(args) });
  document.body.append(canvas.root);
  canvas.update([], { cards: {}, labels: {}, pins: {}, pinLinks: {} });
  const realNow = Date.now;
  let now = 10_000;
  Date.now = () => now;
  const clickPair = gap => {
    for (const wait of [0, gap]) {
      now += wait;
      event(canvas.root, "pointerdown", 500, 350);
      event(canvas.root, "pointerup", 500, 350);
    }
    event(canvas.root, "dblclick", 500, 350);
  };
  try {
    clickPair(260);
    assert.equal(calls.length, 0,
      "two slow empty-board clicks and their OS native dblclick do not create a note");
    now += 1000;
    clickPair(249);
    assert.equal(calls.length, 1,
      "a click pair inside 250 ms creates once; the native tail is still suppressed");
    now += 1000;
    clickPair(250);
    assert.equal(calls.length, 1, "the boundary is exclusive at 250 ms");
  } finally {
    Date.now = realNow;
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test('one complete browser double-click sequence invokes empty-canvas creation only once',()=>{
  const calls=[];
  const canvas=new JournalCanvas({onSelectNote(){},onCreateNoteAt:(...args)=>calls.push(args)});
  document.body.append(canvas.root);canvas.update([],{cards:{},labels:{},pins:{},pinLinks:{}});
  const doubleClick=(x,y)=>{
    for(let i=0;i<2;i++){
      event(canvas.root,'pointerdown',x,y);event(canvas.root,'pointerup',x,y);event(canvas.root,'click',x,y);
    }
    event(canvas.root,'dblclick',x,y);
  };
  try {
    doubleClick(500,350);
    assert.equal(calls.length,1,'pointer-up recognition and native dblclick belong to the same gesture');
    doubleClick(650,450);
    assert.equal(calls.length,2,'a separate double-click still creates another note');
  } finally {canvas.disconnectGeometry();canvas.root.remove();}
});

test('toolbar placement keeps placing on later clicks and never opens the board menu from a double-click tail',()=>{
  const placed=[],created=[];
  const canvas=new JournalCanvas({onSelectNote(){},onPlaceNoteAt:(...args)=>placed.push(args),
    onCreateNoteAt:(...args)=>created.push(args)});
  document.body.append(canvas.root);canvas.update([],{cards:{},labels:{},pins:{},pinLinks:{}});
  try {
    canvas.beginNotePlacement();
    event(canvas.root,'pointerdown',500,350);event(canvas.root,'pointerup',500,350);event(canvas.root,'click',500,350);
    assert.equal(canvas.notePlacement,true,'a placed note leaves the Note tool armed');
    assert.equal(placed.length,1);
    event(canvas.root,'pointerdown',640,470);event(canvas.root,'pointerup',640,470);event(canvas.root,'click',640,470);
    event(canvas.root,'dblclick',640,470);
    assert.equal(placed.length,2,'another click places another note while the tool is armed');
    assert.equal(created.length,0,'the double-click tail does not open the board menu');
    event(canvas.root,'dblclick',700,450);
    assert.equal(created.length,0,'double-click tails stay suppressed while placement is armed');
    canvas.cancelNotePlacement();
    event(canvas.root,'dblclick',700,450);
    assert.equal(created.length,1,'a separate native-only double-click remains supported after backing out');
  } finally {canvas.disconnectGeometry();canvas.root.remove();}
});

test("pin Backspace removes attached connections while preserving text editing and default pins", async () => {
  const a = notesStore.getAllNotes().find(note => note.system.body === "# Pin A");
  const b = notesStore.getAllNotes().find(note => note.system.body === "# Pin B");
  await requestWrite({ type: "boardPinAction", action: { type: "add", noteId: a.id, x: 0.6, y: 0.5 } });
  await requestWrite({ type: "boardPinAction", action: { type: "add", noteId: "", x: 850, y: 450 } });
  await tick();
  let layout = notesStore.getLayout();
  const owned = Object.entries(layout.pins).find(([, pin]) => pin.noteId === a.id)[0];
  const free = Object.entries(layout.pins).find(([, pin]) => !pin.noteId)[0];
  await requestWrite({ type: "boardPinAction", action: { type: "connect",
    source: `p:${owned}`, target: `p:${free}` } });
  await tick();
  layout = notesStore.getLayout();
  const linkId = Object.keys(layout.pinLinks)[0];
  const canvas = new JournalCanvas({ onSelectNote() {}, onBoardPinAction: action =>
    requestWrite({ type: "boardPinAction", action }) });
  document.body.append(canvas.root);
  canvas.update(notesStore.getAllNotes(), layout);
  const hit = canvas.pinLinkHits.querySelector(`[data-id="${linkId}"]`);
  assert.ok(hit);
  event(hit, "pointerdown", 500, 300);
  event(hit, "pointerup", 500, 300);
  // The right panel is the only link inspector, and it must edit a link drawn between pins.
  assert.ok(!canvas.floatingToolbar.hidden, "selecting a pin link opens the right panel");
  canvas.floatingToolbar.querySelector('.jn-ft-btn[data-group="thread"]').click();
  const thickness = canvas.floatingPopover.querySelector(".jn-ft-thickness");
  thickness.value = "4.2";
  thickness.dispatchEvent(new Event("change", { bubbles: true }));
  await tick();
  canvas.update(notesStore.getAllNotes(), notesStore.getLayout());
  assert.equal(notesStore.getLayout().pinLinks[linkId].thickness, 4.2);
  const pin = canvas.pinLayer.querySelector(`[data-pin-ref="p:${owned}"]`);
  event(pin, "pointerdown", 124, 55);
  event(pin, "pointerup", 124, 55);
  canvas.root.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Backspace" }));
  await tick();
  layout = notesStore.getLayout();
  assert.equal(layout.pins[owned], undefined);
  assert.equal(layout.pinLinks[linkId], undefined);
  const defaultPin = canvas.pinLayer.querySelector(`[data-pin-ref="n:${a.id}:main"]`);
  event(defaultPin, "pointerdown", 105, 20);
  event(defaultPin, "pointerup", 105, 20);
  canvas.root.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Backspace" }));
  assert.ok(notesStore.getLayout().cards[a.id].anchors.main);
  const input = document.createElement("input");
  canvas.root.append(input);
  input.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Backspace" }));
  assert.ok(notesStore.getLayout().pins[free]);
  await requestWrite({ type: "boardPinAction", action: { type: "delete", ref: `p:${free}` } });
  await tick();
  assert.equal(notesStore.getLayout().pins[free], undefined);
  const reloaded = new JournalCanvas({ onSelectNote() {} });
  document.body.append(reloaded.root);
  reloaded.update(notesStore.getAllNotes(), notesStore.getLayout());
  assert.equal(reloaded.pinLinksSvg.querySelector(`[data-pin-link="${linkId}"]`), null);
  reloaded.disconnectGeometry();
  reloaded.root.remove();
  canvas.disconnectGeometry();
  canvas.root.remove();
});

test("saved pins and links survive ownership changes and reload", async () => {
  const notes = notesStore.getAllNotes();
  const a = notes.find(note => note.system.body === "# Pin A");
  const b = notes.find(note => note.system.body === "# Pin B");
  await requestWrite({ type: "boardPinAction", action: { type: "add", noteId: a.id, x: 0.3, y: 0.4 } });
  await tick();
  let layout = notesStore.getLayout();
  const id = Object.keys(layout.pins)[0];
  assert.ok(id);
  await requestWrite({ type: "boardPinAction", action: { type: "connect",
    source: `p:${id}`, target: `n:${b.id}:main` } });
  await requestWrite({ type: "boardPinAction", action: { type: "move",
    ref: `p:${id}`, noteId: "", x: 1600, y: 1300 } });
  await tick();
  layout = notesStore.getLayout();
  assert.deepEqual([layout.pins[id].noteId, layout.pins[id].x, layout.pins[id].y], ["", 1600, 1300]);
  await requestWrite({ type: "boardPinAction", action: { type: "move",
    ref: `p:${id}`, noteId: b.id, x: 0.2, y: 0.7 } });
  await tick();
  layout = notesStore.getLayout();
  assert.deepEqual([layout.pins[id].noteId, layout.pins[id].x, layout.pins[id].y], [b.id, 0.2, 0.7]);
  assert.equal(Object.values(layout.pinLinks)[0].source, `p:${id}`);
  await requestWrite({ type: "boardPinAction", action: { type: "move",
    ref: `p:${id}`, noteId: a.id, x: 0.8, y: 0.1 } });
  await tick();
  layout = notesStore.getLayout();
  assert.deepEqual([layout.pins[id].noteId, layout.pins[id].x, layout.pins[id].y], [a.id, 0.8, 0.1]);
  assert.equal(Object.values(layout.pinLinks)[0].source, `p:${id}`);

  const movedCards = [];
  const canvas = new JournalCanvas({ onBoardPinAction: action =>
    requestWrite({ type: "boardPinAction", action }), onSelectNote() {},
  onMoveCard: (...args) => { movedCards.push(args); return requestWrite({ type: "moveCard", noteId: args[0], x: args[1], y: args[2] }); } });
  document.body.append(canvas.root);
  canvas.pinsEnabled = true;
  canvas.view = { x: 50, y: -20, k: 1.5 };
  const refresh = () => canvas.update(notesStore.getAllNotes(), notesStore.getLayout());
  const pin = () => canvas.root.querySelector(`[data-pin-ref="p:${id}"]`);
  refresh();
  layout = notesStore.getLayout();
  const startCard = { x: layout.cards[a.id].x, y: layout.cards[a.id].y };
  const at = (x, y) => [x * canvas.view.k + canvas.view.x,
    y * canvas.view.k + canvas.view.y];
  let [sx, sy] = at(162, 27);
  event(pin(), "pointerdown", sx, sy);
  event(pin(), "pointerup", sx, sy);
  event(pin(), "pointerdown", sx, sy);
  [sx, sy] = at(1600, 1300);
  event(canvas.root, "pointermove", sx, sy);
  event(canvas.root, "pointerup", sx, sy);
  await tick();
  refresh();
  layout = notesStore.getLayout();
  assert.deepEqual([layout.pins[id].noteId, layout.pins[id].x, layout.pins[id].y], [a.id, 0.8, 0.1],
    "dragging an attached pin keeps its normalized position and owner");
  assert.ok(Math.abs(layout.cards[a.id].x - (startCard.x + 1438)) < 1e-6
    && Math.abs(layout.cards[a.id].y - (startCard.y + 1273)) < 1e-6,
  "the owning note moves by the handle's world delta after pan and zoom");
  assert.deepEqual(movedCards.at(-1)?.slice(0, 1), [a.id],
    "the move uses the canonical card callback, not a board-pin conversion");
  assert.equal(Object.values(layout.pinLinks)[0].source, `p:${id}`);

  const before = canvas.root.querySelector(".jn-pin-links path")?.getAttribute("d");
  await requestWrite({ type: "moveCard", noteId: b.id, x: 450, y: 120 });
  await tick();
  refresh();
  const after = canvas.root.querySelector(".jn-pin-links path")?.getAttribute("d");
  assert.notEqual(after, before, "connected thread follows the moved destination note");
  const reload = new JournalCanvas({ onSelectNote() {} });
  document.body.append(reload.root);
  reload.update(notesStore.getAllNotes(), notesStore.getLayout());
  assert.ok(reload.root.querySelector(`[data-pin-ref="p:${id}"]`));
  assert.ok(reload.root.querySelector(".jn-pin-links path"));
  reload.disconnectGeometry();
  reload.root.remove();
  canvas.disconnectGeometry();
  canvas.root.remove();
});

test("right drag pans over notes and pins; only text and empty-board double clicks act", () => {
  const notes = notesStore.getAllNotes();
  const a = notes.find(note => note.system.body === "# Pin A");
  const calls = [];
  const canvas = new JournalCanvas({ onSelectNote() {},
    onEditNote: (...args) => calls.push(["edit", ...args]),
    onCreateNoteAt: (...args) => calls.push(["create", ...args]) });
  document.body.append(canvas.root);
  canvas.pinsEnabled = true;
  const layout = structuredClone(notesStore.getLayout());
  layout.labels = { ...(layout.labels ?? {}), menuLabel: { x: 500, y: 500, text: "Menu label" } };
  canvas.update(notes, layout);
  const card = canvas.cardEls.get(a.id);
  const text = card.querySelector(".jn-note-body");
  const pin = canvas.root.querySelector(`[data-pin-ref="n:${a.id}:main"]`);
  const label = canvas.root.querySelector('.jn-label[data-id="menuLabel"]');
  event(text, "pointerdown", 40, 50);
  event(text, "pointerup", 40, 50);
  assert.equal(calls.some(call => call[0] === "edit"), false,
    "single click selects without editing");
  event(text, "dblclick", 40, 50);
  assert.equal(calls.filter(call => call[0] === "edit").length, 1);

  const pan = target => {
    const before = { ...canvas.view };
    event(target, "pointerdown", 40, 40, 2);
    event(canvas.root, "pointermove", 80, 70, -1, 2);
    event(canvas.root, "pointerup", 80, 70, 2);
    assert.deepEqual([canvas.view.x - before.x, canvas.view.y - before.y], [40, 30]);
  };
  pan(card);
  pan(pin);
  pan(canvas.root);
  assert.equal(event(card, "contextmenu", 10, 10, 2), false,
    "browser context menu is suppressed");
  assert.equal(canvas.root.querySelector(".jn-context-menu")?.style.display, "none");

  assert.ok(label, "the test label did not render");
  pan(label);
  event(label, "pointerdown", 500, 500, 2);
  event(label, "pointerup", 500, 500, 2);
  event(label, "contextmenu", 500, 500, 2);
  assert.notEqual(canvas.contextMenu.style.display, "flex",
    "a secondary click on a free label opens no context menu");
  assert.equal(canvas.contextMenu.querySelector('[data-action="remove-label"]'), null);

  event(pin, "dblclick", 40, 40);
  assert.equal(calls.filter(call => call[0] === "create").length, 0);
  event(card, "dblclick", 40, 40);
  assert.equal(calls.filter(call => call[0] === "create").length, 0);
  const empty = screenPoint(canvas, 1200, 800);
  event(canvas.root, "dblclick", empty[0], empty[1]);
  assert.equal(calls.filter(call => call[0] === "create").length, 1,
    "a genuine empty-canvas double click opens one creation menu");
  assert.equal(canvas.contextMenu.style.display, "none");
  canvas.disconnectGeometry();
  canvas.root.remove();
});

test("only a genuine empty-canvas double click opens the board menu after pin gestures", async () => {
  const notes = notesStore.getAllNotes();
  const a = notes.find(note => note.system.body === "# Pin A");
  const layout = structuredClone(notesStore.getLayout());
  layout.pins = { menuPin: { noteId: "", x: 300, y: 200, isDefault: false } };
  layout.pinLinks = {};
  const calls = [];
  const actions = [];
  const canvas = new JournalCanvas({ onSelectNote() {},
    onBoardPinAction: action => { actions.push(action); },
    onEditNote: (...args) => calls.push(["edit", ...args]),
    onCreateNoteAt: (...args) => calls.push(["create", ...args]) });
  document.body.append(canvas.root);
  canvas.pinsEnabled = true;
  canvas.update(notes, layout);
  const card = canvas.cardEls.get(a.id);
  const text = card.querySelector(".jn-note-body");
  const pin = canvas.root.querySelector('[data-pin-ref="p:menuPin"]');
  assert.ok(text && pin);

  event(text, "dblclick", 40, 50);
  assert.equal(calls.filter(call => call[0] === "edit").length, 1,
    "double-clicking note text still edits it");
  event(card, "dblclick", 40, 50);
  event(pin, "dblclick", 300, 200);
  assert.notEqual(canvas.contextMenu.style.display, "flex",
    "cards and pins never open the board menu");

  // Leave a board click at the future release point, then move a pin there. The old stale
  // click and the native dblclick released over empty canvas must not open the menu.
  event(canvas.root, "pointerdown", 10000, 10000);
  event(canvas.root, "pointerup", 10000, 10000);
  event(pin, "pointerdown", 300, 200);
  event(pin, "pointerup", 300, 200);
  event(pin, "pointerdown", 300, 200);
  event(canvas.root, "pointermove", 10000, 10000);
  event(canvas.root, "pointerup", 10000, 10000);
  assert.deepEqual(actions.at(-1), { type: "move", ref: "p:menuPin", noteId: "", x: 10000, y: 10000 });
  assert.notEqual(canvas.contextMenu.style.display, "flex",
    "releasing a moved pin on empty canvas does not open the menu");

  event(canvas.root, "pointerdown", 10000, 10000);
  event(canvas.root, "pointerup", 10000, 10000);
  assert.notEqual(canvas.contextMenu.style.display, "flex",
    "a stale board click cannot pair with the pin release");

  event(canvas.root, "dblclick", 10000, 10000);
  assert.notEqual(canvas.contextMenu.style.display, "flex",
    "a native dblclick at the pin release point is ignored");

  const fresh = new JournalCanvas({ onSelectNote() {},
    onCreateNoteAt: (...args) => calls.push(["create", ...args]) });
  document.body.append(fresh.root);
  fresh.update(notes, layout);
  const createsBefore = calls.filter(call => call[0] === "create").length;
  event(fresh.root, "dblclick", 12000, 12000);
  assert.equal(calls.filter(call => call[0] === "create").length, createsBefore + 1,
    "a genuine empty-canvas double click still opens one creation menu");
  const [, x, y] = calls.at(-1);
  assert.deepEqual([x, y, calls.at(-1)[3].clientX, calls.at(-1)[3].clientY], [12000, 12000, 12000, 12000]);
  fresh.disconnectGeometry();
  fresh.root.remove();
  canvas.disconnectGeometry();
  canvas.root.remove();
});

test("pin drag repaints attached threads and pin links in place before release", async () => {
  await makeNote("# Drag Pin A", 40, 40);
  await makeNote("# Drag Pin B", 560, 340);
  const notes = notesStore.getAllNotes();
  const a = noteByBody("# Drag Pin A");
  const b = noteByBody("# Drag Pin B");
  assert.ok(a && b);
  await requestWrite({ type: "boardPinAction", action: { type: "add", noteId: a.id, x: 0.25, y: 0.75 } });
  await requestWrite({ type: "boardPinAction", action: { type: "add", noteId: "", x: 900, y: 700 } });
  await tick();
  const layout = structuredClone(notesStore.getLayout());
  const ownedId = Object.keys(layout.pins).find(id => layout.pins[id].noteId === a.id);
  const freeId = Object.keys(layout.pins).find(id => layout.pins[id].noteId === "");
  assert.ok(ownedId && freeId);
  layout.pinLinks = { dragPinLink: {
    source: `p:${ownedId}`, target: `p:${freeId}`, label: "pin link",
    color: "", secondaryColor: "", material: "linen", thickness: 2.6, slack: 0.09,
    pattern: "continuous", ends: "standard"
  } };
  const dragNotes = structuredClone(notes);
  const linkId = "dragNormalLink";
  dragNotes.find(note => note._id === a.id).system.links = [{
    id: linkId, targetId: b.id, sourcePinRef: `p:${ownedId}`, sourceAnchorId: "",
    targetPinRef: "", targetAnchorId: "main", sourceSide: "right", targetSide: "left",
    color: "", label: "normal"
  }];
  const actions = [];
  const movedCards = [];
  const canvas = new JournalCanvas({ onSelectNote() {},
    onMoveCard: (...args) => { movedCards.push(args); },
    onBoardPinAction: action => { actions.push(action); } });
  document.body.append(canvas.root);
  canvas.pinsEnabled = true;
  canvas.update(dragNotes, layout);
  const normalPath = canvas.svg.querySelector(`g[data-id="${linkId}"] .jn-thread-layer`);
  const pinGroup = canvas.pinLinksSvg.querySelector('[data-pin-link="dragPinLink"]');
  const pinPath = pinGroup.querySelector(".jn-thread-layer");
  assert.ok(normalPath?.getAttribute("d") && pinPath?.getAttribute("d"));
  const beforeNormal = normalPath.getAttribute("d");
  const beforePin = pinPath.getAttribute("d");
  const pin = canvas.root.querySelector(`[data-pin-ref="p:${ownedId}"]`);
  assert.ok(pin);
  const startLeft = Number.parseFloat(canvas.cardEls.get(a.id).style.left);

  event(pin, "pointerdown", 100, 100);
  event(pin, "pointerup", 100, 100);
  event(pin, "pointerdown", 100, 100);
  const target = { x: 1960, y: 1760 };
  const [sx, sy] = screenPoint(canvas, target.x, target.y);
  event(canvas.root, "pointermove", sx, sy);
  assert.equal(canvas.pinLayer.querySelector(".jn-moving-pin"), null,
    "an attached board pin moves its owner, not a free pin ghost");
  assert.equal(Number.parseFloat(canvas.cardEls.get(a.id).style.left), startLeft + 1860,
    "the owning card follows the pin handle before release");
  assert.equal(actions.length, 0, "no write happens on pointermove");

  await frame();
  assert.notEqual(normalPath.getAttribute("d"), beforeNormal,
    "the attached normal thread follows the owner before release");
  const afterPin = canvas.pinLinksSvg.querySelector('[data-pin-link="dragPinLink"] .jn-thread-layer');
  assert.ok(afterPin && afterPin.getAttribute("d") !== beforePin,
    "the attached pin link follows the owner before release");
  assert.ok(canvas.pinLinksSvg.querySelector('[data-pin-link="dragPinLink"]'));
  assert.equal(canvas.pinLinksSvg.querySelector(".jn-link-label"), null, "threads carry no text");

  event(canvas.root, "pointerup", sx, sy);
  assert.equal(movedCards.at(-1)?.[0], a.id,
    "release emits one canonical owner move");
  assert.ok(Number.isFinite(movedCards.at(-1)?.[1]) && Number.isFinite(movedCards.at(-1)?.[2]));
  assert.equal(actions.length, 0, "an attached pin never converts to a free board pin");
  assert.equal(canvas.pinOverride, null);
  canvas.disconnectGeometry();
  canvas.root.remove();
});

test("dragging a note pin never uses percent positions or snaps back before its write", async () => {
  await makeNote("# Minor Drag", 40, 40);
  await makeNote("# Minor Drag Target", 600, 400);
  const notes = notesStore.getAllNotes();
  const a = noteByBody("# Minor Drag");
  const b = noteByBody("# Minor Drag Target");
  assert.ok(a && b);
  await requestWrite({ type: "addCardAnchor", noteId: a.id, kind: "minor", x: 0.3, y: 0.7 });
  await tick();
  const layout = notesStore.getLayout();
  const anchorId = Object.keys(layout.cards[a.id].anchors).find(id => id !== "main");
  assert.ok(anchorId);
  await requestWrite({ type: "createLink", sourceId: a.id, targetId: b.id,
    sourceAnchorId: anchorId, targetAnchorId: "main" });
  await tick();
  const link = readLinks(notesStore.getNote(a.id)).find(item => item.targetId === b.id);
  assert.ok(link);
  const movedCards = [];
  const canvas = new JournalCanvas({ onSelectNote() {},
    onMoveCard: (...args) => { movedCards.push(args); } });
  document.body.append(canvas.root);
  canvas.pinsEnabled = true;
  canvas.update(notesStore.getAllNotes(), notesStore.getLayout());
  const pin = canvas.root.querySelector(`[data-pin-ref="n:${a.id}:${anchorId}"]`);
  const path = canvas.svg.querySelector(`g[data-id="${link.id}"] .jn-thread-layer`);
  assert.ok(pin && path?.getAttribute("d"));
  const before = { left: pin.style.left, top: pin.style.top };
  const beforePath = path.getAttribute("d");
  const startLeft = Number.parseFloat(canvas.cardEls.get(a.id).style.left);
  assert.match(before.left, /px$/);

  event(pin, "pointerdown", 100, 100);
  event(pin, "pointerup", 100, 100);
  event(pin, "pointerdown", 100, 100);
  const target = { x: 980, y: 780 };
  const [sx, sy] = screenPoint(canvas, target.x, target.y);
  event(canvas.root, "pointermove", sx, sy);
  await frame();
  assert.notEqual(path.getAttribute("d"), beforePath,
    "a link attached by anchor id follows the moving owner");
  assert.equal(canvas.pinLayer.querySelector(".jn-moving-pin"), null,
    "an attached anchor pin moves its owner instead of becoming a free pin");
  assert.equal(Number.parseFloat(canvas.cardEls.get(a.id).style.left), startLeft + 880,
    "the owner follows the pin handle by the world delta");
  assert.equal(canvas.pinOverride, null, "no percent/free-pin override is created");

  event(canvas.root, "pointerup", sx, sy);
  assert.equal(movedCards.at(-1)?.[0], a.id,
    "release moves the owning note once");
  assert.ok(Number.isFinite(movedCards.at(-1)?.[1]));
  assert.equal(canvas.pinOverride, null);
  assert.equal(pin.style.visibility, "", "the stored pin is visible again after the move");
  assert.match(pin.style.left, /px$/,
    "the pin keeps a normalized world position relative to its moved owner");
  canvas.disconnectGeometry();
  canvas.root.remove();
});

test("moving a legacy minor anchor migrates its link endpoint without changing the link", async () => {
  const a = notesStore.getAllNotes().find(note => note.system.body === "# Pin A");
  const b = notesStore.getAllNotes().find(note => note.system.body === "# Pin B");
  await requestWrite({ type: "addCardAnchor", noteId: a.id, kind: "minor", x: 0.3, y: 0.4 });
  await tick();
  const before = notesStore.getLayout();
  const anchorId = Object.keys(before.cards[a.id].anchors).find(id => id !== "main");
  assert.ok(anchorId);
  await requestWrite({ type: "createLink", sourceId: a.id, targetId: b.id,
    sourceAnchorId: anchorId, targetAnchorId: "main" });
  await tick();
  const originalLink = readLinks(notesStore.getNote(a.id)).find(link => link.targetId === b.id);
  assert.ok(originalLink);
  await requestWrite({ type: "boardPinAction", action: { type: "move",
    ref: `n:${a.id}:${anchorId}`, noteId: "", x: 720, y: 410 } });
  await tick();
  const after = notesStore.getLayout();
  const savedLink = readLinks(notesStore.getNote(a.id)).find(link => link.id === originalLink.id);
  assert.equal(savedLink.sourcePinRef.startsWith("p:"), true);
  assert.equal(savedLink.sourceAnchorId, "");
  assert.equal(after.cards[a.id].anchors[anchorId], undefined);
  assert.deepEqual([after.pins[savedLink.sourcePinRef.slice(2)].noteId,
    after.pins[savedLink.sourcePinRef.slice(2)].x,
    after.pins[savedLink.sourcePinRef.slice(2)].y], ["", 720, 410]);
  const canvas = new JournalCanvas({ onSelectNote() {} });
  document.body.append(canvas.root);
  canvas.update(notesStore.getAllNotes(), after);
  assert.ok(canvas.root.querySelector(`.jn-board-pin-control[data-pin-ref="${savedLink.sourcePinRef}"]`));
  assert.ok(canvas.root.querySelector(`g[data-id="${savedLink.id}"] path`),
    "the original connection still renders after reload");
  canvas.disconnectGeometry();
  canvas.root.remove();
});

test("duplicate legacy anchors render one pin and no small endpoint dots", () => {
  const aId = "pinstack00000001";
  const bId = "pinstack00000002";
  const note = (id, links = []) => ({
    _id: id, name: id,
    system: {
      style: "sticky", authorId: user.id, blocks: [], links,
      attachment: { mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "enamel" }
    }
  });
  const links = [
    { id: "dup", targetId: bId, sourceAnchorId: "dup1", targetAnchorId: "main" },
    { id: "legacy", targetId: bId, sourcePoint: { x: 1, y: 0.5 }, targetPoint: { x: 0, y: 0.5 } }
  ];
  const layout = {
    cards: {
      [aId]: { x: 0, y: 0, width: 200, height: 100, rotation: 0, anchors: {
        main: { kind: "main", x: 0.5, y: 0, createdBy: user.id },
        dup1: { kind: "minor", x: 0.5, y: 0, createdBy: user.id },
        dup2: { kind: "minor", x: 0.5, y: 0, createdBy: user.id }
      } },
      [bId]: { x: 400, y: 0, width: 200, height: 100, rotation: 0, anchors: {
        main: { kind: "main", x: 0.5, y: 0, createdBy: user.id }
      } }
    },
    labels: {}
  };
  const canvas = new JournalCanvas({ onSelectNote() {} });
  document.body.append(canvas.root);
  canvas.pinsEnabled = true;
  try {
    canvas.update([note(aId, links), note(bId)], layout);
    const pins = canvas.root.querySelectorAll(`.jn-pin-layer [data-note-id="${aId}"]`);
    assert.equal(pins.length, 1, "three coincident anchors paint one physical pin");
    assert.equal(pins[0].dataset.anchorId, "main", "the main pin is the canonical visible pin");
    const endpoints = [...canvas.svg.querySelectorAll(".jn-thread-pin:not(.jn-board-pin)")];
    assert.ok(endpoints.length > 0);
    assert.ok(endpoints.every(pin => pin.classList.contains("jn-thread-pin-attached")),
      "with pins enabled there are no small SVG endpoint pins, including legacy point-only links");
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test("deferred render measures a reconnected auto-sized rotated card before placing pins", () => {
  const noteId = "pinMeasure000001";
  const note = {
    _id: noteId, name: "Tall measured note",
    system: {
      style: "sticky", authorId: user.id, blocks: [], links: [],
      attachment: { mainPinEnabled: true, pinStyle: "enamel" }
    }
  };
  const baseCard = { x: 120, y: 80, rotation: 23, anchors: {} };
  const anchors = {
    main: { kind: "main", x: 0.5, y: 0, createdBy: user.id },
    inner: { kind: "minor", x: 0.31, y: 0.62, createdBy: user.id }
  };
  const card = { ...baseCard, anchors };
  const layout = {
    cards: { [noteId]: card },
    labels: {},
    pins: {
      attached: { noteId, x: 0.78, y: 0.23, isDefault: false },
      free: { noteId: "", x: 900, y: 430, isDefault: false }
    },
    pinLinks: {
      attachedWire: { source: "p:attached", target: `n:${noteId}:main` },
      freeWire: { source: "p:free", target: `n:${noteId}:inner` }
    }
  };
  const refs = {
    main: `n:${noteId}:main`,
    inner: `n:${noteId}:inner`,
    attached: "p:attached",
    free: "p:free"
  };
  const expectedBox = { x: baseCard.x, y: baseCard.y, w: 360, h: 420, rotation: baseCard.rotation };
  const expectedPoint = ref => {
    if (ref.startsWith("p:")) {
      const data = layout.pins[ref.slice(2)];
      if (!data.noteId) return { x: data.x, y: data.y };
      return anchorWorld(expectedBox, { ...data, kind: "minor" });
    }
    return anchorWorld(expectedBox, anchors[ref.slice(ref.lastIndexOf(":") + 1)]);
  };
  const assertPins = (canvas, label) => {
    for (const ref of Object.values(refs)) {
      const el = canvas.pinLayer.querySelector(`[data-pin-ref="${ref}"]`);
      assert.ok(el, `${label}: ${ref} renders`);
      const actual = { left: Number.parseFloat(el.style.left), top: Number.parseFloat(el.style.top) };
      const expected = expectedPoint(ref);
      assert.ok(Math.abs(actual.left - expected.x) < 1e-6 && Math.abs(actual.top - expected.y) < 1e-6,
        `${label}: ${ref} at ${actual.left},${actual.top}; expected ${expected.x},${expected.y}`);
    }
  };
  const pinPaths = canvas => new Map([...canvas.pinLinkHits.querySelectorAll(".jn-pin-link-hit")]
    .map(hit => [hit.dataset.id, hit.getAttribute("d")]));

  const originalObserver = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    constructor(callback) { this.callback = callback; }
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  const canvas = new JournalCanvas({ onSelectNote() {} });
  canvas.pinsEnabled = true;
  try {
    // Create the card element while detached, then make the real (unchanged) auto-size visible
    // only when the canvas is connected. The initial anchor-free pass avoids inventing a size.
    canvas.update([note], { cards: { [noteId]: baseCard }, labels: {} }, { deferGeometry: true });
    const cardEl = canvas.cardEls.get(noteId);
    Object.defineProperty(cardEl, "offsetWidth", {
      configurable: true, get: () => canvas.root.isConnected ? 360 : 0
    });
    Object.defineProperty(cardEl, "offsetHeight", {
      configurable: true, get: () => canvas.root.isConnected ? 420 : 0
    });

    document.body.append(canvas.root);
    canvas.view = { x: 41, y: -27, k: 1.45 };
    canvas.update([note], layout);
    assertPins(canvas, "connected render");
    assert.deepEqual(canvas.cardSizes.get(noteId), { w: 360, h: 420 });
    const connectedPaths = pinPaths(canvas);
    assert.equal(connectedPaths.size, 2);

    canvas.root.remove();
    canvas.update([note], layout, { deferGeometry: true });
    assert.equal(canvas.cardSizes.has(noteId), false,
      "a detached deferred render never caches fallback dimensions");
    assert.equal(canvas.unmeasuredCards.has(noteId), true);

    // Reconnect at exactly the same real dimensions. The existing ResizeObserver never fires,
    // so only the refresh's own measurement can put the pins and thread endpoints back.
    document.body.append(canvas.root);
    canvas.refreshGeometry();
    assertPins(canvas, "immediately after reconnect");
    assert.deepEqual(pinPaths(canvas), connectedPaths,
      "pin-link thread endpoints use the measured card box, not the detached placeholder");
    assert.deepEqual(canvas.cardSizes.get(noteId), { w: 360, h: 420 });
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
    if (originalObserver) globalThis.ResizeObserver = originalObserver;
    else delete globalThis.ResizeObserver;
  }
});

test("R1: right-click cancels an idle or drawing pin tool exactly once without side effects", async () => {
  await makeNote("# R1 Pin", 30, 30);
  const note = noteByBody("# R1 Pin");
  assert.ok(note);
  const actions = [];
  const toolStates = [];
  const created = [];
  const canvas = new JournalCanvas({
    onSelectNote() {},
    onBoardPinAction: action => actions.push(action),
    onCreateNoteAt: (...args) => created.push(args),
    onPinToolChange: active => toolStates.push(active)
  });
  document.body.append(canvas.root);
  canvas.pinsEnabled = true;
  canvas.update(notesStore.getAllNotes(), notesStore.getLayout());
  try {
    const source = canvas.root.querySelector(`[data-pin-ref="n:${note.id}:main"]`);
    assert.ok(source);

    // Idle activation.
    canvas.togglePinTool();
    assert.equal(canvas.pinTool, true);
    assert.deepEqual(toolStates, [true]);
    event(canvas.root, "pointerdown", 700, 500, 2);
    event(canvas.root, "pointerup", 700, 500, 2);
    const suppressed = event(canvas.root, "contextmenu", 700, 500, 2);
    assert.equal(suppressed, false, "the cancel click never opens a browser/board menu");
    assert.equal(canvas.pinTool, false, "the right click deactivates the tool");
    assert.equal(canvas.root.classList.contains("jn-placing-pin"), false);
    assert.deepEqual(toolStates, [true, false], "the external pin button is told once");
    assert.deepEqual(actions, [], "no pin/link write is emitted");
    assert.deepEqual(created, [], "no creation menu is opened");
    assert.equal(canvas.contextMenu.style.display, "none");
    assert.ok(source.isConnected, "completed pins survive the cancellation");

    // The next ordinary right drag is the unchanged pan gesture.
    const beforePan = { ...canvas.view };
    event(canvas.root, "pointerdown", 40, 40, 2);
    event(canvas.root, "pointermove", 80, 70, -1, 2);
    event(canvas.root, "pointerup", 80, 70, 2);
    assert.deepEqual(
      [canvas.view.x - beforePan.x, canvas.view.y - beforePan.y],
      [40, 30],
      "ordinary right-drag panning still works after the cancel"
    );

    // An in-progress thread preview is cancelled too.
    canvas.togglePinTool();
    event(source, "pointerdown", 50, 50);
    event(source, "pointerup", 50, 50);
    assert.ok(canvas.root.querySelector(".jn-link-preview"), "a preview thread is armed");
    event(canvas.root, "pointermove", 600, 400);
    assert.ok(canvas.root.querySelector(".jn-link-preview"));
    event(canvas.root, "pointerdown", 600, 400, 2);
    event(canvas.root, "pointerup", 600, 400, 2);
    event(canvas.root, "contextmenu", 600, 400, 2);
    assert.equal(canvas.root.querySelector(".jn-link-preview"), null,
      "the first right-click removes the preview thread");
    assert.equal(canvas.pinInteraction, null, "transient gesture state is cleared");
    assert.equal(canvas.pinTool, true, "the tool stays armed until the next back-out");
    assert.equal(canvas.root.classList.contains("jn-placing-pin"), true);
    event(canvas.root, "pointerdown", 600, 400, 2);
    event(canvas.root, "pointerup", 600, 400, 2);
    assert.equal(canvas.pinTool, false, "the second right-click exits the tool");
    assert.equal(canvas.root.classList.contains("jn-placing-pin"), false);
    assert.deepEqual(toolStates, [true, false, true, false]);
    assert.deepEqual(actions, [], "cancelling a drawing gesture creates no link");
    assert.ok(canvas.root.querySelector(`[data-pin-ref="n:${note.id}:main"]`),
      "the source pin is untouched and still rendered");
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test("R4/R7: arming the pin tool hides the note-control column and restores it on disarm", async () => {
  await makeNote("# Column Note", 60, 60);
  const note = noteByBody("# Column Note");
  assert.ok(note);
  const canvas = new JournalCanvas({ onSelectNote() {} });
  document.body.append(canvas.root);
  canvas.pinsEnabled = true;
  canvas.update(notesStore.getAllNotes(), notesStore.getLayout());
  try {
    const card = canvas.cardEls.get(note.id);
    event(card, "pointerdown", 100, 100);
    event(card, "pointerup", 100, 100);
    const controls = canvas.root.querySelector(".jn-note-controls");
    assert.equal(controls.hidden, false, "a selected note shows its control column");

    canvas.togglePinTool();
    assert.equal(canvas.pinTool, true);
    assert.equal(controls.hidden, true, "note controls hide while drawing");
    assert.equal(canvas.floatingToolbar.hidden, true, "arming a tool does not invent a defaults inspector");
    assert.equal(canvas.rightInspector.element.hidden, true);

    canvas.togglePinTool();
    assert.equal(canvas.pinTool, false);
    assert.equal(controls.hidden, false, "disarming restores the selected-note controls");
    assert.equal(canvas.floatingToolbar.hidden, true);
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test("dragging to connect pins preserves the main pin, even after arming a thread", async () => {
  const noteId = await makeNote("# Connect without merging", 100, 100);
  const actions = [];
  const canvas = new JournalCanvas({ onBoardPinAction: action => actions.push(action) });
  document.body.append(canvas.root);
  canvas.pinsEnabled = true;
  const layout = structuredClone(notesStore.getLayout());
  layout.pins = { target: { noteId: "", x: 550, y: 280, isDefault: false } };
  canvas.update(notesStore.getAllNotes(), layout);
  try {
    const sourceRef = `n:${noteId}:main`;
    const source = canvas.pinLayer.querySelector(`[data-pin-ref="${sourceRef}"]`);
    const target = canvas.pinLayer.querySelector('[data-pin-ref="p:target"]');
    const startPoint = canvas.pins.point(sourceRef);
    const start = screenPoint(canvas, startPoint.x, startPoint.y);
    const end = screenPoint(canvas, 550, 280);

    event(source, "pointerdown", ...start);
    event(target, "pointermove", ...end);
    assert.equal(target.classList.contains("jn-pin-merge-target"), false);
    event(target, "pointerup", ...end);

    event(source, "pointerdown", ...start);
    event(source, "pointerup", ...start);
    event(target, "pointerdown", end[0] - 8, end[1]);
    event(target, "pointermove", ...end);
    event(target, "pointerup", ...end);

    assert.deepEqual(actions.map(action => [action.type, action.source, action.target]), [
      ["connect", sourceRef, "p:target"], ["connect", sourceRef, "p:target"]
    ]);
    assert.ok(source.isConnected);
    assert.equal(source.style.visibility, "");
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test('picking up a selected main pin merges on another main pin, including a release-only final target',async()=>{
  const a=await makeNote('# Merge picked source',100,700),b=await makeNote('# Merge picked target',650,700);
  for (const late of [false,true]) {
    const actions=[];
    const canvas=new JournalCanvas({onSelectNote(){},onBoardPinAction:action=>actions.push(action)});
    document.body.append(canvas.root);canvas.update(notesStore.getAllNotes(),notesStore.getLayout());
    try {
      const sourceRef=pinRef(a),targetRef=pinRef(b);
      const source=canvas.pinLayer.querySelector(`[data-pin-ref="${sourceRef}"]`);
      const target=canvas.pinLayer.querySelector(`[data-pin-ref="${targetRef}"]`);
      const start=canvas.pins.point(sourceRef),end=canvas.pins.point(targetRef);
      const startScreen=screenPoint(canvas,start.x,start.y),endScreen=screenPoint(canvas,end.x,end.y);
      const card=canvas.cardEls.get(a),before=[card.style.left,card.style.top];
      event(source,'pointerdown',...startScreen);event(source,'pointerup',...startScreen);
      event(source,'pointerdown',...startScreen);
      event(canvas.root,'pointermove',...(late?[startScreen[0]+30,startScreen[1]+30]:endScreen));
      if (!late) {assert.ok(target.classList.contains('jn-pin-merge-target'));assert.ok(target.classList.contains('jn-pin-snap'),'merge target shares the thread attachment highlight');}
      event(canvas.root,'pointerup',...endScreen);
      assert.equal(actions.length,1);
      assert.equal(actions[0].type,'merge');
      assert.equal(actions[0].source,sourceRef);assert.equal(actions[0].target,targetRef);
      assert.deepEqual([card.style.left,card.style.top],before,'merging does not move the source note');
    } finally {canvas.disconnectGeometry();canvas.root.remove();}
  }
});

test('rapid loose pin drops retire superseded ghosts and keep the newer preview under delayed replies',async()=>{
  const settle=()=>new Promise(resolve=>setTimeout(resolve,0));
  const makeHarness=()=>{
    const noteId='ghostDropNote0001';
    const note={_id:noteId,name:'Ghost drop note',system:{style:'sticky',authorId:user.id,blocks:[],links:[],
      attachment:{mainPinEnabled:true,pinStyle:'enamel'}}};
    const layout={cards:{[noteId]:{x:100,y:100,width:200,height:100,rotation:0,
      anchors:{main:{kind:'main',x:0.5,y:0,createdBy:user.id}}}},labels:{},
      pins:{a:{noteId:'',x:200,y:150,isDefault:false},b:{noteId:'',x:400,y:150,isDefault:false}},pinLinks:{}};
    const writes=[];
    const canvas=new JournalCanvas({onSelectNote(){},onBoardPinAction:action=>new Promise((resolve,reject)=>{
      writes.push({action,resolve,reject});
    })});
    document.body.append(canvas.root);canvas.pinsEnabled=true;
    canvas.update([note],structuredClone(layout));
    canvas.hasCentered=true;canvas.view={x:0,y:0,k:1};canvas.refreshGeometry();
    return {canvas,writes,note,layout};
  };
  const dragDrop=(canvas,ref,x,y)=>{
    const pin=canvas.pinLayer.querySelector(`[data-pin-ref="p:${ref}"]`);
    event(pin,'pointerdown',0,0);event(pin,'pointerup',0,0);
    event(pin,'pointerdown',0,0);event(canvas.root,'pointermove',x,y);event(canvas.root,'pointerup',x,y);
    return pin;
  };
  // Old completion arrives while the newer drop preview is still pending.
  {
    const {canvas,writes}=makeHarness();
    try {
      const a=canvas.pinLayer.querySelector('[data-pin-ref="p:a"]');
      const b=canvas.pinLayer.querySelector('[data-pin-ref="p:b"]');
      dragDrop(canvas,'a',50,300);dragDrop(canvas,'b',50,500);
      assert.equal(writes.length,2);
      assert.equal(canvas.root.querySelectorAll('.jn-moving-pin').length,1,
        'the superseded ghost is removed when the second loose drop becomes pending');
      assert.equal(a.style.visibility,'', 'the older hidden source is restored after supersession');
      assert.equal(b.style.visibility,'hidden');
      assert.equal(canvas.pinOverride?.ref,'p:b');
      writes[0].resolve(true);await settle();
      assert.equal(canvas.pendingPinDrop?.ref,'p:b','an old success cannot clear the newer pending preview');
      assert.equal(canvas.root.querySelectorAll('.jn-moving-pin').length,1);
      assert.equal(canvas.pinOverride?.ref,'p:b');
      assert.equal(b.style.visibility,'hidden');
      writes[1].resolve(false);await settle();
      assert.equal(canvas.pendingPinDrop,null);
      assert.equal(canvas.root.querySelectorAll('.jn-moving-pin').length,0);
      assert.equal(canvas.pinOverride,null);
      assert.equal(a.style.visibility,'');assert.equal(b.style.visibility,'');
    } finally {canvas.disconnectGeometry();canvas.root.remove();}
  }
  // Newer completion arrives first; the old reply that follows must not resurrect anything.
  {
    const {canvas,writes}=makeHarness();
    try {
      const a=canvas.pinLayer.querySelector('[data-pin-ref="p:a"]');
      const b=canvas.pinLayer.querySelector('[data-pin-ref="p:b"]');
      dragDrop(canvas,'a',50,300);dragDrop(canvas,'b',50,500);
      writes[1].reject(new Error('new refusal'));await settle();
      assert.equal(canvas.pendingPinDrop,null);
      assert.equal(canvas.root.querySelectorAll('.jn-moving-pin').length,0);
      assert.equal(canvas.pinOverride,null);
      assert.equal(a.style.visibility,'');assert.equal(b.style.visibility,'');
      writes[0].reject(new Error('old refusal'));await settle();
      assert.equal(canvas.root.querySelectorAll('.jn-moving-pin').length,0,'an old rejection leaves no stranded ghost');
      assert.equal(canvas.pinOverride,null);
      assert.equal(a.style.visibility,'');assert.equal(b.style.visibility,'');
    } finally {canvas.disconnectGeometry();canvas.root.remove();}
  }
  // Old rejection while the newer preview is still pending preserves that preview.
  {
    const {canvas,writes}=makeHarness();
    try {
      const a=canvas.pinLayer.querySelector('[data-pin-ref="p:a"]');
      const b=canvas.pinLayer.querySelector('[data-pin-ref="p:b"]');
      dragDrop(canvas,'a',50,300);dragDrop(canvas,'b',50,500);
      writes[0].reject(new Error('old refusal'));await settle();
      assert.equal(canvas.pendingPinDrop?.ref,'p:b');
      assert.equal(canvas.root.querySelectorAll('.jn-moving-pin').length,1);
      assert.equal(canvas.pinOverride?.ref,'p:b');
      assert.equal(b.style.visibility,'hidden');assert.equal(a.style.visibility,'');
      writes[1].resolve(false);await settle();
      assert.equal(canvas.root.querySelectorAll('.jn-moving-pin').length,0);
      assert.equal(a.style.visibility,'');assert.equal(b.style.visibility,'');
    } finally {canvas.disconnectGeometry();canvas.root.remove();}
  }
  // Cancelling a second drag keeps the first pending preview, then its reply clears cleanly.
  {
    const {canvas,writes}=makeHarness();
    try {
      const a=canvas.pinLayer.querySelector('[data-pin-ref="p:a"]');
      const b=canvas.pinLayer.querySelector('[data-pin-ref="p:b"]');
      dragDrop(canvas,'a',50,300);
      event(b,'pointerdown',0,0);event(b,'pointerup',0,0);
      event(b,'pointerdown',0,0);event(canvas.root,'pointermove',50,500);
      assert.equal(canvas.root.querySelectorAll('.jn-moving-pin').length,2,
        'the unresolved drop and active drag each own one ghost');
      canvas.root.dispatchEvent(new dom.window.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));
      assert.equal(canvas.root.querySelectorAll('.jn-moving-pin').length,1,
        'cancelling the active drag removes only its ghost');
      assert.equal(canvas.pendingPinDrop?.ref,'p:a');
      assert.equal(canvas.pinOverride?.ref,'p:a','the older pending preview keeps its live override');
      assert.equal(a.style.visibility,'hidden');assert.equal(b.style.visibility,'');
      writes[0].reject(new Error('refused'));await settle();
      assert.equal(canvas.pendingPinDrop,null);
      assert.equal(canvas.root.querySelectorAll('.jn-moving-pin').length,0);
      assert.equal(canvas.pinOverride,null);
      assert.equal(a.style.visibility,'');assert.equal(b.style.visibility,'');
    } finally {canvas.disconnectGeometry();canvas.root.remove();}
  }
});
