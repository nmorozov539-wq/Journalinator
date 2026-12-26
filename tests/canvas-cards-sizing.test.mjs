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

const BASE_SKIN = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };

async function createNote({ x, y }) {
  const reply = await socket.requestEditReply({
    type: "createNote", body: "", layout: "plain", skin: BASE_SKIN, template: null, x, y,
    requestEdit: false
  });
  assert.equal(reply.type, "noteCreated");
  return notesStore.getNote(reply.noteId);
}

function mountCanvas(notes, layout) {
  const canvas = new JournalCanvas({ onSelectNote() {} });
  document.body.append(canvas.root);
  canvas.update(notes, layout);
  for (const note of notes) canvas.cardSizes.set(note._id, { w: 220, h: 120 });
  canvas.root.getBoundingClientRect = () => ({
    left: 0, top: 0, right: 1000, bottom: 600, width: 1000, height: 600
  });
  return canvas;
}

test("the canvas façade exposes the extracted card and sizing controllers", async () => {
  const notes = [await createNote({ x: 0, y: 0 }), await createNote({ x: 300, y: 200 })];
  const canvas = mountCanvas(notes, notesStore.getLayout());
  try {
    assert.equal(typeof canvas.cards.renderCard, "function");
    assert.equal(typeof canvas.cards.cardRenderKey, "function");
    assert.equal(typeof canvas.cards.stampImage, "function");
    assert.equal(typeof canvas.cards.renderLabel, "function");
    assert.equal(typeof canvas.sizing.applyGeometry, "function");
    assert.equal(typeof canvas.sizing.previewAutomatic, "function");

    const box = canvas.cardBox(notes[0]._id);
    assert.deepEqual(canvas._cardBox(notes[0]._id), box, "the public and internal box lookups agree");

    const boxes = canvas._boxMap();
    assert.equal(canvas._boxMap(), boxes, "one card-box map per geometry pass");
    assert.deepEqual([...boxes.keys()], notes.map(note => note._id));

    canvas.refreshGeometry();
    assert.notEqual(canvas._boxMap(), boxes, "a geometry pass invalidates the cached box map");
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});
