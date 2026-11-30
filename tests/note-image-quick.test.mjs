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
        noteId: NOTE_ID, revision: this.note.revision, body: this.note.body, deleted: false
      }
    });
  }
}

async function openEditor(body, { layout = "plain", template = undefined } = {}) {
  const transport = new FakeTransport(body, layout);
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

test("insertImageAsset replaces the caret selection with empty-alt Markdown and keeps the caret", async () => {
  document.body.replaceChildren();
  const { editor, host } = await openEditor("alpha beta");
  const textarea = textareaOf(editor);
  textarea.setSelectionRange(6, 10);

  assert.equal(editor.insertImageAsset("worlds/w/x.webp"), true);
  assert.equal(textarea.value, "alpha ![](worlds/w/x.webp)");
  assert.equal(textarea.selectionStart, textarea.value.length);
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
