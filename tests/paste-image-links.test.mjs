import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "CompositionEvent", "Range", "NodeFilter"
]) globalThis[key] = dom.window[key];

const { default: NoteEditor } = await import("../scripts/app/editor.mjs");
const { noteBodyHash } = await import("../scripts/editor/session.mjs");
const { probeImageUrl, pastedHttpUrl, isDataImageUrl } = await import("../scripts/image-url.mjs");

const NOTE_ID = "NotePasteLinks001";
const SKIN = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
const STRINGS = {
  "JN.Editor.DataImagePasteWarning": "Pasted image data cannot be added. Copy a web link instead."
};
const t = key => STRINGS[key] ?? key;

class FakeTransport {
  constructor(body = "", layout = "plain") {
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
      clientSessionId: "tab-paste", leaseToken: `lease-${this.token}`, gmEpoch: "epoch-1"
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
    if (args.body !== undefined) {
      this.note.body = args.body;
      this.note.revision += 1;
    }
    return Promise.resolve({ type: "noteEditEnded", revision: this.note.revision, released: true });
  }
  state() {
    return Promise.resolve({
      note: { noteId: NOTE_ID, revision: this.note.revision, body: this.note.body, deleted: false }
    });
  }
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

async function openEditor(body, { probeImageUrl: probe = null } = {}) {
  document.body.replaceChildren();
  const transport = new FakeTransport(body);
  const editor = new NoteEditor({
    transport, drafts: null, t, now: Date.now,
    ...(probe ? { probeImageUrl: probe } : {})
  });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const result = await editor.open(NOTE_ID, {
    host,
    note: { system: { body, revision: 1, layout: "plain", skin: SKIN, deleted: false } }
  });
  assert.equal(result.ok, true);
  return { editor, host, transport };
}

async function closeEditor(env) {
  await env.editor.close().catch(() => {});
  env.host.remove();
}

function pasteText(element, text) {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: { getData: () => text } });
  element.dispatchEvent(event);
  return event;
}

async function settle() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise(resolve => setTimeout(resolve, 0));
}

test("probeImageUrl resolves only on client image load and helper validators stay strict", async () => {
  class LoadingImage {
    set src(value) { this._src = value; queueMicrotask(() => this.onload?.()); }
  }
  assert.equal(await probeImageUrl("https://example.test/a", { ImageCtor: LoadingImage, timeoutMs: 0 }), true);
  class BrokenImage {
    set src(_value) { queueMicrotask(() => this.onerror?.()); }
  }
  assert.equal(await probeImageUrl("https://example.test/b", { ImageCtor: BrokenImage, timeoutMs: 0 }), false);
  assert.equal(await probeImageUrl("https://example.test/c", { ImageCtor: null, timeoutMs: 0 }), false);

  assert.equal(pastedHttpUrl("https://example.com/gallery"), "https://example.com/gallery");
  assert.equal(pastedHttpUrl(`https://example.com/${"a".repeat(980)}`), null, "must stay under 1000 chars");
  assert.equal(pastedHttpUrl("https://example.com/a b"), null);
  assert.equal(isDataImageUrl("data:image/png;base64,AAAA"), true);
  assert.equal(isDataImageUrl("data:text/plain,AAAA"), false);
});

test("source paste probes a non-extension URL and converts only when it loads", async () => {
  const pending = deferred();
  const calls = [];
  const env = await openEditor("Intro\n", {
    probeImageUrl: url => { calls.push(url); return pending.promise; }
  });
  try {
    const { editor, transport } = env;
    const textarea = editor.element.querySelector(".jn-source-input");
    textarea.focus();
    textarea.setSelectionRange("Intro\n".length, "Intro\n".length);
    const url = "https://example.com/gallery/view";
    const event = pasteText(textarea, url);
    assert.equal(event.defaultPrevented, true);
    assert.deepEqual(calls, [url]);
    assert.equal(editor._session.body, "Intro\n", "nothing is written while loading");
    pending.resolve(true);
    await settle();
    assert.equal(editor._session.body, `Intro\n\n![](${url})`);
    assert.equal(editor.root.dataset.editorMode, "visual");
    assert.equal(editor.element.querySelectorAll(".jn-image-media").length, 1);
    await editor._session.flush({ reason: "test" });
    assert.equal(transport.note.body, `Intro\n\n![](${url})`, "save persists the converted Markdown");
  } finally {
    await closeEditor(env);
  }
});

test("source paste leaves a URL that fails to load as a normal link", async () => {
  const pending = deferred();
  const env = await openEditor("Intro\n", { probeImageUrl: () => pending.promise });
  try {
    const { editor, transport } = env;
    const textarea = editor.element.querySelector(".jn-source-input");
    textarea.focus();
    textarea.setSelectionRange("Intro\n".length, "Intro\n".length);
    const url = "https://example.com/landing";
    const event = pasteText(textarea, url);
    assert.equal(event.defaultPrevented, true);
    pending.resolve(false);
    await settle();
    assert.equal(editor._session.body, `Intro\n${url}`);
    assert.equal(editor._session.body.includes("!["), false, "failed probe never becomes image Markdown");
    assert.equal(editor.root.dataset.editorMode, "source");
    await editor._session.flush({ reason: "test" });
    assert.equal(transport.note.body, `Intro\n${url}`);
  } finally {
    await closeEditor(env);
  }
});

