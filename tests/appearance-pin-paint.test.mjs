/**
 * Stage 4 canonical pin paint.
 *
 * Attached note pins and board/free pins paint through `appearance.renderers.renderPin`
 * when the host supplies resolver callbacks and the facade. The logical anchor/pin point,
 * every reference, board-pin link endpoint and the legacy CSS look stay untouched when
 * those seams are absent.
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
const gm = makeUser("PinPaintGM000001", { isGM: true, name: "GM" });
const player = makeUser("PinPaintPlayer01", { name: "Player" });
gm.color = "#3366cc";
player.color = "#cc3366";
const env = installFoundry({ user: gm, users: [gm, player] });
await makeContainers(env);
const { registerSocket } = await import("../scripts/socket.mjs");
const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");
const { renderPin } = await import("../scripts/appearance/render/pin.mjs");
const { resolvePin } = await import("../scripts/appearance/resolve/pin.mjs");
const { builtinDefinitions } = await import("../scripts/appearance/builtins.mjs");
const { anchorWorld } = await import("../scripts/anchors.mjs");
const { boardPinRef, pinRef } = await import("../scripts/board-pins.mjs");
registerSocket();

const SKIN = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
const ATTACHMENT = { mainPinEnabled: true, mainSnapRadius: 1, minorSnapRadius: 1, pinStyle: "enamel" };
const NEUTRAL = "#8d8d97";

const customDefinition = (id, size, attachment = { x: 0.5, y: 0.5 }) => ({
  schemaVersion: 1, id, provider: "ext", kind: "pin", label: id,
  defaults: {
    artwork: { type: "builtin", style: "enamel" },
    size: { width: size, height: size },
    attachment
  }
});
const definitions = [
  ...builtinDefinitions(),
  customDefinition("ext:small-pin", 8),
  customDefinition("ext:big-pin", 80),
  customDefinition("ext:offset-pin", 40, { x: 0, y: 0 })
];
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
const event = (target, type, x = 0, y = 0, button = 0) => target.dispatchEvent(
  new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button }));
const key = (target, value) => target.dispatchEvent(
  new KeyboardEvent("keydown", { key: value, bubbles: true, cancelable: true }));

const makeNote = (id, body, extra = {}) => ({
  _id: id,
  name: `jn-note-${id}`,
  system: { body, layout: "plain", skin: SKIN, authorId: gm.id, links: [], attachment: ATTACHMENT, ...extra }
});
const card = (x, y, anchors = {}) => ({ x, y, rotation: 0, anchors });
const anchor = (kind, x, y, appearance = null) => ({
  kind, x, y, createdBy: gm.id, ...(appearance ? { appearance } : {})
});
const makeLayout = (notes, extra = {}) => ({
  cards: Object.fromEntries(notes.map((note, index) => [note._id, card(10 + index * 340, 20)])),
  labels: {}, pins: {}, pinLinks: {}, ...extra
});

function makeCanvas({ canonical = true, extra = {} } = {}) {
  let layout = null;
  const contexts = [];
  const actions = [];
  const callbacks = {
    onSelectNote() {},
    onBoardPinAction: action => actions.push(action),
    ...(canonical ? {
      resolvePinAppearance(context) {
        contexts.push(context);
        const raw = context.attached
          ? layout?.cards?.[context.noteId]?.anchors?.[context.anchorId]?.appearance
          : layout?.pins?.[context.pinId]?.appearance;
        if (!raw) return null;
        const creator = context.attached
          ? layout?.cards?.[context.noteId]?.anchors?.[context.anchorId]?.createdBy || gm.id
          : layout?.pins?.[context.pinId]?.createdBy || null;
        const value = resolveValue(raw, creator);
        // The host callback preserves the requested ID so a missing definition is retained in
        // data attributes while renderPin paints its enamel fallback.
        return { ...value, definitionId: raw.definitionId ?? value.definitionId };
      }
    } : {}),
    ...extra
  };
  const canvas = new JournalCanvas(callbacks);
  if (canonical) canvas.setAppearance(facade, null);
  canvas.pinsEnabled = true;
  document.body.append(canvas.root);
  canvas.root.getBoundingClientRect = () => fakeRect(1200, 800);
  canvas.setLayout = value => { layout = value; return value; };
  return { canvas, contexts, actions, getLayout: () => layout };
}

function cleanup(canvas) {
  canvas.disconnectGeometry();
  canvas.root.remove();
}

const pinEl = (canvas, ref) => canvas.root.querySelector(`[data-pin-ref="${ref}"]`);
const artOf = pin => pin?.querySelector(".jn-pin-appearance-art");

test('dragging a board frame moves attached and free pins before the server acknowledgement',()=>{
  const note=makeNote('BoardMovingNote','# Moving');
  const layout=makeLayout([note],{
    subBoards:{moving:{x:0,y:0,width:1200,height:900,createdBy:gm.id}},
    pins:{inside:{noteId:'',x:600,y:300,boardId:'moving'},outside:{noteId:'',x:1600,y:300}},
    pinLinks:{movingLink:{source:'n:BoardMovingNote:main',target:'p:inside'}}
  });
  layout.cards[note._id]={x:300,y:200,boardId:'moving',rotation:0,anchors:{main:anchor('main',.5,0)}};
  const {canvas}=makeCanvas({canonical:false});canvas.setLayout(layout);canvas.update([note],layout);
  canvas.view={x:0,y:0,k:1};canvas.viewport.applyTransform();canvas.refreshGeometry();
  const position=ref=>{const el=pinEl(canvas,ref);return {x:parseFloat(el.style.left),y:parseFloat(el.style.top)};};
  const mainBefore=position('n:BoardMovingNote:main'),freeBefore=position('p:inside');
  const path=()=>canvas.pinLinksSvg.querySelector('[data-pin-link="movingLink"] .jn-thread-layer')?.getAttribute('d');
  const beforePath=path();
  try {
    const frame=canvas.visualBoards.elements.get('moving').querySelector('[data-board-move]');
    event(frame,'pointerdown',10,10);event(canvas.root,'pointermove',210,110);canvas.refreshGeometry();
    assert.deepEqual(position('n:BoardMovingNote:main'),{x:mainBefore.x+200,y:mainBefore.y+100});
    assert.deepEqual(position('p:inside'),{x:freeBefore.x+200,y:freeBefore.y+100});
    assert.deepEqual(position('p:outside'),{x:1600,y:300});
    assert.notEqual(path(),beforePath,'thread endpoints move in the same frame');
    event(canvas.root,'pointerup',210,110);canvas.refreshGeometry();
    assert.deepEqual(position('p:inside'),{x:freeBefore.x+200,y:freeBefore.y+100},'preview remains during pending save');
    canvas.visualBoards.clearPending('moving');canvas.refreshGeometry();
    assert.deepEqual(position('p:inside'),freeBefore,'a rejected move restores pins');
    assert.deepEqual(position('n:BoardMovingNote:main'),mainBefore);
    assert.equal(canvas.groupPinOverrides.has('p:inside'),false);
  } finally {cleanup(canvas);}
});

test('a rear card pin is hidden under a front card and reappears after separation',()=>{
  for (const canonical of [false,true]) {
    const back=makeNote('CoverRear','# Rear'),front=makeNote('CoverFront','# Front');
    const layout=makeLayout([back,front]);
    for (const note of [back,front]) layout.cards[note._id].anchors={main:anchor('main',.5,0,{definitionId:'journalinator:pin-enamel'})};
    const {canvas}=makeCanvas({canonical});canvas.setLayout(layout);canvas.update([back,front],layout);
    const boxes=new Map([[back._id,{x:0,y:0,w:200,h:200,rotation:0}],[front._id,{x:50,y:-30,w:200,h:160,rotation:0}]]);
    canvas._boxMap=()=>boxes;
    try {
      canvas.pins.syncPositions();
      assert.equal(pinEl(canvas,'n:CoverRear:main').classList.contains('jn-pin-occluded'),true);
      assert.equal(pinEl(canvas,'n:CoverFront:main').classList.contains('jn-pin-occluded'),false);
      boxes.get(front._id).x=400;canvas.pins.syncPositions();
      assert.equal(pinEl(canvas,'n:CoverRear:main').classList.contains('jn-pin-occluded'),false);
      boxes.set(front._id,{x:0,y:-100,w:200,h:200,rotation:45});canvas.pins.syncPositions();
      assert.equal(pinEl(canvas,'n:CoverRear:main').classList.contains('jn-pin-occluded'),true,'rotated foreground paper also covers pins');
      canvas.world.insertBefore(canvas.cardEls.get(front._id),canvas.cardEls.get(back._id));canvas.pins.syncPositions();
      assert.equal(pinEl(canvas,'n:CoverRear:main').classList.contains('jn-pin-occluded'),false,'DOM stacking order decides which paper is in front');
    } finally {cleanup(canvas);}
  }
});
const headFill = pin => pin?.querySelector('.jn-amber-pin-gem')?.dataset.playerColor
  ?? pin?.querySelector(".jn-pin-appearance-art .jn-ap-pin feFlood")?.getAttribute("flood-color");

test('drag ghosts keep every selected Amber artwork and player tint without duplicating SVG ids',()=>{
  for (const style of ['default','enamel','brass','iron','wood','decorative','wax']) {
    const note=makeNote('PaintDragPin','# Drag');
    const layout=makeLayout([note],{pins:{dragPin:{noteId:'',x:700,y:400,
      appearance:{definitionId:`journalinator:pin-${style}`,playerId:player.id}}}});
    const {canvas}=makeCanvas();canvas.setLayout(layout);canvas.update([note],layout);
    try {
      const source=pinEl(canvas,'p:dragPin');
      const href=artOf(source).querySelector('image').getAttribute('href');
      const color=headFill(source),id=artOf(source).querySelector('filter').id;
      event(source,'pointerdown',700,400);event(source,'pointerup',700,400);
      event(source,'pointerdown',700,400);event(canvas.root,'pointermove',850,500);
      const ghost=canvas.root.querySelector('.jn-moving-pin');
      assert.ok(ghost,style);
      assert.equal(artOf(ghost).querySelector('image').getAttribute('href'),href,style);
      assert.equal(headFill(ghost),color,style);
      assert.equal(ghost.dataset.pinDefinition,source.dataset.pinDefinition);
      assert.notEqual(artOf(ghost).querySelector('filter').id,id,'SVG ids are unique per instance');
      assert.equal(ghost.hasAttribute('data-pin-ref'),false,'a ghost is not another merge target');
      assert.equal(ghost.style.visibility,'');
      event(canvas.root,'pointermove',860,510);
      assert.equal(canvas.root.querySelector('.jn-moving-pin'),ghost,'moving reuses the same artwork');
      event(canvas.root,'pointercancel',860,510);
    } finally {cleanup(canvas);}
  }
});

test("attached and free pins use renderPin while legacy CSS pins stay unchanged", () => {
  const a = makeNote("PaintPinA", "# A");
  const b = makeNote("PaintPinB", "# B");
  const notes = [a, b];
  const layout = makeLayout(notes, {
    cards: {
      [a._id]: card(10, 20, {
        main: anchor("main", 0.5, 0, { definitionId: "journalinator:pin-enamel", playerId: gm.id }),
        minor: anchor("minor", 0.5, 0.5, { definitionId: "journalinator:pin-brass", playerId: player.id })
      }),
      [b._id]: card(350, 20, {
        main: anchor("main", 0.5, 0, { definitionId: "journalinator:pin-enamel", playerId: gm.id })
      })
    },
    pins: {
      free1: { noteId: "", x: 600, y: 300, appearance: { definitionId: "journalinator:pin-wood", playerId: gm.id } },
      owned1: { noteId: a._id, x: 0.3, y: 0.4, appearance: { definitionId: "journalinator:pin-iron", playerId: player.id } }
    },
    pinLinks: {
      p1: { source: boardPinRef("free1"), target: pinRef(a._id, "main") }
    }
  });

  const canonical = makeCanvas();
  canonical.canvas.setLayout(layout);
  canonical.canvas.update(notes, layout);
  const mainPin = pinEl(canonical.canvas, pinRef(a._id, "main"));
  const minorPin = pinEl(canonical.canvas, pinRef(a._id, "minor"));
  const freePin = pinEl(canonical.canvas, boardPinRef("free1"));
  const ownedPin = pinEl(canonical.canvas, boardPinRef("owned1"));
  for (const pin of [mainPin, minorPin, freePin, ownedPin]) {
    assert.ok(pin.classList.contains("jn-pin-appearance"), "canonical button class");
    assert.ok(artOf(pin)?.querySelector(".jn-ap-pin"), "renderPin output is mounted");
  }
  assert.match(mainPin.className, /jn-pin\b/);
  assert.match(mainPin.className, /jn-pin-main/);
  assert.match(mainPin.className, /jn-pin-style-enamel/);
  assert.equal(mainPin.dataset.pinRef, pinRef(a._id, "main"));
  assert.equal(mainPin.dataset.noteId, a._id);
  assert.equal(mainPin.dataset.anchorId, "main");
  assert.equal(mainPin.dataset.anchorKind, "main");
  assert.equal(mainPin.dataset.pinStyle, "enamel");
  assert.equal(freePin.dataset.pinRef, boardPinRef("free1"));
  assert.equal(freePin.dataset.noteId, "");
  assert.ok(freePin.classList.contains("jn-board-pin-control"));

  assert.ok(canonical.contexts.some(context =>
    context.attached === true && context.noteId === a._id && context.anchorId === "main"));
  assert.ok(canonical.contexts.some(context =>
    context.attached === false && context.pinId === "free1"));
  assert.ok(canonical.contexts.some(context =>
    context.attached === false && context.pinId === "owned1"),
    "a note-owned board pin keeps its board-pin identity");

  const mainPoint = anchorWorld(canonical.canvas.cardBox(a._id), layout.cards[a._id].anchors.main);
  assert.equal(Number.parseFloat(mainPin.style.left), mainPoint.x);
  assert.equal(Number.parseFloat(mainPin.style.top), mainPoint.y);

  const legacy = makeCanvas({ canonical: false });
  legacy.canvas.setLayout(layout);
  legacy.canvas.update(notes, layout);
  const legacyMain = pinEl(legacy.canvas, pinRef(a._id, "main"));
  const legacyFree = pinEl(legacy.canvas, boardPinRef("free1"));
  for (const pin of [legacyMain, legacyFree]) {
    assert.equal(pin.classList.contains("jn-pin-appearance"), false);
    assert.equal(artOf(pin), null);
    assert.ok(pin.classList.contains("jn-pin-style-enamel"));
  }
  assert.equal(legacyMain.dataset.pinRef, pinRef(a._id, "main"));
  assert.equal(legacyFree.dataset.pinRef, boardPinRef("free1"));

  const canonicalLink = canonical.canvas.pinLinksSvg
    .querySelector('[data-pin-link="p1"] .jn-thread-layer')?.getAttribute("d");
  const legacyLink = legacy.canvas.pinLinksSvg
    .querySelector('[data-pin-link="p1"] .jn-thread-layer')?.getAttribute("d");
  assert.ok(canonicalLink);
  assert.equal(canonicalLink, legacyLink, "board-pin link endpoints are unchanged");

  cleanup(canonical.canvas);
  cleanup(legacy.canvas);
});

test("hit target is max(20/zoom, art) and larger art never moves the logical point", () => {
  const note = makeNote("PaintPinHit", "# Hit");
  const notes = [note];
  const layout = makeLayout(notes, {
    pins: {
      small: { noteId: "", x: 400, y: 300, appearance: { definitionId: "ext:small-pin", playerId: null } },
      big: { noteId: "", x: 600, y: 300, appearance: { definitionId: "ext:big-pin", playerId: null } },
      offset: { noteId: "", x: 800, y: 300, appearance: { definitionId: "ext:offset-pin", playerId: null } }
    }
  });
  const { canvas } = makeCanvas();
  canvas.setLayout(layout);
  canvas.update(notes, layout);
  const small = pinEl(canvas, boardPinRef("small"));
  const big = pinEl(canvas, boardPinRef("big"));
  const offset = pinEl(canvas, boardPinRef("offset"));
  const widthOf = pin => Number.parseFloat(pin.style.width);
  const leftOf = pin => Number.parseFloat(pin.style.left);
  const topOf = pin => Number.parseFloat(pin.style.top);

  assert.equal(widthOf(small), 20, "art smaller than the screen floor still hits at 20 world px");
  assert.equal(widthOf(big), 80, "large art owns a larger hit target");
  assert.equal(widthOf(offset), 40);
  for (const [pin, point, artSize] of [
    [small, layout.pins.small, 8],
    [big, layout.pins.big, 80],
    [offset, layout.pins.offset, 40]
  ]) {
    assert.equal(leftOf(pin), point.x, "button stays centered on the logical point");
    assert.equal(topOf(pin), point.y);
    assert.equal(artOf(pin).getAttribute("width"), String(artSize),
      "art keeps its definition-authored size");
  }
  const bigArtLeft = Number.parseFloat(artOf(big).style.left);
  const offsetArtLeft = Number.parseFloat(artOf(offset).style.left);
  assert.equal(bigArtLeft, 0, "centered attachment puts the art over the button");
  assert.equal(offsetArtLeft, widthOf(offset) / 2,
    "top-left attachment places art origin on the logical point");

  canvas.view.k = 2;
  canvas.refreshGeometry();
  assert.equal(widthOf(small), 10, "20 screen-pixel floor becomes 10 world px at 2x zoom");
  assert.ok(widthOf(small) * canvas.view.k >= 20);
  assert.equal(widthOf(big), 80, "art extent still dominates the hit target");
  assert.equal(leftOf(big), layout.pins.big.x, "zoom does not move the logical point");
  assert.equal(topOf(big), layout.pins.big.y);
  assert.equal(Number.parseFloat(artOf(big).getAttribute("width")), 80,
    "art size stays definition-authored");

  cleanup(canvas);
});

test("player color precedence, neutral fallback and missing definitions stay canonical", () => {
  const note = makeNote("PaintPinColor", "# Color");
  const notes = [note];
  const layout = makeLayout(notes, {
    pins: {
      mine: { noteId: "", createdBy: gm.id, x: 300, y: 300, appearance: { definitionId: "journalinator:pin-enamel", playerId: null, color: "#000000" } },
      theirs: { noteId: "", createdBy: player.id, x: 450, y: 300, appearance: { definitionId: "journalinator:pin-enamel", playerId: null } },
      gone: { noteId: "", createdBy: "deleted-user", x: 600, y: 300, appearance: { definitionId: "journalinator:pin-enamel", playerId: "deleted-user" } },
      missing: { noteId: "", createdBy: gm.id, x: 750, y: 300, appearance: { definitionId: "ext:missing-pin", playerId: gm.id } }
    }
  });
  const { canvas } = makeCanvas();
  canvas.setLayout(layout);
  canvas.update(notes, layout);
  const mine = pinEl(canvas, boardPinRef("mine"));
  const theirs = pinEl(canvas, boardPinRef("theirs"));
  const gone = pinEl(canvas, boardPinRef("gone"));
  const missing = pinEl(canvas, boardPinRef("missing"));

  assert.equal(headFill(mine), gm.color, "creator color paints the canonical head, ignoring stored color");
  assert.equal(headFill(theirs), player.color, "a different player color paints the same definition");
  assert.equal(headFill(gone), NEUTRAL, "unknown/deleted players use the neutral fill");
  assert.equal(missing.dataset.pinDefinition, "ext:missing-pin",
    "the stored missing definition ID is retained in data attributes");
  assert.equal(missing.dataset.pinPlayerId, gm.id);
  assert.ok(artOf(missing)?.querySelector(".jn-ap-pin-enamel"),
    "missing definitions paint the enamel fallback at the same logical point");
  assert.equal(Number.parseFloat(missing.style.left), layout.pins.missing.x);

  cleanup(canvas);
});

test("selection, drag/link creation and delete keep working with canonical pins", () => {
  const a = makeNote("PaintPinGestureA", "# A");
  const b = makeNote("PaintPinGestureB", "# B");
  const notes = [a, b];
  const layout = makeLayout(notes, {
    cards: {
      [a._id]: card(10, 20, {
        main: anchor("main", 0.5, 0, { definitionId: "journalinator:pin-enamel", playerId: gm.id })
      }),
      [b._id]: card(350, 20, {
        main: anchor("main", 0.5, 0, { definitionId: "journalinator:pin-enamel", playerId: gm.id })
      })
    },
    pins: {
      free1: { noteId: "", x: 700, y: 300, appearance: { definitionId: "journalinator:pin-brass", playerId: gm.id } }
    }
  });
  const { canvas, actions } = makeCanvas();
  canvas.setLayout(layout);
  canvas.update(notes, layout);
  const source = pinEl(canvas, pinRef(a._id, "main"));
  const target = pinEl(canvas, pinRef(b._id, "main"));

  event(source, "pointerdown", 105, 20);
  assert.equal(canvas.selectedPinRef, pinRef(a._id, "main"), "pointerdown still selects the pin");
  event(source, "pointerup", 105, 20);
  assert.ok(canvas.root.querySelector(".jn-link-preview"), "the connection preview still arms");
  event(target, "pointerdown", 445, 20);
  event(target, "pointerup", 445, 20);
  assert.deepEqual([actions.at(-1)?.type, actions.at(-1)?.source, actions.at(-1)?.target],
    ["connect", pinRef(a._id, "main"), pinRef(b._id, "main")],
    "click-to-connect still emits the same pin identities");

  const free = pinEl(canvas, boardPinRef("free1"));
  event(free, "pointerdown", 700, 300);
  event(free, "pointerup", 700, 300);
  event(free, "pointerdown", 700, 300);
  event(canvas.root, "pointermove", 760, 700);
  assert.ok(canvas.root.querySelector(".jn-moving-pin"), "the drag ghost is still created");
  event(canvas.root, "pointerdown", 760, 700);
  event(canvas.root, "pointerup", 760, 700);
  assert.deepEqual(actions.at(-1), {
    type: "move", ref: boardPinRef("free1"), noteId: "", x: 760, y: 700
  }, "canonical pins keep the existing move write");

  event(free, "pointerdown", 760, 700);
  event(free, "pointerup", 760, 700);
  assert.equal(canvas.selectedPinRef, boardPinRef("free1"));
  key(canvas.root, "Delete");
  assert.deepEqual(actions.at(-1), { type: "delete", ref: boardPinRef("free1") },
    "Delete still targets the selected canonical board pin");

  cleanup(canvas);
});


test("link-tool draft pins paint the placing player's colour immediately", () => {
  const note = makeNote("PaintDraftPin", "# Draft");
  const layout = {
    ...makeLayout([note], {
      subBoards: { board: { x: 0, y: 0, width: 1200, height: 900, name: "Board", createdBy: gm.id } }
    }),
    cards: { [note._id]: card(10, 20) }
  };
  const { canvas } = makeCanvas({
    extra: {
      resolvePinDefault: () => resolveValue({ definitionId: "journalinator:pin-enamel" }, gm.id)
    }
  });
  canvas.setLayout(layout);
  canvas.update([note], layout);
  try {
    canvas.toggleLinkTool();
    event(canvas.root, "pointerdown", 300, 300);
    event(canvas.root, "pointerup", 300, 300);
    event(canvas.root, "click", 300, 300);
    const draft = canvas.draftPins.querySelector('[data-link-draft-index="0"]');
    assert.ok(draft, "the on-board click created one draft pin");
    assert.ok(draft.classList.contains("jn-pin-appearance"), "the draft uses the canonical pin renderer");
    assert.equal(headFill(draft), gm.color, "the draft pin uses the placing player's colour, not ruby red");
  } finally { cleanup(canvas); }
});
