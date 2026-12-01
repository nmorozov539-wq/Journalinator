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
await makeContainers(env);
foundry.utils.cleanHTML = html => html;
foundry.applications = { api: { DialogV2: { confirm: async () => true, wait: async () => null } } };

const socket = await import("../scripts/socket.mjs");
socket.registerSocket();
const { notesStore } = await import("../scripts/store/notes-store.mjs");
const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");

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
      k: Math.min(1, Math.max(0.3, Math.min(1000 / width, 600 / height)))
    };

    assert.equal(canvas.fitNotes(), true);
    assert.deepEqual(canvas.view, expected);
    assert.equal(canvas.hasCentered, true);
    assert.equal(canvas.world.style.transform,
      `translate(${expected.x}px, ${expected.y}px) scale(${expected.k})`);
    assert.equal(canvas.root.style.getPropertyValue("--jn-board-zoom"), String(expected.k));
    assert.equal(canvas.root.style.getPropertyValue("--jn-board-pattern-pos"),
      `${expected.x}px ${expected.y}px`);
    assert.deepEqual(changes, [expected]);
    assert.equal(canvas.fitNotes(["missing"]), false, "a fit with no live cards reports failure");
    assert.deepEqual(canvas.view, expected);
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

    assert.deepEqual(canvas.setView({ x: 10, y: 20, k: 10 }), { x: 10, y: 20, k: 4 });
    assert.deepEqual(canvas.view, { x: 10, y: 20, k: 4 });
    assert.equal(canvas.world.style.transform, "translate(10px, 20px) scale(4)");
    assert.deepEqual(changes, [{ x: 10, y: 20, k: 4 }], "one transform emits one host view change");

    assert.deepEqual(canvas.setView({ x: 5, y: 6, zoom: 0.01 }), { x: 5, y: 6, k: 0.1 });
    assert.equal(canvas.view.k, 0.1);
    assert.equal(canvas.root.classList.contains("jn-far-zoom"), true);
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});
