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
test('lost capture cancels card and loose-label gestures without writing',()=>{
  let writes=0;
  const {canvas}=mount({onLayoutMotion(){writes++;return true;}});
  try {
    const cardEl=canvas.cardEls.get(note.id);
    pointer(cardEl,'pointerdown',30,30);
    pointer(canvas.root,'pointermove',90,65);
    canvas.root.dispatchEvent(new Event('lostpointercapture',{bubbles:true}));
    pointer(canvas.root,'pointerup',90,65);
    assert.equal(writes,0);
    assert.equal(cardEl.style.left,'20px');
    const label=canvas.labelEls.get('freeLabel');
    assert.ok(label);
    pointer(label,'pointerdown',300,300);
    pointer(canvas.root,'pointermove',350,350);
    canvas.root.dispatchEvent(new Event('lostpointercapture',{bubbles:true}));
    pointer(canvas.root,'pointerup',350,350);
    assert.equal(writes,0);
    assert.equal(label.style.left,'300px');
    assert.equal(label.style.top,'300px');
  } finally {canvas.disconnectGeometry();canvas.root.remove();}
});
test('capture loss from another pointer cannot cancel the owned card gesture',()=>{
  const {canvas}=mount();
  try {
    const cardEl=canvas.cardEls.get(note.id);
    const down=new MouseEvent('pointerdown',{bubbles:true,clientX:30,clientY:30});
    Object.defineProperty(down,'pointerId',{value:7});cardEl.dispatchEvent(down);
    const move=new MouseEvent('pointermove',{bubbles:true,clientX:90,clientY:30});
    Object.defineProperty(move,'pointerId',{value:7});canvas.root.dispatchEvent(move);
    const unrelated=new Event('lostpointercapture',{bubbles:true});
    Object.defineProperty(unrelated,'pointerId',{value:8});canvas.root.dispatchEvent(unrelated);
    assert.equal(canvas.input.hasActiveGesture(),true);
    const owned=new Event('lostpointercapture',{bubbles:true});
    Object.defineProperty(owned,'pointerId',{value:7});canvas.root.dispatchEvent(owned);
    assert.equal(canvas.input.hasActiveGesture(),false);
  } finally {canvas.disconnectGeometry();canvas.root.remove();}
});

test('a rejected pending card gesture reconciles to a peer update',async()=>{
  let reject;
  const pending=new Promise((_,no)=>{reject=no;});
  const {canvas}=mount({onLayoutMotion:()=>pending});
  try {
    const cardEl=canvas.cardEls.get(note.id);
    pointer(cardEl,'pointerdown',30,30);
    pointer(canvas.root,'pointermove',80,30);
    pointer(canvas.root,'pointerup',100,30);
    const newer=structuredClone(canvas.layout);
    newer.cards[note.id].x=240;
    newer.cards[note.id].y=260;
    canvas.update(canvas.notes,newer);
    reject(new Error('refused'));
    await new Promise(resolve=>setTimeout(resolve,0));
    assert.equal(cardEl.style.left,'240px');
    assert.equal(cardEl.style.top,'260px');
  } finally {canvas.disconnectGeometry();canvas.root.remove();}
});
test('a late rejection cannot repaint a newer card gesture',async()=>{
  const pending=[];
  const {canvas}=mount({onLayoutMotion:()=>new Promise((resolve,reject)=>pending.push({resolve,reject}))});
  try {
    const cardEl=canvas.cardEls.get(note.id);
    pointer(cardEl,'pointerdown',30,30);
    pointer(canvas.root,'pointermove',80,30);
    pointer(canvas.root,'pointerup',100,30);
    assert.equal(pending.length,1);
    pointer(cardEl,'pointerdown',100,30);
    pointer(canvas.root,'pointermove',150,30);
    pointer(canvas.root,'pointerup',160,30);
    assert.equal(pending.length,2);
    const newerPreview=cardEl.style.left;
    pending[0].reject(new Error('old refusal'));
    await new Promise(resolve=>setTimeout(resolve,0));
    assert.equal(cardEl.style.left,newerPreview);
    pending[1].reject(new Error('new refusal'));
    await new Promise(resolve=>setTimeout(resolve,0));
    assert.equal(cardEl.style.left,'20px');
  } finally {canvas.disconnectGeometry();canvas.root.remove();}
});
test('a rejected pending loose label reconciles to a peer update',async()=>{
  let reject;const pending=new Promise((_,no)=>{reject=no;});
  const {canvas}=mount({onLayoutMotion:()=>pending});
  try {
    const label=canvas.labelEls.get('freeLabel');
    pointer(label,'pointerdown',300,300);
    pointer(canvas.root,'pointermove',350,300);
    pointer(canvas.root,'pointerup',370,300);
    const newer=structuredClone(canvas.layout);
    newer.labels.freeLabel.x=475;newer.labels.freeLabel.y=480;
    canvas.update(canvas.notes,newer);
    reject(new Error('refused'));
    await new Promise(resolve=>setTimeout(resolve,0));
    assert.equal(label.style.left,'475px');assert.equal(label.style.top,'480px');
  } finally {canvas.disconnectGeometry();canvas.root.remove();}
});
test('invalid assigned loose-label drop restores its own preview immediately with zero writes',()=>{
  let writes=0;
  const {canvas}=mount({onLayoutMotion(){writes++;return true;}});
  try {
    const assigned=structuredClone(canvas.layout);
    assigned.subBoards={a:{x:0,y:0,width:1200,height:900,name:'A',createdBy:gm.id}};
    assigned.labels.freeLabel.boardId='a';
    canvas.update(canvas.notes,assigned);
    const label=canvas.labelEls.get('freeLabel');
    pointer(label,'pointerdown',300,300);
    pointer(canvas.root,'pointermove',400,300);
    assert.equal(label.style.left,'400px');
    pointer(canvas.root,'pointerup',10,300);
    assert.equal(writes,0);
    assert.equal(canvas.input.hasActiveGesture(),false);
    assert.equal(label.style.left,'300px');
    assert.equal(label.style.top,'300px');
  } finally {canvas.disconnectGeometry();canvas.root.remove();}
});

