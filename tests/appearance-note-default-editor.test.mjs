import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body><button id='open'>Open</button></body>", {
  pretendToBeVisual: true
});
for (const key of ["document", "window", "Node", "HTMLElement", "Event", "MouseEvent"]) {
  globalThis[key] = dom.window[key];
}
const { NOTE_DEFAULTS } = await import("../scripts/appearance/defaults.mjs");
const { openNoteDefaultEditor } = await import("../scripts/app/note-default-editor.mjs");
const clone = value => JSON.parse(JSON.stringify(value));

function facade(stored = null, { renderer = false } = {}) {
  let disposed = 0;
  let renders = 0;
  const api = {
    settings: { read: () => ({ stored: { placement: { note: stored } }, revision: 3 }) },
    definitions: { list: () => [] },
    resolve({ draft }) {
      const note = draft?.set?.placement?.note ?? clone(NOTE_DEFAULTS);
      return { value: { placement: { note: {
        ...note,
        material: {
          ...note.material,
          color: note.material.color?.value ?? "#ead9b4",
          ink: note.material.ink?.value ?? "#3c2b19"
        }
      } } } };
    },
    subscribe: () => () => { disposed += 1; },
    ...(renderer ? { renderers: { renderNote({ appearance, document: owner }) {
      renders += 1;
      const fragment = owner.createDocumentFragment();
      const paper = owner.createElement("div");
      paper.className = "jn-ap-note-paper";
      paper.dataset.renderer = appearance.rendererId;
      paper.style.fontFamily = appearance.material.font;
      paper.style.boxShadow = "1px 1px 2px #000";
      paper.textContent = "sample rendered note";
      fragment.append(paper);
      return { fragment, dispose() {} };
    } } } : {})
  };
  return { api, disposed: () => disposed, renders: () => renders };
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const open = (api, onSave) => openNoteDefaultEditor({
  anchor: document.querySelector("#open"), appearance: api, userId: "viewer-1", onSave,
  t: key => key
});

test("future-note editor reuses canonical controls and saves writable placement only once", async () => {
  const { api } = facade();
  const writes = [];
  const editor = open(api, async note => { writes.push(note); return { ok: true }; });
  assert.equal(open(api, async () => false), editor, "repeated opening retains the draft");
  assert.ok(editor.element.querySelector(".jn-ap-note-type"));
  assert.ok(editor.element.querySelector(".jn-note-default-preview"));
  const ink = editor.element.querySelector(".jn-ap-note-ink-hex");
  ink.value = "#125678";
  ink.dispatchEvent(new Event("change", { bubbles: true }));
  assert.equal(editor.getDraft().material.ink.value, "#125678");
  editor.element.querySelector('[data-action="save"]').click();
  await tick();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].material.ink.value, "#125678");
  assert.equal(Object.hasOwn(writes[0], "renderer"), false, "resolved display fields never persist");
  assert.equal(document.querySelector(".jn-note-default-editor"), null);
});

test("failed save leaves the draft open and Cancel discards without another write", async () => {
  const { api } = facade(clone(NOTE_DEFAULTS));
  let writes = 0;
  const editor = open(api, async () => { writes += 1; return { ok: false }; });
  const ink = editor.element.querySelector(".jn-ap-note-ink-hex");
  ink.value = "#234567";
  ink.dispatchEvent(new Event("change", { bubbles: true }));
  editor.element.querySelector('[data-action="save"]').click();
  await tick();
  assert.equal(writes, 1);
  assert.ok(editor.element.isConnected);
  assert.equal(editor.element.querySelector(".jn-note-default-status").textContent, "JN.Creation.Failed");
  editor.element.querySelector('[data-action="cancel"]').click();
  assert.equal(editor.element.isConnected, false);
  assert.equal(writes, 1);
});

test("editor retains its draft across toolbar rerender and previews canonical note paint", () => {
  const { api, renders } = facade(clone(NOTE_DEFAULTS), { renderer: true });
  const editor = open(api, async () => true);
  const font = editor.element.querySelector('.jn-ap-note-font-choice[data-font="serif"]');
  font.click();
  assert.equal(editor.getDraft().material.font, "serif");
  assert.ok(renders() >= 2, "editing repaints the sample through renderNote");
  assert.equal(editor.element.querySelector(".jn-note-default-preview .jn-ap-note-paper").style.fontFamily,
    "serif");

  const replacement = document.createElement("button");
  replacement.className = "journalinator-new-defaults";
  document.querySelector("#open").replaceWith(replacement);
  assert.equal(editor.reanchor(replacement), true);
  assert.equal(openNoteDefaultEditor({
    anchor: replacement, appearance: api, userId: "viewer-1", onSave: async () => true
  }), editor);
  assert.equal(editor.getDraft().material.font, "serif", "rerender does not discard the draft");
  editor.close();
  assert.equal(document.querySelector(".jn-note-default-editor"), null);
  replacement.replaceWith(Object.assign(document.createElement("button"), { id: "open" }));
});
