import { TEST_SUB_BOARDS } from "./board-fixtures.mjs";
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
globalThis.sessionStorage = dom.window.sessionStorage;
globalThis.showdown = showdown;

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const gm = makeUser("GM00000000000001", { isGM: true, name: "GM" });
const env = installFoundry({ user: gm, users: [gm] });
await makeContainers(env, { boards: TEST_SUB_BOARDS });
await game.settings.set("fvtt-journalinator", "allowPlayersEditMainDesk", true);
foundry.utils.cleanHTML = html => html;
foundry.applications = { api: { DialogV2: { confirm: async () => true, wait: async () => null } } };

const socket = await import("../scripts/socket.mjs");
socket.registerSocket();
const { notesStore } = await import("../scripts/store/notes-store.mjs");
const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");
const {
  MIN_ZOOM, MAX_ZOOM, WHEEL_MAX_ZOOM, FIT_MAX_ZOOM
} = await import("../scripts/app/canvas/viewport.mjs");

const BASE_SKIN = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };

async function createNote({ x, y }) {
  const reply = await socket.requestEditReply({
    type: "createNote", body: "", layout: "plain", skin: BASE_SKIN, template: null, x, y,
    requestEdit: false
  });
  assert.equal(reply.type, "noteCreated");
  return notesStore.getNote(reply.noteId);
}

function mountCanvas(notes, layout, callbacks = {}) {
  const canvas = new JournalCanvas({ onSelectNote() {}, ...callbacks });
  document.body.append(canvas.root);
  canvas.update(notes, layout);
  for (const note of notes) canvas.cardSizes.set(note._id, { w: 220, h: 120 });
  canvas.root.getBoundingClientRect = () => ({
    left: 0, top: 0, right: 1000, bottom: 600, width: 1000, height: 600
  });
  return canvas;
}

