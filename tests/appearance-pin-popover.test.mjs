/**
 * Stage 4 selected-pin / future-pin popover.
 *
 * A selected-pin or future-pin Pin dropdown. Rows write only the changed field, never store
 * geometry, and the same surface edits the viewer's future-pin default when no pin is selected.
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
globalThis.showdown = showdown;

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const gm = makeUser("PinPopGM000000001", { isGM: true, name: "GM" });
const player = makeUser("PinPopPlayer00001", { name: "Player" });
gm.color = "#3366cc";
player.color = "#cc3366";
const env = installFoundry({ user: gm, users: [gm, player] });
await makeContainers(env);
const { registerSocket } = await import("../scripts/socket.mjs");
const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");
const { renderPin } = await import("../scripts/appearance/render/pin.mjs");
const { resolvePin } = await import("../scripts/appearance/resolve/pin.mjs");
const { builtinDefinitions } = await import("../scripts/appearance/builtins.mjs");
const { boardPinRef, pinRef } = await import("../scripts/board-pins.mjs");
registerSocket();

const SKIN = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
const ATTACHMENT = { mainPinEnabled: true, mainSnapRadius: 1, minorSnapRadius: 1, pinStyle: "enamel" };
const NEUTRAL = "#8d8d97";

const definitions = [...builtinDefinitions()];
const registry = {
  revision: 0,
  get(kind, id) {
    return definitions.find(definition => definition.kind === kind && definition.id === id) ?? null;
  }
};
const facade = {
  renderers: { renderPin: input => renderPin(input) },
  definitions: {
    list({ kind } = {}) {
      return definitions
        .filter(definition => !kind || definition.kind === kind)
        .map(definition => ({ ...definition }));
    },
    get(kind, id) {
      return definitions.find(definition => definition.kind === kind && definition.id === id) ?? null;
    }
  }
};
const colors = new Map([[gm.id, gm.color], [player.id, player.color]]);
const resolveValue = (raw, creatorPlayerId = null) => resolvePin(raw, {
  registry,
  playerColorFor: id => colors.get(id),
  creatorPlayerId
}).value;

const fakeRect = (w, h) => ({ left: 0, top: 0, width: w, height: h, right: w, bottom: h, x: 0, y: 0 });
const event = (target, type, x = 0, y = 0) => target.dispatchEvent(
  new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y }));
const escape = target => target.dispatchEvent(
  new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

const note = {
  _id: "PinPopoverNote01",
  name: "jn-note-popover",
  system: { body: "# Popover", layout: "plain", skin: SKIN, authorId: gm.id, links: [], attachment: ATTACHMENT }
};
const layout = {
  cards: {
    [note._id]: {
      x: 10, y: 20, rotation: 0,
      anchors: { main: { kind: "main", x: 0.5, y: 0, createdBy: gm.id } }
    }
  },
  labels: {},
  pins: {
    free1: { noteId: "", x: 700, y: 300, appearance: { definitionId: "journalinator:pin-enamel", playerId: null } },
    free2: { noteId: "", x: 900, y: 300, appearance: { definitionId: "journalinator:pin-brass", playerId: gm.id } }
  },
  pinLinks: {}
};

function makeCanvas({ attached = false } = {}) {
  let pinState = { definitionId: "journalinator:pin-enamel", playerId: null };
  let defaultState = { definitionId: "journalinator:pin-brass", playerId: gm.id };
  const writes = [];
  const defaultWrites = [];
  const actions = [];
  let lastResolvedContext = null;
  const resolved = (raw, context = null) => {
    const value = resolveValue(raw, context?.attached ? gm.id : null);
    return { ...value, definitionId: raw.definitionId ?? value.definitionId };
  };
  const callbacks = {
    onSelectNote() {},
    onBoardPinAction: action => actions.push(action),
    resolvePinAppearance(context) {
      lastResolvedContext = context;
      if (context.attached) {
        if (!attached) return null;
        return {
          ...resolved({ definitionId: "journalinator:pin-brass", playerId: null }, context),
          playerId: null,
          playerColor: gm.color
        };
      }
      return resolved(pinState, context);
    },
    resolvePinStored(context) {
      if (context.attached) return { definitionId: "journalinator:pin-brass", playerId: null };
      return { ...pinState };
    },
    onUpdatePinAppearance(context, fields) {
      writes.push({ context, fields });
      pinState = { ...pinState, ...fields };
      return Promise.resolve(true);
    },
    resolvePinDefault: () => resolved(defaultState),
    resolvePinDefaultStored: () => ({ ...defaultState }),
    onUpdatePinDefault(fields) {
      defaultWrites.push(fields);
      defaultState = { ...defaultState, ...fields };
      return Promise.resolve(true);
    }
  };
  const canvas = new JournalCanvas(callbacks);
  canvas.setAppearance(facade, null);
  canvas.pinsEnabled = true;
  document.body.append(canvas.root);
  canvas.root.getBoundingClientRect = () => fakeRect(1000, 800);
  canvas.update([note], layout);
  canvas.setPinState = value => { pinState = value; };
  canvas.getPinState = () => pinState;
  canvas.setDefaultState = value => { defaultState = value; };
  canvas.getLastContext = () => lastResolvedContext;
  return {
    canvas, writes, defaultWrites, actions,
    setPinState: canvas.setPinState,
    getPinState: canvas.getPinState,
    setDefaultState: canvas.setDefaultState,
    getLastContext: canvas.getLastContext
  };
}

function cleanup(canvas) {
  canvas.disconnectGeometry();
  canvas.root.remove();
}

const pinEl = (canvas, ref) => canvas.root.querySelector(`[data-pin-ref="${ref}"]`);
const popover = canvas => canvas.root.querySelector(".jn-pin-popover");
const isOpen = canvas => popover(canvas).hidden === false;
const openFromPin = (canvas, ref) => {
  const pin = pinEl(canvas, ref);
  event(pin, "pointerdown", 700, 300);
  event(pin, "pointerup", 700, 300);
  return canvas.openPinAppearance(ref);
};
const settlePinGesture = canvas => {
  event(canvas.root, "pointerdown", 5, 5);
  event(canvas.root, "pointerup", 5, 5);
};
const selectedStyle = canvas => popover(canvas).querySelector(".jn-pin-style-option.jn-pin-style-selected");
const previewFill = canvas => selectedStyle(canvas)
    ?.querySelector('.jn-amber-pin-gem')?.dataset.playerColor
    ?? selectedStyle(canvas)?.querySelector(".jn-ap-pin feFlood")?.getAttribute("flood-color");

test('right-click opens appearance for a free pin, a note pin and the note body; right-drag still pans',async()=>{
  const {canvas,writes,actions}=makeCanvas({attached:true});
  const secondary=(target,type,x=700,y=300)=>target.dispatchEvent(new MouseEvent(type,
    {button:2,clientX:x,clientY:y,bubbles:true,cancelable:true}));
  try {
    const targets=[
      [pinEl(canvas,'p:free1'),'p:free1',false],
      [pinEl(canvas,pinRef(note._id)),pinRef(note._id),true],
      [canvas.cardEls.get(note._id).querySelector('.jn-note-body'),pinRef(note._id),true]
    ];
    for (const [target,ref,attached] of targets) {
      secondary(target,'pointerdown');secondary(target,'pointerup');secondary(target,'contextmenu');
      assert.equal(isOpen(canvas),true);
      assert.equal(canvas.pinPopover.ref,ref);
      assert.equal(canvas.getLastContext().attached,attached);
      canvas.closePinPopover();
    }
    const free=pinEl(canvas,'p:free1');
    secondary(free,'pointerdown');secondary(free,'pointerup');
    popover(canvas).querySelector('[data-definition-id="journalinator:pin-iron"]').click();
    // The existing picker write path is used; opening it never creates or reconnects anything.
    await tick();
    assert.equal(writes.length,1);
    assert.deepEqual(writes[0].fields,{definitionId:'journalinator:pin-iron'});
    assert.equal(writes[0].context.pinId,'free1');
    assert.deepEqual(actions,[]);
    canvas.closePinPopover();
    const before={...canvas.view};
    secondary(free,'pointerdown');secondary(canvas.root,'pointermove',750,330);secondary(canvas.root,'pointerup',750,330);
    assert.equal(isOpen(canvas),false);
    assert.equal(canvas.view.x-before.x,50);assert.equal(canvas.view.y-before.y,30);
  } finally {cleanup(canvas);}
});

test("explicit appearance command opens an anchored popover; drag, link creation, outside, Escape and another pin close it", async () => {
  const { canvas, actions } = makeCanvas();
  const source = pinEl(canvas, "p:free1");
  source.getBoundingClientRect = () => ({ left: 200, top: 100, width: 20, height: 20, right: 220, bottom: 120 });
  openFromPin(canvas, "p:free1");
  const el = popover(canvas);
  assert.equal(isOpen(canvas), true, "the explicit selected-pin command opens the popover");
  assert.equal(canvas.selectedPinRef, boardPinRef("free1"),
    "a plain tap selects the pin without opening the popover");
  assert.equal(el.parentElement, canvas.root, "the popover is owned by the canvas root");
  assert.equal(el.style.position, "absolute", "the popover is screen-space");
  assert.ok(el.style.left && el.style.top, "the popover is anchored beside the pin");

  event(canvas.root, "pointerdown", 5, 5);
  event(canvas.root, "pointerup", 5, 5);
  assert.equal(isOpen(canvas), false, "outside press closes the popover");

  openFromPin(canvas, "p:free1");
  escape(document);
  assert.equal(isOpen(canvas), false, "Escape closes the popover");
  settlePinGesture(canvas);

  openFromPin(canvas, "p:free1");
  event(pinEl(canvas, "p:free2"), "pointerdown", 900, 300);
  assert.equal(isOpen(canvas), false, "pressing a different pin closes the previous popover");
  event(pinEl(canvas, "p:free2"), "pointerup", 900, 300);
  settlePinGesture(canvas);

  event(source, "pointerdown", 700, 300);
  event(canvas.root, "pointermove", 760, 300);
  event(canvas.root, "pointerup", 760, 300);
  assert.equal(isOpen(canvas), false, "a pin drag does not open the popover");
  settlePinGesture(canvas);

  openFromPin(canvas, "p:free1");
  assert.equal(isOpen(canvas), true);
  event(pinEl(canvas, "p:free2"), "pointerdown", 900, 300);
  event(pinEl(canvas, "p:free2"), "pointerup", 900, 300);
  assert.deepEqual([actions.at(-1)?.type, actions.at(-1)?.source, actions.at(-1)?.target],
    ["connect", boardPinRef("free1"), boardPinRef("free2")],
    "opening did not consume the existing click-to-connect flow");
  assert.equal(isOpen(canvas), false, "completing a connection does not leave the editor open");
  settlePinGesture(canvas);

  cleanup(canvas);
});

test("style grid lists every registered definition, previews live and writes the complete look", async () => {
  const { canvas, writes, getPinState, getLastContext } = makeCanvas();
  // A saved definition that no longer exists stays as a diagnostic entry with its stored ID.
  canvas.setPinState({ definitionId: "ext:missing-pin", playerId: null });
  openFromPin(canvas, "p:free1");
  const options = [...popover(canvas).querySelectorAll(".jn-pin-style-option")];
  const ids = options.map(option => option.dataset.definitionId);
  for (const definition of definitions.filter(entry => entry.kind === "pin")) {
    assert.ok(ids.includes(definition.id), `grid lists ${definition.id}`);
  }
  assert.equal(options.length, definitions.filter(entry => entry.kind === "pin").length + 1,
    "the missing saved definition is retained as an extra diagnostic entry");
  const unavailable = popover(canvas).querySelector(".jn-pin-style-unavailable");
  assert.ok(unavailable);
  assert.equal(unavailable.dataset.definitionId, "ext:missing-pin");
  assert.match(unavailable.textContent, /ext:missing-pin/);
  assert.ok(unavailable.classList.contains("jn-pin-style-selected"),
    "the retained missing definition stays visibly selected");
  for (const option of options) {
    if (!option.classList.contains("jn-pin-style-unavailable")) {
      assert.ok(option.querySelector(".jn-pin-style-preview .jn-ap-pin"),
        "each registered style option has a live renderPin preview");
    }
    assert.ok(option.getAttribute("title"), "the definition label is the tooltip");
    assert.equal(option.getAttribute("aria-label"), option.getAttribute("title"));
  }

  const brass = popover(canvas).querySelector('[data-definition-id="journalinator:pin-brass"]');
  brass.click();
  assert.equal(writes.length, 1, "the style write is immediate");
  assert.deepEqual(writes[0].fields, { definitionId: "journalinator:pin-brass" });
  assert.equal(writes[0].context, getLastContext(), "the same context object reaches resolve and update");
  assert.equal(Object.hasOwn(writes[0].fields, "x"), false);
  assert.equal(Object.hasOwn(writes[0].fields, "y"), false);
  assert.equal(Object.hasOwn(writes[0].fields, "attachment"), false);
  await tick();
  assert.equal(getPinState().definitionId, "journalinator:pin-brass");
  assert.equal(selectedStyle(canvas)?.dataset.definitionId, "journalinator:pin-brass",
    "the preview refreshes after the write");
  assert.equal(canvas.root.querySelectorAll(".jn-pin-popover").length, 1,
    "a write never opens a second editor");

  cleanup(canvas);
});

test("an attached pin with a creator keeps Use creator selected and writes null", async () => {
  const { canvas, writes, getLastContext } = makeCanvas({ attached: true });
  try {
    const ref = pinRef(note._id, "main");
    openFromPin(canvas, ref);
    await tick();
    const creator = popover(canvas).querySelector(".jn-pin-creator-color");
    assert.equal(creator.getAttribute("aria-pressed"), "true",
      "creator-follow is the selected explicit state");
    popover(canvas).querySelector('[data-definition-id="journalinator:pin-iron"]').click();
    await tick();
    assert.deepEqual(writes.at(-1).fields, { definitionId: "journalinator:pin-iron" });
    assert.deepEqual(getLastContext(), {
      attached: true, noteId: note._id, anchorId: "main"
    });
  } finally {
    cleanup(canvas);
  }
});

test("player swatches and Use creator write playerId without a literal creator color", async () => {
  const { canvas, writes, getPinState } = makeCanvas();
  canvas.setPinState({ definitionId: "journalinator:pin-enamel", playerId: gm.id });
  openFromPin(canvas, "p:free1");
  const swatches = [...popover(canvas).querySelectorAll(".jn-pin-player-swatch")];
  assert.equal(swatches.length, 2, "one swatch per Foundry user with a color");
  const gmSwatch = popover(canvas).querySelector(`[data-player-id="${gm.id}"]`);
  assert.ok(gmSwatch.classList.contains("jn-pin-player-selected"));
  assert.equal(gmSwatch.getAttribute("aria-pressed"), "true");

  const playerSwatch = popover(canvas).querySelector(`[data-player-id="${player.id}"]`);
  playerSwatch.click();
  assert.deepEqual(writes.at(-1).fields, { playerId: player.id });
  assert.equal(Object.hasOwn(writes.at(-1).fields, "playerColor"), false);
  assert.equal(Object.hasOwn(writes.at(-1).fields, "color"), false);
  await tick();
  assert.equal(getPinState().playerId, player.id);
  assert.equal(previewFill(canvas), player.color, "the live preview uses the chosen player color");
  assert.ok(popover(canvas).querySelector(`[data-player-id="${player.id}"]`)
    .classList.contains("jn-pin-player-selected"));

  const creator = popover(canvas).querySelector(".jn-pin-creator-color");
  creator.click();
  assert.deepEqual(writes.at(-1).fields, { playerId: null });
  assert.equal(Object.hasOwn(writes.at(-1).fields, "playerColor"), false);
  await tick();
  assert.equal(getPinState().playerId, null);
  assert.equal(popover(canvas).querySelector(".jn-pin-creator-color").getAttribute("aria-pressed"),
    "true", "Use creator color marks the null player selection");
  assert.equal(previewFill(canvas), NEUTRAL,
    "no user color is synthesized from the creator choice");

  cleanup(canvas);
});

test("openPinDefaults edits the viewer placement default without requiring a selected pin", async () => {
  const { canvas, defaultWrites } = makeCanvas();
  const toolbar = document.createElement("button");
  toolbar.type = "button";
  document.body.append(toolbar);
  toolbar.getBoundingClientRect = () => ({ left: 20, top: 20, width: 28, height: 28, right: 48, bottom: 48 });

  canvas.clearPinSelection?.();
  assert.equal(canvas.selectedPinRef, null);
  assert.equal(canvas.openPinDefaults(toolbar), true);
  assert.equal(popover(canvas).dataset.mode, "default");
  assert.equal(isOpen(canvas), true);
  assert.equal(selectedStyle(canvas)?.dataset.definitionId, "journalinator:pin-brass",
    "default mode shows the viewer placement pin");
  assert.match(popover(canvas).querySelector(".jn-pin-menu-context").textContent, /For new pins/);

  const wood = popover(canvas).querySelector('[data-definition-id="journalinator:pin-wood"]');
  wood.click();
  assert.deepEqual(defaultWrites.at(-1), { definitionId: "journalinator:pin-wood" });
  await tick();
  assert.equal(selectedStyle(canvas)?.dataset.definitionId, "journalinator:pin-wood");

  popover(canvas).querySelector(`[data-player-id="${player.id}"]`).click();
  assert.deepEqual(defaultWrites.at(-1), { playerId: player.id });
  await tick();
  assert.equal(previewFill(canvas), '#000000', 'decorative pins retain a black outline after a player change');

  canvas.closePinPopover();
  assert.equal(isOpen(canvas), false, "the public close method clears the default editor");
  toolbar.remove();
  cleanup(canvas);
});

test("canonical pin rendering leaves the existing pin interaction flow intact", () => {
  const { canvas, actions } = makeCanvas();
  const source = pinEl(canvas, "p:free1");
  const target = pinEl(canvas, "p:free2");
  assert.ok(source.classList.contains("jn-pin-appearance"));
  event(source, "pointerdown", 700, 300);
  assert.equal(canvas.selectedPinRef, boardPinRef("free1"));
  event(source, "pointerup", 700, 300);
  event(target, "pointerdown", 900, 300);
  event(target, "pointerup", 900, 300);
  assert.deepEqual([actions.at(-1)?.type, actions.at(-1)?.source, actions.at(-1)?.target],
    ["connect", boardPinRef("free1"), boardPinRef("free2")]);

  event(target, "pointerdown", 900, 300);
  event(target, "pointerup", 900, 300);
  canvas.root.dispatchEvent(new KeyboardEvent("keydown", {
    key: "Delete", bubbles: true, cancelable: true
  }));
  assert.deepEqual(actions.at(-1), { type: "delete", ref: boardPinRef("free2") });
  cleanup(canvas);
});
