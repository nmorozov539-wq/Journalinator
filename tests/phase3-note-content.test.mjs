import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter"
]) if (dom.window[key]) globalThis[key] = dom.window[key];

const { default: NoteEditor } = await import("../scripts/app/editor.mjs");
const { noteBodyHash } = await import("../scripts/editor/session.mjs");
const NOTE_ID = "Phase3ContentNote1";
const SKIN = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };

class FakeTransport {
  constructor() {
    this.note = { revision: 1, body: "" };
    this.token = 0;
  }
  now() { return Date.now(); }
  setTimeout() { return 0; }
  clearTimeout() {}
  lease() {
    this.token += 1;
    return { canvasId: "shared", noteId: NOTE_ID, userId: "u1",
      clientSessionId: "tab-p3", leaseToken: `l-${this.token}`, gmEpoch: "e1" };
  }
  begin() {
    return Promise.resolve({
      type: "noteEditGranted", lease: this.lease(), revision: this.note.revision,
      body: this.note.body, layout: "plain", skin: SKIN, deleted: false
    });
  }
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
  appearance() {
    return Promise.resolve({ type: "noteAppearanceAck", layout: "plain", skin: SKIN });
  }
  end(args) {
    if (args.body !== undefined) this.save(args);
    return Promise.resolve({ type: "noteEditEnded", revision: this.note.revision, released: true });
  }
  state() {
    return Promise.resolve({
      note: { noteId: NOTE_ID, revision: this.note.revision, body: this.note.body, deleted: false }
    });
  }
}

async function openEditor() {
  const changes = [];
  const editor = new NoteEditor({
    transport: new FakeTransport(), drafts: null, t: key => key, now: Date.now,
    onContentChange: info => changes.push(info)
  });
  const host = document.createElement("div");
  document.body.append(host);
  const result = await editor.open(NOTE_ID, {
    host,
    note: { system: { body: "", revision: 1, layout: "plain", skin: SKIN, deleted: false } }
  });
  assert.equal(result.ok, true);
  return { editor, host, changes };
}

test("NoteEditor reports typing, pasting and image insertion as first content changes", async () => {
  document.body.replaceChildren();
  {
    const { editor, host, changes } = await openEditor();
    const textarea = editor.element.querySelector(".jn-source-input");
    textarea.value = "typed";
    textarea.dispatchEvent(new InputEvent("input", {
      bubbles: true, inputType: "insertText", data: "typed"
    }));
    assert.equal(changes.at(-1)?.body, "typed", "typing notifies the host");
    host.remove();
  }
  document.body.replaceChildren();
  {
    const { editor, host, changes } = await openEditor();
    const textarea = editor.element.querySelector(".jn-source-input");
    textarea.value = "pasted";
    textarea.dispatchEvent(new InputEvent("input", {
      bubbles: true, inputType: "insertFromPaste", data: "pasted"
    }));
    assert.equal(changes.at(-1)?.body, "pasted", "pasting notifies the host");
    host.remove();
  }
  document.body.replaceChildren();
  {
    const { editor, host, changes } = await openEditor();
    assert.equal(editor.insertImageAsset("worlds/w/image.webp"), true);
    assert.ok(changes.length > 0, "adding an image notifies the host");
    assert.match(changes.at(-1).body, /!\[\]\(worlds\/w\/image\.webp\)/);
    host.remove();
  }
});