test("fitNotes delegates to the viewport and keeps the fitted transform contract", async () => {
  const notes = [await createNote({ x: 0, y: 0 }), await createNote({ x: 300, y: 200 })];
  const changes = [];
  const canvas = mountCanvas(notes, notesStore.getLayout(), {
    onViewChange: view => changes.push(view)
  });
  try {
    const boxes = notes.map(note => {
      const box = canvas._cardBox(note._id);
      const rad = (box.rotation ?? 0) * Math.PI / 180;
      const cos = Math.abs(Math.cos(rad));
      const sin = Math.abs(Math.sin(rad));
      const rw = box.w * cos + box.h * sin;
      const rh = box.w * sin + box.h * cos;
      return {
        x: box.x + box.w / 2 - rw / 2, y: box.y + box.h / 2 - rh / 2, w: rw, h: rh
      };
    });
    const padding = 60;
    const x0 = Math.min(...boxes.map(box => box.x)) - padding;
    const y0 = Math.min(...boxes.map(box => box.y)) - padding;
    const x1 = Math.max(...boxes.map(box => box.x + box.w)) + padding;
    const y1 = Math.max(...boxes.map(box => box.y + box.h)) + padding;
    const width = x1 - x0;
    const height = y1 - y0;
    const expected = {
      x: (1000 - width) / 2 - x0,
      y: (600 - height) / 2 - y0,
      k: Math.min(FIT_MAX_ZOOM, Math.max(MIN_ZOOM, Math.min(1000 / width, 600 / height)))
    };

    const rounded = view => Object.fromEntries(Object.entries(view)
      .map(([key, value]) => [key, Math.round(value * 1e9) / 1e9]));
    assert.equal(canvas.fitNotes(), true);
    assert.deepEqual(rounded(canvas.view), rounded(expected));
    assert.equal(canvas.hasCentered, true);
    const transform = /^translate\(([-\d.e]+)px, ([-\d.e]+)px\) scale\(([-\d.e]+)\)$/
      .exec(canvas.world.style.transform);
    assert.ok(transform, "fit writes a translate/scale transform");
    assert.deepEqual(rounded({ x: Number(transform[1]), y: Number(transform[2]), k: Number(transform[3]) }),
      rounded(expected));
    assert.equal(canvas.root.style.getPropertyValue("--jn-board-zoom"), String(expected.k));
    const pattern = canvas.root.style.getPropertyValue("--jn-board-pattern-pos")
      .match(/^([-\d.e]+)px ([-\d.e]+)px$/);
    assert.ok(pattern);
    assert.deepEqual(rounded({ x: Number(pattern[1]), y: Number(pattern[2]) }),
      rounded({ x: expected.x, y: expected.y }));
    assert.deepEqual(changes.map(rounded), [rounded(expected)]);
    assert.equal(canvas.fitNotes(["missing"]), false, "a fit with no live cards reports failure");
    assert.deepEqual(rounded(canvas.view), rounded(expected));
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test("setView keeps its clamp, invalid-input and single-notification behavior", async () => {
  const notes = [await createNote({ x: 0, y: 0 })];
  const changes = [];
  const canvas = mountCanvas(notes, notesStore.getLayout(), {
    onViewChange: view => changes.push(view)
  });
  try {
    const initial = { ...canvas.view };
    assert.deepEqual(canvas.setView({ x: "no", y: 0, k: 1 }), initial);
    assert.deepEqual(canvas.view, initial, "invalid input leaves the view untouched");
    assert.equal(changes.length, 0);

    assert.deepEqual(canvas.setView({ x: 10, y: 20, k: 10 }), { x: 10, y: 20, k: MAX_ZOOM });
    assert.deepEqual(canvas.view, { x: 10, y: 20, k: MAX_ZOOM });
    assert.equal(canvas.world.style.transform, `translate(10px, 20px) scale(${MAX_ZOOM})`);
    assert.deepEqual(changes, [{ x: 10, y: 20, k: MAX_ZOOM }], "one transform emits one host view change");

    assert.deepEqual(canvas.setView({ x: 5, y: 6, zoom: 0.01 }), { x: 5, y: 6, k: MIN_ZOOM });
    assert.equal(canvas.view.k, MIN_ZOOM);
    assert.equal(canvas.root.classList.contains("jn-far-zoom"), true);
    assert.equal(canvas.root.classList.contains("jn-compact-zoom"), true);
    assert.equal(canvas.root.classList.contains("jn-marker-zoom"), true);

    assert.equal(canvas.setView({ x: 0, y: 0, k: 0.3 }).k, 0.3);
    assert.equal(canvas.root.classList.contains("jn-compact-zoom"), false);
    assert.equal(canvas.root.classList.contains("jn-marker-zoom"), false);
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test("fitBounds frames an arbitrary world rectangle without knowing what produced it", async () => {
  const notes = [await createNote({ x: 0, y: 0 })];
  const canvas = mountCanvas(notes, notesStore.getLayout());
  try {
    const before = { ...canvas.view };
    assert.equal(canvas.fitBounds({ x: 5, y: 6, w: 0, h: 10 }), false);
    assert.equal(canvas.fitBounds({ x: 0, y: 0, width: -1, height: 10 }), false);
    assert.equal(canvas.fitBounds(null), false);
    assert.deepEqual(canvas.view, before, "invalid bounds leave the view untouched");

    assert.equal(canvas.fitBounds({ x: 0, y: 0, w: 2000, h: 1000 }, { padding: 0 }), true);
    assert.deepEqual(canvas.view, { x: 0, y: 50, k: 0.5 });

    assert.equal(canvas.fitBounds({ x: 0, y: 0, width: 100, height: 100 }, { padding: 0 }), true);
    assert.equal(canvas.view.k, FIT_MAX_ZOOM, "fit never magnifies a lone object past 1");

    assert.equal(canvas.fitBounds({ x: 0, y: 0, w: 100, h: 100 },
      { padding: 0, maxZoom: 10 }), true);
    assert.equal(canvas.view.k, MAX_ZOOM, "a caller cannot raise fit above the shared ceiling");

    assert.equal(canvas.fitBounds({ x: 0, y: 0, w: 20000, h: 12000 }, { padding: 0 }), true);
    assert.equal(canvas.view.k, MIN_ZOOM, "fit uses the shared low zoom floor");
    assert.equal(canvas.root.classList.contains("jn-marker-zoom"), true);
    assert.equal(canvas.view.x, 0);
    assert.equal(canvas.view.y, 0);
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test("a newly arrived note waits for its layout card instead of flashing at the origin", async () => {
  const note = await createNote({ x: 400, y: 300 });
  const layout = notesStore.getLayout();
  const emptyLayout = { ...structuredClone(layout), cards: {} };
  const canvas = mountCanvas([], emptyLayout);
  try {
    canvas.update([note], emptyLayout);
    assert.equal(canvas.cardEls.has(note._id), false,
      "a page without a layout card is not rendered at 0,0");

    const placed = structuredClone(emptyLayout);
    placed.cards[note._id] = {
      x: 400, y: 300, rotation: 0,
      sizing: { mode: "auto", width: null, minHeight: null },
      autoSizeOrigin: { x: 510, y: 300 },
      anchors: { main: { kind: "main", x: 0.5, y: 0 } }
    };
    canvas.update([note], placed);
    assert.equal(canvas.cardEls.has(note._id), true,
      "the same note renders as soon as its card arrives");
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test("visibleWorldBounds reports the viewport in world space and honors a margin", async () => {
  const notes = [await createNote({ x: 0, y: 0 })];
  const canvas = mountCanvas(notes, notesStore.getLayout());
  try {
    canvas.setView({ x: -100, y: -50, k: 0.5 });
    assert.deepEqual(canvas.visibleWorldBounds(), {
      x: 200, y: 100, w: 2000, h: 1200
    });
    assert.deepEqual(canvas.visibleWorldBounds({ margin: 25 }), {
      x: 175, y: 75, w: 2050, h: 1250
    });
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test("wheel zoom uses the shared floor and the wheel ceiling", async () => {
  const notes = [await createNote({ x: 0, y: 0 })];
  const canvas = mountCanvas(notes, notesStore.getLayout());
  try {
    canvas.viewport.zoomAt(0, 0, 0.0001);
    assert.equal(canvas.view.k, MIN_ZOOM);
    assert.equal(canvas.root.classList.contains("jn-marker-zoom"), true);

    canvas.viewport.zoomAt(0, 0, 100);
    assert.equal(canvas.view.k, WHEEL_MAX_ZOOM);
    assert.equal(canvas.root.classList.contains("jn-marker-zoom"), false);
    assert.equal(canvas.root.classList.contains("jn-compact-zoom"), false);
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test('maximum camera zoom is native 1:1 for wheel, restored views and explicit fitting',()=>{
  const canvas=mountCanvas([],{cards:{},labels:{},pins:{},pinLinks:{}});
  canvas.root.getBoundingClientRect=()=>({left:0,top:0,width:1920,height:1080,right:1920,bottom:1080});
  try {
    assert.equal(MAX_ZOOM,1);assert.equal(WHEEL_MAX_ZOOM,1);
    canvas.setView({x:0,y:0,k:4});assert.equal(canvas.view.k,1);
    const at=canvas.viewport.toWorld(960,540),next=canvas.viewport.toWorld(961,540);
    assert.equal(next.x-at.x,1,'one screen pixel maps to one source/world pixel at maximum zoom');
    canvas.viewport.zoomAt(960,540,20);assert.equal(canvas.view.k,1);
    assert.equal(canvas.viewport.visibleWorldBounds().w,1920);
    assert.ok(Math.abs(8192/canvas.viewport.visibleWorldBounds().w-4.2666666667)<1e-8);
    canvas.fitBounds({x:0,y:0,w:10,h:10},{padding:0,maxZoom:10});assert.equal(canvas.view.k,1);
  } finally {canvas.disconnectGeometry();canvas.root.remove();}
});

test('viewport bounds copy DOMRect getters for wheel zoom, coordinates and fallback',()=>{
  const canvas=mountCanvas([],{cards:{},labels:{},pins:{},pinLinks:{}});
  try {
    const rect=new dom.window.DOMRect(40,20,1000,600);
    assert.equal(Object.hasOwn(rect,'left'),false,'jsdom DOMRect exposes left/top/right/bottom via prototype getters');
    assert.equal(Object.hasOwn(rect,'top'),false);
    canvas.canvasViewport.getBoundingClientRect=()=>new dom.window.DOMRect(0,0,0,0);
    canvas.root.getBoundingClientRect=()=>rect;
    Object.defineProperties(canvas.root,{
      clientWidth:{value:0,configurable:true},clientHeight:{value:0,configurable:true}
    });
    canvas.setView({x:0,y:0,k:0.5});
    const measured=canvas.viewport.measure();
    assert.equal(measured.left,40);
    assert.equal(measured.top,20);
    assert.equal(measured.right,1040);
    assert.equal(measured.bottom,620);
    assert.equal(measured.width,1000);
    assert.equal(measured.height,600);
    canvas.viewport.zoomAt(300,250,0.8);
    assert.ok(Number.isFinite(canvas.view.x)&&Number.isFinite(canvas.view.y),'wheel zoom keeps finite pan');
    assert.ok(Math.abs(canvas.view.x-(-156))<1e-9,`zoom x ${canvas.view.x}`);
    assert.ok(Math.abs(canvas.view.y-(-138))<1e-9,`zoom y ${canvas.view.y}`);
    assert.ok(Math.abs(canvas.view.k-0.8)<1e-12);
    assert.equal(canvas.world.style.transform,
      `translate(${canvas.view.x}px, ${canvas.view.y}px) scale(0.8)`);
    const world=canvas.viewport.toWorld(300,250);
    assert.ok(Math.abs(world.x-520)<1e-6&&Math.abs(world.y-460)<1e-6,`toWorld ${JSON.stringify(world)}`);
    const visible=canvas.viewport.visibleWorldBounds();
    assert.ok(Math.abs(visible.x-195)<1e-6&&Math.abs(visible.y-172.5)<1e-6);
    assert.ok(Math.abs(visible.w-1250)<1e-6&&Math.abs(visible.h-750)<1e-6);

    const fallbackRect=new dom.window.DOMRect(40,20,0,0);
    canvas.root.getBoundingClientRect=()=>fallbackRect;
    const fallback=canvas.viewport.measure();
    assert.equal(fallback.left,40);
    assert.equal(fallback.top,20);
    assert.equal(fallback.right,40);
    assert.equal(fallback.bottom,20);
    assert.equal(fallback.width,0);
    assert.equal(fallback.height,0);
  } finally {canvas.disconnectGeometry();canvas.root.remove();}
});

test('scaled viewport bounds preserve DOMRect coordinates and zoom anchors',()=>{
  const canvas=mountCanvas([],{cards:{},labels:{},pins:{},pinLinks:{}});
  try {
    const scale=1.5;
    const local={width:1000,height:600};
    const scaled=new dom.window.DOMRect(40,20,local.width*scale,local.height*scale);
    canvas.canvasViewport.getBoundingClientRect=()=>scaled;
    canvas.root.getBoundingClientRect=()=>scaled;
    Object.defineProperties(canvas.root,{
      clientWidth:{value:local.width,configurable:true},
      clientHeight:{value:local.height,configurable:true}
    });
    const measured=canvas.viewport.measure();
    assert.equal(measured.left,40);
    assert.equal(measured.top,20);
    assert.equal(measured.width,local.width);
    assert.equal(measured.height,local.height);
    assert.equal(measured.scaleX,scale);
    assert.equal(measured.scaleY,scale);
    canvas.setView({x:10,y:20,k:0.5});
    const clientX=40+500*scale, clientY=20+300*scale;
    const before=canvas.viewport.toWorld(clientX,clientY);
    const beforeRaw=canvas.viewport.toWorld(clientX,clientY,scaled);
    assert.ok(Math.abs(beforeRaw.x-before.x)<1e-9&&Math.abs(beforeRaw.y-before.y)<1e-9,
      'toWorld normalizes a raw scaled DOMRect passed by a cached drag');
    canvas.viewport.zoomAt(clientX,clientY,0.8);
    assert.ok(Number.isFinite(canvas.view.x)&&Number.isFinite(canvas.view.y));
    const after=canvas.viewport.toWorld(clientX,clientY);
    assert.ok(Math.abs(after.x-before.x)<1e-6,`scaled anchor x ${after.x} vs ${before.x}`);
    assert.ok(Math.abs(after.y-before.y)<1e-6,`scaled anchor y ${after.y} vs ${before.y}`);
    const visible=canvas.viewport.visibleWorldBounds();
    assert.ok(Math.abs(visible.w-local.width/canvas.view.k)<1e-6);
    assert.ok(Math.abs(visible.h-local.height/canvas.view.k)<1e-6);
    const rawVisible=canvas.viewport.visibleWorldBounds({rect:scaled});
    assert.ok(Math.abs(rawVisible.w-visible.w)<1e-9&&Math.abs(rawVisible.h-visible.h)<1e-9);
  } finally {canvas.disconnectGeometry();canvas.root.remove();}
});
