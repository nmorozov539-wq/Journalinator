/**
 * Stage 5b quick image insertion.
 *
 * The selected-note Add image action picks a Foundry asset and passes it to the open editor
 * directly. The editor method replaces the captured selection or an untouched Profile image
 * slot, keeps the caret, and never opens the legacy URL/alt dialog.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "Range", "NodeFilter"
]) globalThis[key] = dom.window[key];

const { default: NoteEditor } = await import("../scripts/app/editor.mjs");
const { noteBodyHash } = await import("../scripts/editor/session.mjs");

const NOTE_ID = "NoteQuickImage001";
const SKIN = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
const t = key => key;

class FakeTransport {
  constructor(body = "alpha beta", layout = "plain") {
    this.note = { noteId: NOTE_ID, body, revision: 1, layout, skin: SKIN, deleted: false };
    this.token = 0;
  }
  now() { return Date.now(); }
  setTimeout() { return 0; }
  clearTimeout() {}
  lease() {
    this.token += 1;
    return {
      canvasId: "shared", noteId: NOTE_ID, userId: "user-1",
      clientSessionId: "tab-quick", leaseToken: `lease-${this.token}`, gmEpoch: "epoch-1"
    };
  }
  grant() {
    return {
      type: "noteEditGranted", lease: this.lease(), revision: this.note.revision,
      body: this.note.body, layout: this.note.layout, skin: this.note.skin, deleted: false
    };
  }
  begin() { return Promise.resolve(this.grant()); }
  heartbeat(args) {
    return Promise.resolve({
      type: "noteEditHeartbeatAck", leaseToken: args.lease.leaseToken, gmEpoch: args.lease.gmEpoch
    });
  }
  preview() {}
  save(args) {
    this.note.body = args.body;
    this.note.revision += 1;
    return Promise.resolve({
      type: "noteSaveAck", revision: this.note.revision, sequence: args.sequence,
      bodyHash: noteBodyHash(args.body), accepted: true
    });
  }
  appearance(args) {
    this.note.layout = args.layout;
    this.note.skin = args.skin;
    return Promise.resolve({ type: "noteAppearanceAck", layout: args.layout, skin: args.skin });
  }
  end(args) {
    if (args.body !== undefined) this.save(args);
    return Promise.resolve({ type: "noteEditEnded", revision: this.note.revision, released: true });
  }
  state() {
    return Promise.resolve({
      note: {
        noteId: NOTE_ID, revision: this.note.revision, body: this.note.body,
        layout: this.note.layout, skin: this.note.skin, deleted: false,
        template: this.template ?? null
      }
    });
  }
}

async function openEditor(body, { layout = "plain", template = undefined } = {}) {
  const transport = new FakeTransport(body, layout);
  transport.template = template ?? null;
  const editor = new NoteEditor({ transport, drafts: null, t, now: Date.now });
  const host = document.createElement("div");
  document.body.append(host);
  const note = {
    system: {
      body, revision: 1, layout, skin: SKIN, deleted: false,
      ...(template ? { template } : {})
    }
  };
  const result = await editor.open(NOTE_ID, { host, note });
  assert.equal(result.ok, true);
  return { editor, host, transport };
}

const textareaOf = editor => editor.element.querySelector(".jn-source-input");

test("insertImageAsset inserts a standalone image on a nonempty source line without losing text", async () => {
  document.body.replaceChildren();
  const { editor, host } = await openEditor("alpha beta");
  const textarea = textareaOf(editor);
  textarea.focus();
  textarea.setSelectionRange(6, 10);

  assert.equal(editor.insertImageAsset("worlds/w/x.webp"), true);
  const expected = "alpha beta\n\n![](worlds/w/x.webp)";
  assert.equal(textarea.value, expected);
  assert.equal(editor._session.body, expected);
  assert.equal(editor.root.dataset.editorMode, "visual");
  const active = document.activeElement;
  assert.equal(active.classList.contains("jn-image-text"), true);
  assert.equal(active.value, "alpha beta");
  assert.equal(active.selectionStart, 6, "the active caret stays in the preserved text");
  assert.equal(document.querySelector(".jn-image-dialog"), null, "no URL/alt form is opened");
  assert.equal(editor._session.dirty, true, "the normal autosave path owns the write");

  host.remove();
});

test("insertImageAsset replaces an untouched Profile image slot and rejects unsafe paths", async () => {
  document.body.replaceChildren();
  const body = "# Your cool title\n\n![](image-link-here)\n\n## Your cool annotation";
  const template = { id: "profile", slots: { title: true, image: true, annotation: true } };
  const { editor, host } = await openEditor(body, { layout: "profile", template });

  assert.equal(editor.insertImageAsset("/home/me/photo.png"), false,
    "an OS-local path is never persisted");
  assert.equal(textareaOf(editor).value, body);

  assert.equal(editor.insertImageAsset("worlds/w/portrait.webp"), true);
  assert.equal(
    textareaOf(editor).value,
    "# Your cool title\n\n![](worlds/w/portrait.webp)\n\n## Your cool annotation"
  );
  assert.equal(editor._session.template.slots.image, false, "the replaced marker is cleared");
  assert.equal(editor._session.template.slots.title, true);
  host.remove();
});

test("insertImageAsset uses scoped image undo/redo without losing surrounding text", async () => {
  document.body.replaceChildren();
  const { editor, host } = await openEditor("alpha beta");
  const textarea = textareaOf(editor);
  textarea.focus();
  textarea.setSelectionRange(6, 10);
  assert.equal(editor.insertImageAsset("worlds/w/x.webp"), true);
  const after = "alpha beta\n\n![](worlds/w/x.webp)";
  assert.equal(textarea.value, after);
  assert.equal(editor._session.body, after);

  const undo = new KeyboardEvent("keydown", {
    key: "z", ctrlKey: true, bubbles: true, cancelable: true
  });
  (document.activeElement ?? textarea).dispatchEvent(undo);
  assert.equal(undo.defaultPrevented, true, "camera insertion undo is handled");
  assert.equal(textarea.value, "alpha beta");
  assert.equal(editor._session.body, "alpha beta");
  assert.deepEqual([textarea.selectionStart, textarea.selectionEnd], [6, 10]);

  const redoTarget = document.activeElement ?? textarea;
  const redo = new KeyboardEvent("keydown", {
    key: "z", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true
  });
  redoTarget.dispatchEvent(redo);
  assert.equal(redo.defaultPrevented, true, "camera insertion redo is handled");
  assert.equal(textarea.value, after);
  assert.equal(editor._session.body, after);
  host.remove();
});

test("visual gap inserts a standalone image at the active caret and retains captions/layout", async () => {
  document.body.replaceChildren();
  const body = "![](worlds/w/old.webp) <!--jn-image:left-->\nCaption\n\nDraft";
  const { editor, host } = await openEditor(body);
  assert.equal(editor.root.dataset.editorMode, "visual");
  const gap = [...editor.root.querySelectorAll(".jn-image-text")]
    .find(element => element.value === "Draft");
  assert.ok(gap);
  gap.focus();
  gap.value = "Draft typed";
  gap.setSelectionRange(5, 5);
  gap.dispatchEvent(new Event("input", { bubbles: true }));
  assert.equal(editor._session.body,
    "![](worlds/w/old.webp) <!--jn-image:left-->\nCaption\n\nDraft typed");

  assert.equal(editor.insertImageAsset("worlds/w/new.webp"), true);
  const after = "![](worlds/w/old.webp) <!--jn-image:left-->\nCaption\n\nDraft\n\n![](worlds/w/new.webp)\n\n typed";
  assert.equal(editor._source.getValue(), after);
  assert.equal(editor._session.body, after);
  assert.match(editor._source.getValue(), /<!--jn-image:left-->/,
    "existing image layout stays intact");
  assert.match(editor._source.getValue(), /\nCaption\n/,
    "existing caption content stays intact");
  assert.equal(editor.root.querySelectorAll(".jn-image-media").length, 2);
  const active = document.activeElement;
  assert.equal(active.classList.contains("jn-image-text"), true);
  assert.equal(active.value, "Draft");
  assert.equal(active.selectionStart, 5, "the active gap caret stays at the preserved text");

  const undo = new KeyboardEvent("keydown", {
    key: "z", ctrlKey: true, bubbles: true, cancelable: true
  });
  active.dispatchEvent(undo);
  assert.equal(undo.defaultPrevented, true);
  assert.equal(editor._source.getValue(),
    "![](worlds/w/old.webp) <!--jn-image:left-->\nCaption\n\nDraft typed");
  assert.equal(editor.root.querySelectorAll(".jn-image-media").length, 1);

  const redo = new KeyboardEvent("keydown", {
    key: "z", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true
  });
  (document.activeElement ?? editor.root).dispatchEvent(redo);
  assert.equal(redo.defaultPrevented, true);
  assert.equal(editor._source.getValue(), after);
  assert.equal(editor.root.querySelectorAll(".jn-image-media").length, 2);
  host.remove();
});