test("source paste never overwrites text typed while the image probe is loading", async () => {
  const pending = deferred();
  const env = await openEditor("Intro\n", { probeImageUrl: () => pending.promise });
  try {
    const { editor } = env;
    const textarea = editor.element.querySelector(".jn-source-input");
    textarea.focus();
    textarea.setSelectionRange("Intro\n".length, "Intro\n".length);
    const url = "https://example.com/gallery";
    pasteText(textarea, url);
    textarea.value = "Intro\ntyped";
    textarea.setSelectionRange("Intro\ntyped".length, "Intro\ntyped".length);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    pending.resolve(true);
    await settle();
    const body = editor._session.body;
    assert.ok(body.includes("typed"), "typed text survives the late image result");
    assert.ok(body.includes(url), "the pasted URL is still represented");
  } finally {
    await closeEditor(env);
  }
});

test("pasting data:image warns via Foundry notifications and inserts nothing in source, visual gaps and captions", async () => {
  let probeCalls = 0;
  const warnings = [];
  const previousUi = globalThis.ui;
  globalThis.ui = { notifications: { warn: message => warnings.push(message) } };
  const env = await openEditor("![](worlds/w/a.webp)\nCaption\n\nBody", {
    probeImageUrl: () => { probeCalls += 1; return Promise.resolve(true); }
  });
  try {
    const { editor } = env;
    const body = editor._session.body;
    const hint = editor.element.querySelector(".jn-editor-hint");
    const dataUrl = "data:image/png;base64,AAAA";
    const gap = [...editor.element.querySelectorAll(".jn-image-text")]
      .find(element => element.value === "Body");
    gap.focus();
    gap.setSelectionRange(0, 0);
    const gapEvent = pasteText(gap, dataUrl);
    assert.equal(gapEvent.defaultPrevented, true);
    assert.equal(editor._session.body, body);
    assert.deepEqual(warnings, [STRINGS["JN.Editor.DataImagePasteWarning"]]);
    assert.equal(hint.hidden, true, "the usual Foundry notification replaces the inline hint");

    const caption = editor.element.querySelector(".jn-image-caption-input");
    caption.focus();
    const captionEvent = pasteText(caption, dataUrl);
    assert.equal(captionEvent.defaultPrevented, true);
    assert.equal(editor._session.body, body);

    editor.element.querySelector(".jn-image-source-toggle").click();
    const source = editor.element.querySelector(".jn-source-input");
    source.focus();
    source.setSelectionRange(source.value.length, source.value.length);
    const sourceEvent = pasteText(source, dataUrl);
    assert.equal(sourceEvent.defaultPrevented, true);
    assert.equal(editor._session.body, body);
    assert.equal(hint.hidden, true);
    assert.deepEqual(warnings, [
      STRINGS["JN.Editor.DataImagePasteWarning"],
      STRINGS["JN.Editor.DataImagePasteWarning"],
      STRINGS["JN.Editor.DataImagePasteWarning"]
    ]);
    assert.equal(probeCalls, 0, "data:image is rejected before any network probe");
  } finally {
    await closeEditor(env);
    if (previousUi === undefined) delete globalThis.ui;
    else globalThis.ui = previousUi;
  }
});

test("non-empty source lines and captions keep native paste for non-extension URLs", async () => {
  let probeCalls = 0;
  const env = await openEditor("Intro\n\n![](worlds/w/a.webp)\nCaption", {
    probeImageUrl: () => { probeCalls += 1; return Promise.resolve(true); }
  });
  try {
    const { editor } = env;
    editor.element.querySelector(".jn-image-source-toggle").click();
    const source = editor.element.querySelector(".jn-source-input");
    source.focus();
    source.setSelectionRange(2, 2);
    const sourceEvent = pasteText(source, "https://example.com/gallery");
    assert.equal(sourceEvent.defaultPrevented, false);
    const caption = editor.element.querySelector(".jn-image-caption-input");
    caption.focus();
    const captionEvent = pasteText(caption, "https://example.com/photo.png");
    assert.equal(captionEvent.defaultPrevented, false);
    assert.equal(probeCalls, 0);
  } finally {
    await closeEditor(env);
  }
});

test("visual gap paste probes an image URL, converts on load and falls back to a link on failure", async () => {
  const first = deferred();
  const second = deferred();
  let calls = 0;
  const env = await openEditor("![](worlds/w/a.webp)\n\n", {
    probeImageUrl: () => (calls++ === 0 ? first.promise : second.promise)
  });
  try {
    const { editor, transport } = env;
    const gap = [...editor.element.querySelectorAll(".jn-image-text")].at(-1);
    gap.focus();
    gap.setSelectionRange(0, 0);
    const imageUrl = "https://example.com/photo/render";
    const event = pasteText(gap, imageUrl);
    assert.equal(event.defaultPrevented, true);
    first.resolve(true);
    await settle();
    const afterImage = `![](worlds/w/a.webp)\n\n![](${imageUrl})`;
    assert.equal(editor._session.body, afterImage);
    assert.equal(editor.element.querySelectorAll(".jn-image-media").length, 2);
    await editor._session.flush({ reason: "test" });
    assert.equal(transport.note.body, afterImage);

    const tail = [...editor.element.querySelectorAll(".jn-image-text")].at(-1);
    tail.focus();
    tail.setSelectionRange(0, 0);
    const linkUrl = "https://example.com/landing";
    const failEvent = pasteText(tail, linkUrl);
    assert.equal(failEvent.defaultPrevented, true);
    second.resolve(false);
    await settle();
    assert.equal(editor._session.body, `${afterImage}\n\n${linkUrl}`);
    assert.equal(editor.element.querySelectorAll(".jn-image-media").length, 2,
      "a failed probe stays a normal link, not a picture");
  } finally {
    await closeEditor(env);
  }
});