test('older mixed refusal cleans card and pin during an unrelated label drag',async()=>{
  let reject,requests=0;
  const pending=new Promise((_,no)=>{reject=no;});
  const {canvas}=mount({onLayoutMotion:()=>++requests===1?pending:true});
  try {
    canvas.selection.setSelection([note.id],note.id,[],['p:freePin']);
    const cardEl=canvas.cardEls.get(note.id),label=canvas.labelEls.get('freeLabel');
    pointer(cardEl,'pointerdown',30,30);
    pointer(canvas.root,'pointermove',80,30);
    pointer(canvas.root,'pointerup',100,30);
    assert.equal(requests,1);
    const newer=structuredClone(canvas.layout);
    newer.cards[note.id].x=240;newer.cards[note.id].y=260;
    newer.pins.freePin.x=780;newer.pins.freePin.y=420;
    canvas.update(canvas.notes,newer);
    pointer(label,'pointerdown',300,300);
    pointer(canvas.root,'pointermove',350,300);
    assert.equal(label.style.left,'350px');
    reject(new Error('older refusal'));
    await new Promise(resolve=>setTimeout(resolve,0));
    assert.equal(cardEl.style.left,'240px');
    assert.equal(cardEl.style.top,'260px');
    assert.equal(canvas.groupPinOverrides.has('p:freePin'),false);
    assert.equal(label.style.left,'350px');
    assert.equal(canvas.input.hasActiveGesture(),true);
    pointer(canvas.root,'pointerup',375,300);
    assert.equal(requests,2);
    assert.equal(canvas.input.hasActiveGesture(),false);
    assert.equal(label.style.left,'375px');
  } finally {canvas.disconnectGeometry();canvas.root.remove();}
});
test('older mixed refusal cleans only unaffected members of an overlapping pin drag',async()=>{
  let reject;const pending=new Promise((_,no)=>{reject=no;});
  const {canvas}=mount({onLayoutMotion:()=>pending});
  try {
    canvas.selection.setSelection([note.id],note.id,[],['p:freePin']);
    const cardEl=canvas.cardEls.get(note.id);
    pointer(cardEl,'pointerdown',30,30);
    pointer(canvas.root,'pointermove',80,30);
    pointer(canvas.root,'pointerup',100,30);
    const newer=structuredClone(canvas.layout);
    newer.cards[note.id].x=240;newer.cards[note.id].y=260;
    newer.pins.freePin.x=780;
    canvas.update(canvas.notes,newer);
    canvas.setSelectionMode({mode:'pins',excludeMainPins:false});
    const pin=canvas.pinLayer.querySelector('[data-pin-ref="p:freePin"]');
    pointer(pin,'pointerdown',670,400);
    pointer(canvas.root,'pointermove',720,400);
    const activeX=canvas.groupPinOverrides.get('p:freePin')?.x;
    assert.ok(Number.isFinite(activeX));
    reject(new Error('older refusal'));
    await new Promise(resolve=>setTimeout(resolve,0));
    assert.equal(cardEl.style.left,'240px');
    assert.equal(canvas.groupPinOverrides.get('p:freePin')?.x,activeX);
    assert.equal(canvas.input.hasActiveGesture(),true);
    canvas.input.cancelActiveGesture();
    assert.equal(canvas.groupPinOverrides.has('p:freePin'),false);
  } finally {canvas.disconnectGeometry();canvas.root.remove();}
});
test('a rejected pending pin group clears overrides at the peer position',async()=>{
  let reject;const pending=new Promise((_,no)=>{reject=no;});
  const {canvas}=mount({onLayoutMotion:()=>pending});
  try {
    canvas.setSelectionMode({mode:'pins',excludeMainPins:false});
    const pin=canvas.pinLayer.querySelector('[data-pin-ref="p:freePin"]');
    pointer(pin,'pointerdown',600,400);
    pointer(canvas.root,'pointermove',650,400);
    pointer(canvas.root,'pointerup',670,400);
    const newer=structuredClone(canvas.layout);
    newer.pins.freePin.x=780;newer.pins.freePin.y=420;
    canvas.update(canvas.notes,newer);
    reject(new Error('refused'));
    await new Promise(resolve=>setTimeout(resolve,0));
    assert.equal(canvas.groupPinOverrides.has('p:freePin'),false);
    canvas.refreshGeometry();
    assert.equal(Number.parseFloat(canvas.pinLayer.querySelector('[data-pin-ref="p:freePin"]').style.left),780);
  } finally {canvas.disconnectGeometry();canvas.root.remove();}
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

test("inline board name editing swallows canvas pointer gestures and shortcuts while preserving drafts", () => {
  const writes = [];
  const { canvas } = mount({ onVisualBoard: action => { writes.push(action); return true; } });
  try {
    const layout = structuredClone(notesStore.getLayout());
    layout.subBoards = { a: { x: 0, y: 0, width: 1200, height: 900, name: "Board", createdBy: gm.id } };
    layout.cards[note.id] = { ...layout.cards[note.id], boardId: "a", x: 100, y: 100 };
    canvas.view = { x: 0, y: 0, k: 1 };
    canvas.hasCentered = true;
    canvas.update(notesStore.getAllNotes(), layout);
    const name = canvas.world.querySelector(".jn-board-names .jn-board-name");
    assert.ok(name);
    const beforeView = { ...canvas.view };
    pointer(name, "dblclick", 120, 120);
    const input = name.querySelector("input");
    assert.ok(input);
    assert.equal(input.value, "Board");
    pointer(input, "pointerdown", 120, 120);
    pointer(canvas.root, "pointermove", 200, 200);
    pointer(canvas.root, "pointerup", 200, 200);
    assert.equal(canvas.input.hasActiveGesture(), false);
    assert.deepEqual(canvas.view, beforeView, "pointer interactions in the editor never pan or drag the canvas");
    assert.equal(name.querySelector("input"), input, "the editor remains active after pointer input");
    input.value = "Draft";
    input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true }));
    input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true }));
    assert.equal(input.value, "Draft");
    assert.equal(writes.length, 0, "canvas shortcuts do not act while editing the name");
    const cardEl = canvas.cardEls.get(note.id);
    const beforeLeft = cardEl.style.left;
    pointer(cardEl, "pointerdown", 120, 120);
    pointer(canvas.root, "pointermove", 300, 300);
    pointer(canvas.root, "pointerup", 300, 300);
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0], { action: "rename", id: "a", name: "Draft" });
    assert.equal(canvas.input.hasActiveGesture(), false);
    assert.equal(cardEl.style.left, beforeLeft, "the click that ends editing does not start a drag");
    assert.equal(name.querySelector("input"), null);
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});
